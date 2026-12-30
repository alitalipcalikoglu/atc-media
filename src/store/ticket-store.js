import { createHash, randomBytes } from 'node:crypto';

/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('../types.js').TicketRow} TicketRow */
/** @typedef {import('../types.js').ChunkRow} ChunkRow */
/** @typedef {import('../types.js').Visibility} Visibility */
/** @typedef {import('../types.js').OwnerRef} OwnerRef */

/**
 * Single-use, expiring upload tickets that let a browser upload directly without an API key. A
 * ticket with `total_bytes` is a chunked, resumable session: its chunks are tracked here
 * (`upload_chunks`) and assembled by `MediaService#completeUpload`.
 */
export class TicketStore {
  static COLUMNS = 'token_hash, api_key_id, end_user_id, visibility, max_bytes, allowed_types, name, expires_at, used_at, file_id, created_at, total_bytes, chunk_size, tags';

  /** @param {Database} db */
  constructor(db) {
    const C = TicketStore.COLUMNS;
    this.stmt = {
      insert: db.prepare(`INSERT INTO upload_tickets (token_hash, api_key_id, end_user_id, visibility, max_bytes, allowed_types, name, expires_at, created_at, total_bytes, chunk_size, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      live: db.prepare(`SELECT ${C} FROM upload_tickets WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`),
      claim: db.prepare(`UPDATE upload_tickets SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`),
      release: db.prepare(`UPDATE upload_tickets SET used_at = NULL WHERE token_hash = ? AND file_id IS NULL`),
      releaseClaimed: db.prepare('UPDATE upload_tickets SET used_at = NULL WHERE used_at IS NOT NULL AND file_id IS NULL'),
      complete: db.prepare(`UPDATE upload_tickets SET file_id = ? WHERE token_hash = ?`),
      byHash: db.prepare(`SELECT ${C} FROM upload_tickets WHERE token_hash = ?`),
      remove: db.prepare('DELETE FROM upload_tickets WHERE token_hash = ?'),
      // A ticket claimed by an upload still running (used, no file yet) is left alone however long it takes; a crash cannot leave one, see releaseClaimed.
      expiredChunked: db.prepare('SELECT token_hash FROM upload_tickets WHERE expires_at < ? AND total_bytes IS NOT NULL AND (used_at IS NULL OR file_id IS NOT NULL)'),
      purge: db.prepare(`DELETE FROM upload_tickets WHERE expires_at < ? AND (used_at IS NULL OR file_id IS NOT NULL)`),
      chunkUpsert: db.prepare('INSERT INTO upload_chunks (token_hash, idx, size, sha256, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (token_hash, idx) DO UPDATE SET size = excluded.size, sha256 = excluded.sha256, created_at = excluded.created_at'),
      chunks: db.prepare('SELECT idx, size, sha256, created_at FROM upload_chunks WHERE token_hash = ? ORDER BY idx'),
      chunkDelete: db.prepare('DELETE FROM upload_chunks WHERE token_hash = ? AND idx = ? AND sha256 = ?'),
      stagedBytes: db.prepare('SELECT COALESCE(SUM(c.size), 0) AS n FROM upload_tickets t JOIN upload_chunks c ON c.token_hash = t.token_hash WHERE t.api_key_id = ? AND t.end_user_id IS ?'),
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
   * @param {OwnerRef & { visibility: Visibility, maxBytes: number, allowedTypes: string[]|null, name: string|null, ttlMs: number, totalBytes?: number|null, chunkSize?: number|null, tags?: string[]|null }} t
   * @param {number} [now]
   * @returns {{ token: string, expiresAt: number }}
   */
  create(t, now = Date.now()) {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = now + t.ttlMs;
    this.stmt.insert.run(TicketStore.hash(token), t.apiKeyId, t.endUserId ?? null, t.visibility, t.maxBytes, t.allowedTypes ? JSON.stringify(t.allowedTypes) : null, t.name, expiresAt, now,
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

  /** The ticket behind a token in any state, for the ownership check. @param {string} token @returns {TicketRow|undefined} */
  find(token) {
    if (!TicketStore.looksValid(token)) return undefined;
    return /** @type {TicketRow|undefined} */ (this.stmt.byHash.get(TicketStore.hash(token)));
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
   * Release every ticket a request claimed but neither completed nor released: after a start, those
   * are the ones a crash cut off. Only for the one serving process, before it takes requests.
   * @returns {number}
   */
  releaseClaimed() {
    return Number(this.stmt.releaseClaimed.run().changes);
  }

  /**
   * The ticket produced its file: it is spent and its chunk rows go. Run in the transaction that
   * creates the file (`FileStore#createFile`), so there is never a file whose ticket could make a second one.
   * @param {string} token
   * @param {string} fileId
   */
  complete(token, fileId) {
    const hash = TicketStore.hash(token);
    this.stmt.complete.run(fileId, hash);
    this.stmt.chunksDelete.run(hash);
  }

  /** Whether the ticket exists and has not produced its file yet. @param {string} tokenHash */
  open(tokenHash) {
    const row = /** @type {import('../types.js').TicketRow|undefined} */ (this.stmt.byHash.get(tokenHash));
    return row !== undefined && row.file_id === null;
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

  /** Forget one chunk, unless it was replaced by another one meanwhile. @param {string} tokenHash @param {{ idx: number, sha256: string }} c */
  forgetChunk(tokenHash, c) {
    this.stmt.chunkDelete.run(tokenHash, c.idx, c.sha256);
  }

  /** Bytes of the chunks an owner has sent to sessions that are not completed, expired ones included until maintenance removes them. @param {OwnerRef} owner */
  stagedBytes(owner) {
    return Number(/** @type {{ n: number }} */ (this.stmt.stagedBytes.get(owner.apiKeyId, owner.endUserId ?? null)).n);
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
