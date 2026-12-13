import { createHash, randomBytes } from 'node:crypto';

/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('../types.js').TicketRow} TicketRow */
/** @typedef {import('../types.js').ChunkRow} ChunkRow */
/** @typedef {import('../types.js').Visibility} Visibility */

/**
 * Single-use, expiring upload tickets that let a browser upload directly without an API key. A
 * ticket with `total_bytes` is a chunked, resumable session: its chunks are tracked here
 * (`upload_chunks`) and assembled by `MediaService#completeUpload`.
 */
export class TicketStore {
  static COLUMNS = 'token_hash, api_key_id, visibility, max_bytes, allowed_types, name, expires_at, used_at, file_id, created_at, total_bytes, chunk_size, tags';

  /** @param {Database} db */
  constructor(db) {
    const C = TicketStore.COLUMNS;
    this.stmt = {
      insert: db.prepare(`INSERT INTO upload_tickets (token_hash, api_key_id, visibility, max_bytes, allowed_types, name, expires_at, created_at, total_bytes, chunk_size, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      live: db.prepare(`SELECT ${C} FROM upload_tickets WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`),
      claim: db.prepare(`UPDATE upload_tickets SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`),
      release: db.prepare(`UPDATE upload_tickets SET used_at = NULL WHERE token_hash = ? AND file_id IS NULL`),
      complete: db.prepare(`UPDATE upload_tickets SET file_id = ? WHERE token_hash = ?`),
      byHash: db.prepare(`SELECT ${C} FROM upload_tickets WHERE token_hash = ?`),
      remove: db.prepare('DELETE FROM upload_tickets WHERE token_hash = ?'),
      expiredChunked: db.prepare('SELECT token_hash FROM upload_tickets WHERE expires_at < ? AND total_bytes IS NOT NULL'),
      purge: db.prepare(`DELETE FROM upload_tickets WHERE expires_at < ?`),
      chunkUpsert: db.prepare('INSERT INTO upload_chunks (token_hash, idx, size, sha256, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (token_hash, idx) DO UPDATE SET size = excluded.size, sha256 = excluded.sha256, created_at = excluded.created_at'),
      chunks: db.prepare('SELECT idx, size, sha256, created_at FROM upload_chunks WHERE token_hash = ? ORDER BY idx'),
      chunksDelete: db.prepare('DELETE FROM upload_chunks WHERE token_hash = ?'),
      openChunked: db.prepare('SELECT COUNT(*) AS n FROM upload_tickets WHERE total_bytes IS NOT NULL AND file_id IS NULL AND expires_at > ?'),
    };
  }

  /** @param {string} token */
  static hash(token) {
    return createHash('sha256').update(token).digest('hex');
  }

  /** @param {unknown} token */
  static looksValid(token) {
    return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
  }

  /**
   * @param {{ apiKeyId: string, visibility: Visibility, maxBytes: number, allowedTypes: string[]|null, name: string|null, ttlMs: number, totalBytes?: number|null, chunkSize?: number|null, tags?: string[]|null }} t
   * @param {number} [now]
   * @returns {{ token: string, expiresAt: number }}
   */
  create(t, now = Date.now()) {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = now + t.ttlMs;
    this.stmt.insert.run(TicketStore.hash(token), t.apiKeyId, t.visibility, t.maxBytes, t.allowedTypes ? JSON.stringify(t.allowedTypes) : null, t.name, expiresAt, now,
      t.totalBytes ?? null, t.chunkSize ?? null, t.tags?.length ? JSON.stringify(t.tags) : null);
    return { token, expiresAt };
  }

  /**
   * The ticket behind a token while it is still usable (unknown, used or expired: undefined).
   * @param {string} token
   * @param {number} [now]
   * @returns {TicketRow|undefined}
   */
  live(token, now = Date.now()) {
    if (!TicketStore.looksValid(token)) return undefined;
    return /** @type {TicketRow|undefined} */ (this.stmt.live.get(TicketStore.hash(token), now));
  }

  /**
   * Atomically mark a ticket as in use and return it. Undefined if unknown, used or expired.
   * @param {string} token
   * @param {number} [now]
   * @returns {TicketRow|undefined}
   */
  claim(token, now = Date.now()) {
    if (!TicketStore.looksValid(token)) return undefined;
    const hash = TicketStore.hash(token);
    if (this.stmt.claim.run(now, hash, now).changes !== 1) return undefined;
    return /** @type {TicketRow} */ (this.stmt.byHash.get(hash));
  }

  /**
   * Upload failed after claiming: make the ticket usable again.
   * @param {string} token
   */
  release(token) {
    this.stmt.release.run(TicketStore.hash(token));
  }

  /**
   * @param {string} token
   * @param {string} fileId
   */
  complete(token, fileId) {
    this.stmt.complete.run(fileId, TicketStore.hash(token));
  }

  /** Drop a ticket and its chunk rows (an aborted chunked session). @param {string} tokenHash */
  remove(tokenHash) {
    this.stmt.chunksDelete.run(tokenHash);
    return Number(this.stmt.remove.run(tokenHash).changes) === 1;
  }

  /** @param {string} tokenHash @param {{ idx: number, size: number, sha256: string }} c @param {number} [now] */
  chunkReceived(tokenHash, c, now = Date.now()) {
    this.stmt.chunkUpsert.run(tokenHash, c.idx, c.size, c.sha256, now);
  }

  /** @param {string} tokenHash @returns {ChunkRow[]} */
  chunks(tokenHash) {
    return /** @type {ChunkRow[]} */ (this.stmt.chunks.all(tokenHash));
  }

  /** @param {string} tokenHash */
  forgetChunks(tokenHash) {
    this.stmt.chunksDelete.run(tokenHash);
  }

  /** Hashes of expired chunked sessions whose chunk files may still be on disk. @param {number} now @returns {string[]} */
  expiredChunked(now) {
    return /** @type {{ token_hash: string }[]} */ (this.stmt.expiredChunked.all(now)).map((r) => r.token_hash);
  }

  /** Chunked sessions still open (not completed, not expired). @param {number} now */
  openChunked(now) {
    return Number(/** @type {{ n: number }} */ (this.stmt.openChunked.get(now)).n);
  }

  /** @param {number} now */
  purge(now) {
    return Number(this.stmt.purge.run(now).changes);
  }
}
