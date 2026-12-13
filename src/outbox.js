/** @typedef {import('./db.js').Database} Database */
/** @typedef {import('./types.js').OutboxRow} OutboxRow */
/** @typedef {import('./types.js').FileRecord} FileRecord */

/**
 * File events for atc-webhook-out. A row is written by `FileStore` in the same transaction as the
 * change it reports, so a crash between the two cannot lose or invent an event; the publisher
 * delivers rows later, in order, at least once (the `seq` is the idempotency key).
 * Event types: `file.created`, `file.updated`, `file.deleted`, `file.restored`, `file.purged`.
 */
export class Outbox {
  static MAX_ATTEMPTS = 20;
  static BACKOFF_CAP_MS = 600_000;

  /** @param {Database} db */
  constructor(db) {
    this.db = db;
    this.stmt = {
      insert: db.prepare('INSERT INTO outbox (type, data, created_at, next_at) VALUES (?, ?, ?, ?)'),
      due: db.prepare('SELECT seq, type, data, created_at, next_at, attempts, sent_at, last_error FROM outbox WHERE sent_at IS NULL AND next_at <= ? AND attempts < ? ORDER BY seq LIMIT ?'),
      sent: db.prepare('UPDATE outbox SET sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE seq = ?'),
      failed: db.prepare('UPDATE outbox SET attempts = attempts + 1, next_at = ?, last_error = ? WHERE seq = ?'),
      stats: db.prepare('SELECT SUM(CASE WHEN sent_at IS NULL AND attempts < ? THEN 1 ELSE 0 END) AS pending, SUM(CASE WHEN sent_at IS NULL AND attempts >= ? THEN 1 ELSE 0 END) AS dead FROM outbox'),
      prune: db.prepare('DELETE FROM outbox WHERE sent_at IS NOT NULL AND sent_at < ?'),
    };
  }

  /**
   * The event body for a file: the public view without URLs (a subscriber signs its own).
   * @param {FileRecord} f
   */
  static fileData(f) {
    const iso = (/** @type {number|null} */ ms) => (ms === null ? null : new Date(ms).toISOString());
    return {
      id: f.id, name: f.name, mime: f.mime, size: f.size, width: f.width, height: f.height, sha256: f.sha256,
      visibility: f.visibility, owner: f.api_key_id, tags: JSON.parse(f.tags_json ?? '[]'),
      createdAt: iso(f.created_at), deletedAt: iso(f.deleted_at),
    };
  }

  /** @param {string} type @param {object} data @param {number} [now] */
  add(type, data, now = Date.now()) {
    this.stmt.insert.run(type, JSON.stringify(data), now, now);
  }

  /** @param {number} now @param {number} limit @returns {OutboxRow[]} */
  due(now, limit = 50) {
    return /** @type {OutboxRow[]} */ (this.stmt.due.all(now, Outbox.MAX_ATTEMPTS, limit));
  }

  /** @param {number} seq @param {number} now */
  markSent(seq, now) { this.stmt.sent.run(now, seq); }

  /** @param {OutboxRow} e @param {string} error @param {number} now */
  markFailed(e, error, now) {
    const backoff = Math.min(Outbox.BACKOFF_CAP_MS, 1_000 * 2 ** e.attempts);
    this.stmt.failed.run(now + backoff, error.slice(0, 500), e.seq);
    return e.attempts + 1 >= Outbox.MAX_ATTEMPTS;
  }

  /** @returns {{ pending: number, dead: number }} */
  stats() {
    const r = /** @type {{ pending: number|null, dead: number|null }} */ (this.stmt.stats.get(Outbox.MAX_ATTEMPTS, Outbox.MAX_ATTEMPTS));
    return { pending: Number(r?.pending ?? 0), dead: Number(r?.dead ?? 0) };
  }

  /** Delivered rows older than `before` are dropped. @param {number} before */
  prune(before) { return Number(this.stmt.prune.run(before).changes); }

  /**
   * Deliver due events, oldest first. The pass stops at the first failure; that event waits out its
   * backoff while later ones go out on the next pass, so a failing event delays but never blocks
   * the rest (at-least-once, roughly ordered). Returns how many were sent.
   * @param {import('./net/webhook-publisher.js').WebhookPublisher} publisher
   * @param {import('./types.js').Logger} log
   * @param {number} [now]
   */
  async publishDue(publisher, log, now = Date.now()) {
    let sent = 0;
    for (const e of this.due(now)) {
      try {
        await publisher.publish(e);
        this.markSent(e.seq, now);
        sent++;
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        const dead = this.markFailed(e, error, now);
        log[dead ? 'error' : 'warn']({ seq: e.seq, type: e.type, attempts: e.attempts + 1, error }, dead ? 'outbox event gave up after the last attempt' : 'outbox event delivery failed; will retry');
        break;
      }
    }
    return sent;
  }
}
