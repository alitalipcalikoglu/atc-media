import { randomUUID } from 'node:crypto';
import { Ids } from '@atc-web/atc-service-core/ids';
import { FileName } from '../domain/file-name.js';
import { Owner } from '../domain/owner.js';

/** @typedef {{ sha256: string, delete_token: string }} MarkedBlobRow */

/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('@atc-web/atc-service-core/outbox').Outbox} Outbox */
/** @typedef {import('../types.js').BlobRow} BlobRow */
/** @typedef {import('../types.js').FileRecord} FileRecord */
/** @typedef {import('../types.js').Visibility} Visibility */
/** @typedef {import('../types.js').OwnerRef} OwnerRef */

/**
 * @typedef {object} ListQuery
 * @property {string|null} [apiKeyId]   One key's files; null or left out: every key's.
 * @property {string|null} [endUserId]  One end user's files; null: files without an end user; left out: both.
 * @property {number} limit
 * @property {{ createdAt: number, id: string }} [before]
 * @property {boolean} [deleted]   The trash instead of the live files.
 * @property {string} [q]          Name substring, case and accents ignored ({@link FileName.fold}).
 * @property {string} [mime]       Exact sniffed type.
 * @property {string} [sha256]     Exact content hash.
 * @property {string} [tag]        Files carrying this tag.
 */

/**
 * Persistence for blobs (content-addressed objects), files (named references to blobs) and their
 * tags. Every change to a file row also writes its event to the outbox in the same
 * transaction, so a subscriber never sees an event without the change or a change without its event.
 */
export class FileStore {
  static SELECT = `SELECT f.id, f.api_key_id, f.end_user_id, f.blob_sha256, f.name, f.visibility, f.created_at, f.deleted_at,
    b.sha256, b.size, f.mime, b.width, b.height,
    (SELECT json_group_array(tag) FROM (SELECT tag FROM file_tags t WHERE t.file_id = f.id ORDER BY tag)) AS tags_json
    FROM files f JOIN blobs b ON b.sha256 = f.blob_sha256`;

  /**
   * @param {Database} db
   * @param {{ outbox?: Outbox|null }} [deps]  Without an outbox no events are recorded (WEBHOOK_OUT_URL unset).
   */
  constructor(db, { outbox = null } = {}) {
    this.db = db;
    this.outbox = outbox;
    /** @type {Map<string, import('node:sqlite').StatementSync>} */
    this.listCache = new Map();
    this.stmt = {
      // Stage 8.1: DO UPDATE (not DO NOTHING) is the reclaim — any file creation that touches an
      // existing blob row, marked for deletion or not, clears delete_token back to NULL. This is
      // what lets `finalizeOrphanBlobs`'s compare-and-swap detect "a concurrent upload referenced
      // this content again since I marked it as orphaned" and refuse to delete it.
      blobUpsert: db.prepare(`INSERT INTO blobs (sha256, size, mime, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (sha256) DO UPDATE SET delete_token = NULL`),
      blobGet: db.prepare(`SELECT sha256, size, mime, width, height, created_at, delete_token FROM blobs WHERE sha256 = ?`),
      fileInsert: db.prepare(`INSERT INTO files (id, api_key_id, end_user_id, blob_sha256, mime, name, name_norm, visibility, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      fileById: db.prepare(`${FileStore.SELECT} WHERE f.id = ?`),
      tagInsert: db.prepare('INSERT OR IGNORE INTO file_tags (file_id, tag) VALUES (?, ?)'),
      tagsDelete: db.prepare('DELETE FROM file_tags WHERE file_id = ?'),
      quarantineInsert: db.prepare('INSERT INTO quarantine (id, api_key_id, end_user_id, name, mime, size, sha256, signature, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
      quarantineList: db.prepare('SELECT * FROM quarantine WHERE created_at < ? OR (created_at = ? AND id < ?) ORDER BY created_at DESC, id DESC LIMIT ?'),
      quarantineGet: db.prepare('SELECT * FROM quarantine WHERE id = ?'),
      quarantineDelete: db.prepare('DELETE FROM quarantine WHERE id = ?'),
      quarantineCount: db.prepare('SELECT COUNT(*) AS n FROM quarantine'),
      quarantineOld: db.prepare('SELECT id FROM quarantine WHERE created_at < ?'),
      fileSoftDelete: db.prepare(`UPDATE files SET deleted_at = ? WHERE id = ? AND api_key_id = ? AND end_user_id IS ? AND deleted_at IS NULL`),
      fileRestore: db.prepare(`UPDATE files SET deleted_at = NULL WHERE id = ? AND api_key_id = ? AND end_user_id IS ? AND deleted_at IS NOT NULL`),
      fileSetVisibility: db.prepare(`UPDATE files SET visibility = ? WHERE id = ? AND api_key_id = ? AND end_user_id IS ? AND deleted_at IS NULL`),
      fileSetName: db.prepare(`UPDATE files SET name = ?, name_norm = ? WHERE id = ? AND api_key_id = ? AND end_user_id IS ? AND deleted_at IS NULL`),
      unfolded: db.prepare('SELECT id, name FROM files WHERE name_norm IS NULL'),
      setNorm: db.prepare('UPDATE files SET name_norm = ? WHERE id = ?'),
      fileSetOwner: db.prepare('UPDATE files SET api_key_id = ?, end_user_id = ? WHERE id = ?'),
      liveBytes: db.prepare('SELECT COALESCE(SUM(b.size), 0) AS n FROM files f JOIN blobs b ON b.sha256 = f.blob_sha256 WHERE f.api_key_id = ? AND f.end_user_id IS ? AND f.deleted_at IS NULL'),
      retainedBytes: db.prepare(`SELECT (SELECT COALESCE(SUM(b.size), 0) FROM files f JOIN blobs b ON b.sha256 = f.blob_sha256 WHERE f.api_key_id = ? AND f.end_user_id IS ? AND f.deleted_at IS NOT NULL)
        + (SELECT COALESCE(SUM(size), 0) FROM quarantine WHERE api_key_id = ? AND end_user_id IS ?) AS n`),
      fileDelete: db.prepare('DELETE FROM files WHERE id = ?'),
      filesExpired: db.prepare(`${FileStore.SELECT} WHERE f.deleted_at IS NOT NULL AND f.deleted_at < ? ORDER BY f.deleted_at`),
      blobRefs: db.prepare('SELECT COUNT(*) AS n FROM files WHERE blob_sha256 = ?'),
      // Phase 1 (mark): only rows not already marked — a row left marked by a crashed prior
      // maintenance run is deliberately NOT re-marked (it would get a new, different token,
      // pointlessly), it is picked up by `selectMarked` below regardless of which pass marked it.
      markOrphans: db.prepare(`UPDATE blobs SET delete_token = ? WHERE delete_token IS NULL AND NOT EXISTS (SELECT 1 FROM files f WHERE f.blob_sha256 = blobs.sha256)`),
      markOrphan: db.prepare(`UPDATE blobs SET delete_token = ? WHERE sha256 = ? AND delete_token IS NULL AND NOT EXISTS (SELECT 1 FROM files f WHERE f.blob_sha256 = blobs.sha256)`),
      // Phase 2 (finalize): every currently-marked row, from this pass or any earlier one that
      // crashed before finalizing — re-verified still orphan defensively (a marked row can only
      // stop being orphan by being reclaimed, which already clears its token, but this costs
      // nothing extra to double-check).
      selectMarked: db.prepare(`SELECT sha256, delete_token FROM blobs WHERE delete_token IS NOT NULL AND NOT EXISTS (SELECT 1 FROM files f WHERE f.blob_sha256 = blobs.sha256)`),
      selectMarkedOne: db.prepare(`SELECT sha256, delete_token FROM blobs WHERE sha256 = ? AND delete_token IS NOT NULL AND NOT EXISTS (SELECT 1 FROM files f WHERE f.blob_sha256 = blobs.sha256)`),
      // The compare-and-swap: deletes only if delete_token is UNCHANGED since it was selected —
      // if a concurrent reclaim (blobUpsert) cleared it in between, this matches zero rows and the
      // row (and therefore its bytes) survives.
      confirmDelete: db.prepare(`DELETE FROM blobs WHERE sha256 = ? AND delete_token = ?`),
      stats: db.prepare(`SELECT (SELECT COUNT(*) FROM files WHERE deleted_at IS NULL) AS files, (SELECT COUNT(*) FROM blobs) AS blobs, (SELECT COALESCE(SUM(size), 0) FROM blobs) AS bytes`),
    };
    this.#foldNames();
  }

  /** Migration 7 leaves the search form of names SQL cannot fold empty; fill it once, in one transaction. */
  #foldNames() {
    const rows = /** @type {{ id: string, name: string }[]} */ (this.stmt.unfolded.all());
    if (rows.length) this.db.transaction(() => { for (const r of rows) this.stmt.setNorm.run(FileName.fold(r.name), r.id); });
  }

  /**
   * The event body for a file: the public view without URLs (a subscriber signs its own).
   * @param {FileRecord} f
   */
  static eventData(f) {
    const iso = (/** @type {number|null} */ ms) => (ms === null ? null : new Date(ms).toISOString());
    return {
      id: f.id, name: f.name, mime: f.mime, size: f.size, width: f.width, height: f.height, sha256: f.sha256,
      visibility: f.visibility, owner: f.api_key_id, endUser: f.end_user_id, tags: JSON.parse(f.tags_json ?? '[]'),
      createdAt: iso(f.created_at), deletedAt: iso(f.deleted_at),
    };
  }

  /** `file.created`, `file.updated`, `file.deleted`, `file.restored` or `file.purged`. @param {string} type @param {FileRecord|undefined} f @param {number} now */
  #event(type, f, now) {
    if (this.outbox && f) this.outbox.add(type, FileStore.eventData(f), { now });
  }

  /**
   * Register a blob (no-op if already present) and a file pointing at it.
   * @param {OwnerRef & { blob: Omit<BlobRow, 'created_at'>, name: string, visibility: Visibility, tags?: string[] }} input
   * @param {number} [now]
   * @param {(fileId: string) => void} [within]  More writes for the same transaction (the ticket the file consumes).
   * @returns {FileRecord}
   */
  createFile({ apiKeyId, endUserId = null, blob, name, visibility, tags = [] }, now = Date.now(), within) {
    const id = Ids.create('fil');
    return this.db.transaction(() => {
      this.stmt.blobUpsert.run(blob.sha256, blob.size, blob.mime, blob.width, blob.height, now);
      this.stmt.fileInsert.run(id, apiKeyId, endUserId, blob.sha256, blob.mime, name, FileName.fold(name), visibility, now);
      for (const tag of tags) this.stmt.tagInsert.run(id, tag);
      const record = /** @type {FileRecord} */ (this.stmt.fileById.get(id));
      within?.(id);
      this.#event('file.created', record, now);
      return record;
    });
  }

  /** @param {string} sha256 */
  blob(sha256) {
    return /** @type {BlobRow|undefined} */ (this.stmt.blobGet.get(sha256));
  }

  /**
   * Any file, including soft-deleted ones (callers decide).
   * @param {string} id
   */
  byId(id) {
    return /** @type {FileRecord|undefined} */ (this.stmt.fileById.get(id));
  }

  /**
   * Live files (or, with `deleted`, the trash: soft-deleted files not yet purged), newest first: one
   * key's, one end user's or everybody's, narrowed by the optional filters. The
   * statement is built from the filters present and cached per combination.
   * @param {ListQuery} q
   */
  list({ apiKeyId = null, endUserId, limit, before = { createdAt: Number.MAX_SAFE_INTEGER, id: '￿' }, deleted = false, q, mime, sha256, tag }) {
    /** @type {string[]} */ const where = [deleted ? 'f.deleted_at IS NOT NULL' : 'f.deleted_at IS NULL'];
    /** @type {(string|number)[]} */ const args = [];
    if (apiKeyId !== null) { where.push('f.api_key_id = ?'); args.push(apiKeyId); }
    if (endUserId === null) where.push('f.end_user_id IS NULL'); else if (endUserId !== undefined) { where.push('f.end_user_id = ?'); args.push(endUserId); }
    if (q !== undefined) { where.push("f.name_norm LIKE ? ESCAPE '\\'"); args.push(`%${FileName.fold(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`); }
    if (mime !== undefined) { where.push('f.mime = ?'); args.push(mime); }
    if (sha256 !== undefined) { where.push('b.sha256 = ?'); args.push(sha256); }
    if (tag !== undefined) { where.push('EXISTS (SELECT 1 FROM file_tags t WHERE t.file_id = f.id AND t.tag = ?)'); args.push(tag); }
    where.push('(f.created_at < ? OR (f.created_at = ? AND f.id < ?))');
    args.push(before.createdAt, before.createdAt, before.id, limit);
    const sql = `${FileStore.SELECT} WHERE ${where.join(' AND ')} ORDER BY f.created_at DESC, f.id DESC LIMIT ?`;
    let stmt = this.listCache.get(sql);
    if (!stmt) { stmt = this.db.prepare(sql); this.listCache.set(sql, stmt); }
    return /** @type {FileRecord[]} */ (stmt.all(...args));
  }

  /** @param {OwnerRef & { id: string, name: string, mime: string|null, size: number, sha256: string, signature: string }} q @param {number} now */
  quarantineAdd(q, now) { this.stmt.quarantineInsert.run(q.id, q.apiKeyId, q.endUserId ?? null, q.name, q.mime, q.size, q.sha256, q.signature, now); }
  /** @param {{ limit: number, before?: { createdAt: number, id: string } }} q @returns {Record<string, any>[]} */
  quarantined({ limit, before = { createdAt: Number.MAX_SAFE_INTEGER, id: '￿' } }) { return /** @type {any} */ (this.stmt.quarantineList.all(before.createdAt, before.createdAt, before.id, limit)); }
  /** @param {string} id @returns {Record<string, any>|undefined} */
  quarantinedOne(id) { return /** @type {any} */ (this.stmt.quarantineGet.get(id)); }
  /** @param {string} id */
  quarantineRemove(id) { return Number(this.stmt.quarantineDelete.run(id).changes) === 1; }
  quarantineCount() { return Number(/** @type {{ n: number }} */ (this.stmt.quarantineCount.get()).n); }
  /** @param {number} cutoff @returns {string[]} */
  quarantineOlderThan(cutoff) { return /** @type {{ id: string }[]} */ (this.stmt.quarantineOld.all(cutoff)).map((r) => r.id); }

  /**
   * @param {string} id
   * @param {OwnerRef} owner
   * @param {number} [now]
   */
  softDelete(id, owner, now = Date.now()) {
    return this.db.transaction(() => {
      const changed = this.stmt.fileSoftDelete.run(now, id, owner.apiKeyId, owner.endUserId ?? null).changes === 1;
      if (changed) this.#event('file.deleted', this.byId(id), now);
      return changed;
    });
  }

  /**
   * @param {string} id
   * @param {OwnerRef} owner
   * @param {number} [now]
   */
  restore(id, owner, now = Date.now()) {
    return this.db.transaction(() => {
      const changed = this.stmt.fileRestore.run(id, owner.apiKeyId, owner.endUserId ?? null).changes === 1;
      if (changed) this.#event('file.restored', this.byId(id), now);
      return changed;
    });
  }

  /**
   * @param {string} id
   * @param {OwnerRef} owner
   * @param {{ visibility?: Visibility, name?: string, tags?: string[] }} patch
   * @param {number} [now]
   */
  update(id, owner, patch, now = Date.now()) {
    const key = owner.apiKeyId;
    const user = owner.endUserId ?? null;
    return this.db.transaction(() => {
      let changed = false;
      if (patch.visibility !== undefined) changed = this.stmt.fileSetVisibility.run(patch.visibility, id, key, user).changes === 1 || changed;
      if (patch.name !== undefined) changed = this.stmt.fileSetName.run(patch.name, FileName.fold(patch.name), id, key, user).changes === 1 || changed;
      if (patch.tags !== undefined) {
        const f = this.byId(id);
        if (f && Owner.owns(f, owner) && f.deleted_at === null) {
          this.stmt.tagsDelete.run(id);
          for (const tag of patch.tags) this.stmt.tagInsert.run(id, tag);
          changed = true;
        }
      }
      if (changed) this.#event('file.updated', this.byId(id), now);
      return changed;
    });
  }

  /**
   * Give a file (live or in the trash) to another owner, recording `file.updated`.
   * @param {string} id
   * @param {OwnerRef} owner
   * @param {number} [now]
   */
  setOwner(id, owner, now = Date.now()) {
    this.db.transaction(() => {
      this.stmt.fileSetOwner.run(owner.apiKeyId, owner.endUserId ?? null, id);
      this.#event('file.updated', this.byId(id), now);
    });
  }

  /**
   * Remove a file row (live or in the trash) and its tags right now, recording `file.purged`. The
   * blob is left for {@link markOrphanBlobs}/{@link finalizeOrphanBlobs} (scoped to its sha256) so
   * the same two-phase protocol as the grace-period purge decides whether the bytes go.
   * @param {string} id
   * @param {number} [now]
   * @returns {FileRecord|undefined} The row as it was, or undefined when there was none.
   */
  hardDelete(id, now = Date.now()) {
    return this.db.transaction(() => {
      const f = this.byId(id);
      if (!f) return undefined;
      this.stmt.tagsDelete.run(id);
      this.stmt.fileDelete.run(id);
      this.#event('file.purged', f, now);
      return f;
    });
  }

  /**
   * Hard-delete files soft-deleted before `before`, one `file.purged` event each. Blob/byte cleanup
   * is a separate, two-phase process — see {@link markOrphanBlobs} / {@link finalizeOrphanBlobs} —
   * deliberately not run in the same transaction as this, so a concurrent upload's reclaim has a
   * real chance to land between the two phases (see docs/READINESS.md "Purge/upload race").
   * @param {number} before
   * @param {number} [now]
   * @returns {number} Files hard-deleted.
   */
  purgeExpiredFiles(before, now = Date.now()) {
    return this.db.transaction(() => {
      const rows = /** @type {FileRecord[]} */ (this.stmt.filesExpired.all(before));
      for (const f of rows) {
        this.stmt.tagsDelete.run(f.id);
        this.stmt.fileDelete.run(f.id);
        this.#event('file.purged', f, now);
      }
      return rows.length;
    });
  }

  /**
   * Phase 1: mark every blob currently orphaned (no live file references it) and not already
   * marked by an earlier, not-yet-finalized pass. Does not delete anything. With `sha256` only
   * that blob is considered (the immediate hard delete of one file).
   * @param {string} [sha256]
   * @returns {string} The token this pass marked rows with (finalize re-reads each row's current
   *   token itself; this return value is mainly for tests asserting on a specific pass's rows).
   */
  markOrphanBlobs(sha256) {
    const token = randomUUID();
    if (sha256 === undefined) this.stmt.markOrphans.run(token); else this.stmt.markOrphan.run(token, sha256);
    return token;
  }

  /**
   * Phase 2: for every currently-marked, still-orphaned blob (or only `sha256`'s), delete its row if
   * and only if its token is unchanged since it was marked (compare-and-swap) — a concurrent upload
   * referencing the same content in between already cleared the token, and that row is left alone.
   * Safe to call with nothing marked (no-op); safe to call repeatedly (idempotent — a row already
   * finalized or reclaimed just doesn't match on a later call).
   * @param {string} [sha256]
   * @returns {string[]} sha256 of every row actually deleted — the caller (only now) may safely
   *   remove those objects' bytes from storage.
   */
  finalizeOrphanBlobs(sha256) {
    const candidates = /** @type {MarkedBlobRow[]} */ (sha256 === undefined ? this.stmt.selectMarked.all() : this.stmt.selectMarkedOne.all(sha256));
    /** @type {string[]} */
    const confirmed = [];
    for (const row of candidates) {
      if (this.stmt.confirmDelete.run(row.sha256, row.delete_token).changes === 1) confirmed.push(row.sha256);
    }
    return confirmed;
  }

  /** Bytes of an owner's live files (each file counts its full size, also when the bytes are shared). @param {OwnerRef} owner */
  usedBytes(owner) {
    return Number(/** @type {{ n: number }} */ (this.stmt.liveBytes.get(owner.apiKeyId, owner.endUserId ?? null)).n);
  }

  /** Bytes an owner no longer has but the disk still holds: files in the trash and quarantined uploads. @param {OwnerRef} owner */
  retainedBytes(owner) {
    return Number(/** @type {{ n: number }} */ (this.stmt.retainedBytes.get(owner.apiKeyId, owner.endUserId ?? null, owner.apiKeyId, owner.endUserId ?? null)).n);
  }

  /** @returns {{ files: number, blobs: number, bytes: number }} */
  stats() {
    return /** @type {{ files: number, blobs: number, bytes: number }} */ (this.stmt.stats.get());
  }
}
