import { Cursor, Page } from '@atc-web/atc-service-core/pagination';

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

  /**
   * @param {Database} db
   * @param {object} [opts]
   * @param {boolean} [opts.enabled]  False when nothing delivers the events (no `WEBHOOK_OUT_URL`): then none are written.
   */
  constructor(db, { enabled = true } = {}) {
    this.db = db;
    this.enabled = enabled;
    this.stmt = {
      insert: db.prepare('INSERT INTO outbox (type, data, created_at, next_at) VALUES (?, ?, ?, ?)'),
      due: db.prepare('SELECT * FROM outbox WHERE sent_at IS NULL AND dead_at IS NULL AND next_at <= ? ORDER BY seq LIMIT ?'),
      sent: db.prepare('UPDATE outbox SET sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE seq = ?'),
      failed: db.prepare('UPDATE outbox SET attempts = attempts + 1, next_at = ?, last_error = ?, dead_at = ? WHERE seq = ?'),
      stats: db.prepare('SELECT SUM(CASE WHEN sent_at IS NULL AND dead_at IS NULL THEN 1 ELSE 0 END) AS pending, SUM(CASE WHEN dead_at IS NOT NULL THEN 1 ELSE 0 END) AS dead FROM outbox'),
      prune: db.prepare('DELETE FROM outbox WHERE sent_at < ? OR dead_at < ?'),
      pruneAll: db.prepare('DELETE FROM outbox WHERE created_at < ?'),
      dead: db.prepare('SELECT * FROM outbox WHERE dead_at IS NOT NULL AND seq < ? ORDER BY seq DESC LIMIT ?'),
      requeue: db.prepare('UPDATE outbox SET dead_at = NULL, attempts = 0, next_at = ? WHERE dead_at IS NOT NULL AND seq = ?'),
      requeueAll: db.prepare('UPDATE outbox SET dead_at = NULL, attempts = 0, next_at = ? WHERE dead_at IS NOT NULL'),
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
      visibility: f.visibility, owner: f.api_key_id, endUser: f.end_user_id, tags: JSON.parse(f.tags_json ?? '[]'),
      createdAt: iso(f.created_at), deletedAt: iso(f.deleted_at),
    };
  }

  /** @param {string} type @param {object} data @param {number} [now] */
  add(type, data, now = Date.now()) {
    if (!this.enabled) return;
    this.stmt.insert.run(type, JSON.stringify(data), now, now);
  }

  /** @param {number} now @param {number} limit @returns {OutboxRow[]} */
  due(now, limit = 50) {
    return /** @type {OutboxRow[]} */ (this.stmt.due.all(now, limit));
  }

  /** @param {number} seq @param {number} now */
  markSent(seq, now) { this.stmt.sent.run(now, seq); }

  /** Back off, or mark the event dead after its last attempt; true when dead. @param {OutboxRow} e @param {string} error @param {number} now */
  markFailed(e, error, now) {
    const backoff = Math.min(Outbox.BACKOFF_CAP_MS, 1_000 * 2 ** e.attempts);
    const dead = e.attempts + 1 >= Outbox.MAX_ATTEMPTS;
    this.stmt.failed.run(now + backoff, error.slice(0, 500), dead ? now : null, e.seq);
    return dead;
  }

  /** @returns {{ pending: number, dead: number }} */
  stats() {
    const r = /** @type {{ pending: number|null, dead: number|null }} */ (this.stmt.stats.get());
    return { pending: Number(r?.pending ?? 0), dead: Number(r?.dead ?? 0) };
  }

  /**
   * Events delivered or given up on before `before` are dropped; with delivery switched off, the
   * undelivered ones of that age too, because nothing will ever send them.
   * @param {number} before
   */
  prune(before) {
    return Number((this.enabled ? this.stmt.prune.run(before, before) : this.stmt.pruneAll.run(before)).changes);
  }

  /** Dead events, newest first. @param {{ limit: number, cursor?: string }} q @returns {{ items: OutboxRow[], nextCursor: string|null }} */
  listDead({ limit, cursor }) {
    const before = cursor ? Cursor.decode(cursor, Outbox.#isCursor).seq : Number.MAX_SAFE_INTEGER;
    const rows = /** @type {OutboxRow[]} */ (this.stmt.dead.all(before, limit + 1));
    return Page.of(rows, limit, (last) => ({ seq: last.seq }));
  }

  /**
   * Give dead events a new set of attempts: the named ones (a `seq` that is not dead is skipped) or
   * all of them. The idempotency key towards atc-webhook-out stays the same. Returns how many.
   * @param {{ seqs?: number[], all?: true }} which @param {number} [now]
   */
  requeueDead({ seqs, all }, now = Date.now()) {
    if (all) return Number(this.stmt.requeueAll.run(now).changes);
    return this.db.transaction(() => (seqs ?? []).reduce((n, seq) => n + Number(this.stmt.requeue.run(now, seq).changes), 0));
  }

  /** @param {any} p @returns {p is { seq: number }} */
  static #isCursor(p) { return Number.isSafeInteger(p.seq); }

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
