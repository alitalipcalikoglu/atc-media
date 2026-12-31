import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { link, lstat, mkdir, open, readdir, rename, rm, stat, statfs, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ChunkRejectedError, DamagedChunkError, Storage, UploadError } from './storage.js';
import { TypeSniffer } from './type-sniffer.js';

export { UploadError };

/** @typedef {import('./storage.js').StorageKey} StorageKey */
/** @typedef {import('./storage.js').ObjectKey} ObjectKey */
/** @typedef {import('./storage.js').TempKey} TempKey */
/** @typedef {import('./storage.js').Received} Received */
/** @typedef {import('./storage.js').ChunkRef} ChunkRef */

const SHA256_RE = /^[0-9a-f]{64}$/;
const VARIANT_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const VARIANT_VERSION_RE = /^[0-9a-f]{12}$/;
const TEMP_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A trash entry's own filename shape — kept beside {@link TOKEN_RE} so the two patterns can't drift. */
const UPLOAD_ID_RE = /^[0-9a-f]{64}$/;
const CHUNK_INDEX_RE = /^\d{1,5}$/;
const TRASH_ENTRY_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(object|variants)$/;

/**
 * Content-addressed object storage on the local file system, behind the {@link Storage}
 * contract — see there for the operations and their semantics. On-disk layout (an implementation
 * detail no caller outside this file depends on):
 *
 *   <dataDir>/tmp/<uuid>                incoming uploads and scratch content
 *   <dataDir>/objects/ab/cd/<sha256>    immutable originals
 *   <dataDir>/variants/<sha256>/<name>.<version>.webp   derived images
 *   <dataDir>/uploads/<token sha256>/<index>  chunks of a resumable upload, until it completes or expires
 *
 * Every key field (`sha256`, variant `name`, temp `id`) is validated against a strict allowlist
 * before it ever reaches a path — the same boundary the pre-abstraction version enforced, just
 * relocated behind {@link Storage}'s key types instead of raw strings. A 64-hex-character sha256,
 * a `[a-z][a-z0-9-]{0,31}` variant name or a v4-shaped UUID cannot contain `/`, `..` or a `\0`, so
 * there is no path-traversal, absolute-path or separator-injection surface to escape through —
 * `#assertKey` rejects anything else before any `fs` call is ever reached.
 * @extends {Storage}
 */
export class LocalStorage extends Storage {
  /** How far past its limit an oversized chunk is still read (and discarded) so the client gets an answer. */
  static OVERSHOOT_BYTES = 1024 * 1024;

  /** @param {string} dataDir */
  constructor(dataDir) {
    super();
    this.dataDir = dataDir;
  }

  /**
   * Create the directory layout and clear `tmp` of anything left by an interrupted upload. Call
   * once at process start, never from a readiness probe: it deletes in-flight upload files.
   */
  async prepare() {
    await Promise.all(['tmp', 'objects', 'variants', 'trash', 'quarantine', 'uploads'].map((d) => mkdir(join(this.dataDir, d), { recursive: true })));
    // `uploads/` is deliberately kept: chunked sessions resume across restarts; maintenance removes expired ones.
    await rm(join(this.dataDir, 'tmp'), { recursive: true, force: true });
    await mkdir(join(this.dataDir, 'tmp'), { recursive: true });
    return this;
  }

  /**
   * Cheap, non-destructive readiness check: the directory layout exists and is writable. Safe to
   * call on every `/ready` poll; never touches `tmp` contents.
   */
  async check() {
    await Promise.all(['tmp', 'objects', 'variants', 'trash', 'uploads'].map((d) => mkdir(join(this.dataDir, d), { recursive: true })));
    return this;
  }

  /** @returns {TempKey} */
  tempKey() {
    return { kind: 'temp', id: randomUUID() };
  }

  /**
   * @param {NodeJS.ReadableStream} source
   * @param {{ maxBytes: number, admit?: (size: number) => Promise<void>|void }} o
   * @returns {Promise<Received>}
   */
  async writeTemp(source, { maxBytes, admit }) {
    const key = this.tempKey();
    const tmpPath = this.#path(key);
    const hash = createHash('sha256');
    let size = 0;
    /** @type {Buffer[]} */
    const headChunks = [];
    let headSize = 0;
    /** @type {unknown} */ let refused = null;
    const meter = new Transform({
      async transform(chunk, _enc, cb) {
        size += chunk.length;
        if (size > maxBytes) return cb(new UploadError('TOO_LARGE', `upload exceeds ${maxBytes} bytes`));
        try { await admit?.(size); } catch (err) {
          refused = err;
          return cb(/** @type {Error} */ (err));
        }
        hash.update(chunk);
        if (headSize < TypeSniffer.HEAD_BYTES) {
          headChunks.push(chunk);
          headSize += chunk.length;
        }
        cb(null, chunk);
      },
    });
    try {
      await pipeline(source, meter, createWriteStream(tmpPath, { flags: 'wx', mode: 0o600, flush: true }));
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      if (err instanceof UploadError || (refused !== null && err === refused)) throw err;
      throw new UploadError('STREAM_ERROR', `upload interrupted: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (size === 0) {
      await unlink(tmpPath).catch(() => {});
      throw new UploadError('EMPTY', 'upload is empty');
    }
    return { key, sha256: hash.digest('hex'), size, head: Buffer.concat(headChunks).subarray(0, TypeSniffer.HEAD_BYTES) };
  }

  /**
   * `link()`, not `exists()`-then-`rename()`: `rename()` onto an existing destination silently
   * replaces it on POSIX, so two commits of the same key racing each other could both "succeed"
   * and both report `true` — the exact same-content-dedup safety the interface promises would be
   * unsound under real concurrency. `link()` atomically fails with `EEXIST` when the destination
   * is already there (same guarantee as `open(O_CREAT|O_EXCL)`), so of any number of concurrent
   * commits of the same key, the kernel guarantees exactly one link succeeds.
   *
   * Stage 8.1: on the dedup (`false`) path, `tempKey` is deliberately left untouched instead of
   * being auto-discarded — the caller (`MediaService`) may need to `commit()` again from the same
   * temp copy if it discovers the object it deduped against was concurrently removed by a stale
   * purge (see docs/READINESS.md "Purge/upload race"). The caller owns `discard(tempKey)` once
   * it's actually done with it, on every path (this is why `MediaService.upload`'s `catch` always
   * discards, unconditionally).
   *
   * The bytes were flushed when the temp file was written; here the directory entries are, all the
   * way up to `objects/` because the shard folders may be new. Also on the dedup path: the upload
   * that linked the object may not have got that far yet, and this caller records a file either way.
   * @param {TempKey} tempKey
   * @param {StorageKey} key
   * @returns {Promise<boolean>}
   */
  async commit(tempKey, key) {
    const dest = this.#path(key);
    const src = this.#path(tempKey);
    await mkdir(dirname(dest), { recursive: true });
    let stored = true;
    try {
      await link(src, dest);
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') throw err;
      stored = false;
    }
    for (let dir = dirname(dest); dir !== join(this.dataDir) && dir !== dirname(dir); dir = dirname(dir)) await this.syncDir(dir);
    if (stored) await unlink(src);
    return stored;
  }

  /** Flush a directory, so entries created in it survive a power loss. @param {string} dir */
  async syncDir(dir) {
    const handle = await open(dir, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  }

  /**
   * @param {StorageKey|TempKey} key
   * @param {Buffer} data
   */
  async writeAtomic(key, data) {
    const dest = this.#path(key);
    const tmp = this.#path(this.tempKey());
    await mkdir(dirname(dest), { recursive: true });
    await pipeline([data], createWriteStream(tmp, { flags: 'wx', mode: 0o600, flush: true }));
    await rename(tmp, dest);
  }

  /** @returns {Promise<number|null>} */
  async freeBytes() {
    const s = await statfs(this.dataDir);
    return Number(s.bavail) * Number(s.bsize);
  }

  /** @param {StorageKey} key */
  async exists(key) {
    return stat(this.#path(key)).then((s) => s.isFile(), () => false);
  }

  /**
   * @param {StorageKey|TempKey} key
   * @param {{ start?: number, end?: number }} [range]
   * @returns {Promise<NodeJS.ReadableStream>}
   */
  async open(key, range = {}) {
    return createReadStream(this.#path(key), range);
  }

  /** @param {StorageKey} key */
  async stat(key) {
    const s = await stat(this.#path(key)).catch(() => null);
    return s ? { size: s.size } : null;
  }

  /**
   * LocalStorage always has one — this is the one backend where the escape hatch documented on
   * {@link Storage#localPath} is always taken.
   * @param {StorageKey|TempKey} key
   */
  async localPath(key) {
    return this.#path(key);
  }

  /** @param {import('./storage.js').VariantKey} key */
  async discardOtherVersions(key) {
    const keep = basename(this.#path(key));
    const dir = this.#variantDir(key.sha256);
    // `thumb.webp` is the name without a version that releases before 1.51 wrote.
    const others = (await readdir(dir)).filter((n) => n !== keep && n.startsWith(`${key.name}.`) && n.endsWith('.webp'));
    await Promise.all(others.map((n) => rm(join(dir, n), { force: true })));
  }

  /** Remove an object and every derived variant, or a single variant. @param {StorageKey} key */
  async remove(key) {
    await unlink(this.#path(key)).catch(() => {});
    if (key.kind === 'object') await rm(this.#variantDir(key.sha256), { recursive: true, force: true });
  }

  /** @param {TempKey} key */
  async discard(key) {
    await unlink(this.#path(key)).catch(() => {});
  }

  /** @param {TempKey} key @param {string} id */
  async quarantine(key, id) {
    await mkdir(join(this.dataDir, 'quarantine'), { recursive: true });
    await rename(this.#path(key), this.#quarantinePath(id));
  }

  /** @param {string} id */
  async removeQuarantined(id) {
    await unlink(this.#quarantinePath(id)).catch(() => {});
  }

  /** @param {string} id */
  #quarantinePath(id) {
    if (!/^qua_[0-9a-z]{6,12}[0-9a-f]{16}$/.test(id)) throw new Error('invalid quarantine id');
    return join(this.dataDir, 'quarantine', id);
  }

  /**
   * Single atomic `rename()` per target (object, variant directory) into a token-scoped trash
   * path — never a copy, never a delete-then-recreate, so there is no instant where the canonical
   * path is "half gone". Each target's `rename` is independent: an `ENOENT` (nothing there for
   * that target) is swallowed, anything else propagates.
   * @param {ObjectKey} key
   * @param {string} token
   * @returns {Promise<boolean>}
   */
  async detachForDelete(key, token) {
    if (!TOKEN_RE.test(token)) throw new Error('invalid token');
    const [object, variants] = await Promise.all([
      rename(this.#path(key), this.#trashPath(token, 'object')).then(() => true, (err) => {
        if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err;
        return false;
      }),
      rename(this.#variantDir(key.sha256), this.#trashPath(token, 'variants')).then(() => true, (err) => {
        if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err;
        return false;
      }),
    ]);
    return object || variants;
  }

  /** @param {string} token */
  async discardDetached(token) {
    if (!TOKEN_RE.test(token)) throw new Error('invalid token');
    await Promise.all([
      rm(this.#trashPath(token, 'object'), { force: true }),
      rm(this.#trashPath(token, 'variants'), { recursive: true, force: true }),
    ]);
  }

  /**
   * @param {{ graceMs: number, maxEntries: number, now?: number }} o
   * @returns {Promise<{ reconciled: number, skipped: number, errors: number }>}
   */
  async reconcileTrash({ graceMs, maxEntries, now = Date.now() }) {
    const trashDir = join(this.dataDir, 'trash');
    /** @type {import('node:fs').Dirent[]} */
    let entries;
    try {
      entries = await readdir(trashDir, { withFileTypes: true });
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return { reconciled: 0, skipped: 0, errors: 0 };
      throw err;
    }

    // Group by token first (cheap: name matching only, no I/O) — an entry whose name isn't this
    // backend's own `<token>.object`/`<token>.variants` shape is never touched, counted as skipped
    // immediately, and never even reaches the bounded, I/O-doing part below.
    /** @type {Map<string, { object?: import('node:fs').Dirent, variants?: import('node:fs').Dirent }>} */
    const byToken = new Map();
    let skipped = 0;
    for (const entry of entries) {
      const m = TRASH_ENTRY_RE.exec(entry.name);
      if (!m) { skipped++; continue; }
      const [, token, kind] = m;
      const group = byToken.get(token) ?? {};
      group[/** @type {'object'|'variants'} */ (kind)] = entry;
      byToken.set(token, group);
    }

    // Deterministic order (sorted token) and a hard cap on how many tokens this call will even
    // inspect with a syscall — a huge backlog is worked down over several runs, never all at once.
    const tokens = [...byToken.keys()].sort();
    const bounded = tokens.slice(0, maxEntries);
    skipped += tokens.length - bounded.length;

    let reconciled = 0;
    let errors = 0;
    for (const token of bounded) {
      const group = /** @type {{ object?: import('node:fs').Dirent, variants?: import('node:fs').Dirent }} */ (byToken.get(token));
      try {
        const parts = /** @type {{ dirent: import('node:fs').Dirent, kind: 'object'|'variants' }[]} */ ([
          group.object ? { dirent: group.object, kind: /** @type {const} */ ('object') } : null,
          group.variants ? { dirent: group.variants, kind: /** @type {const} */ ('variants') } : null,
        ].filter((p) => p !== null));
        let eligible = true;
        for (const part of parts) {
          // Never follow a symlink, and never touch a token whose shape doesn't match what this
          // backend itself would have written (a file where a directory is expected, or the
          // reverse) — fail-safe skip, not a best-effort delete of something unrecognised.
          if (part.dirent.isSymbolicLink() || (part.kind === 'object') !== part.dirent.isFile() || (part.kind === 'variants') !== part.dirent.isDirectory()) {
            eligible = false;
            break;
          }
          // ctime (not mtime): mtime on the object half is the ORIGINAL upload's last-write time,
          // unrelated to when detachForDelete moved it here — ctime reflects the rename itself.
          const st = await lstat(join(trashDir, part.dirent.name));
          if (now - st.ctimeMs < graceMs) { eligible = false; break; }
        }
        if (!eligible) { skipped++; continue; }
        // Same method the normal purge path uses — never a second delete implementation. Safe to
        // call on a token whose `.object` or `.variants` half is already gone (force:true).
        await this.discardDetached(token);
        reconciled++;
      } catch {
        errors++;
      }
    }
    return { reconciled, skipped, errors };
  }

  /** @param {string} uploadId @param {number} index @param {NodeJS.ReadableStream} source @param {{ size: number, sha256?: string }} expected */
  async writeChunk(uploadId, index, source, expected) {
    const dir = this.#chunkDir(uploadId);
    const final = this.#chunkPath(uploadId, index);
    const part = `${final}.${randomUUID()}.part`;
    await mkdir(dir, { recursive: true });
    const hash = createHash('sha256');
    let size = 0;
    // A chunk is small and its exact size is known to the client, so an oversized one is answered
    // with a clean 400 instead of a cut connection: the excess is drained (never written) up to
    // OVERSHOOT_BYTES, beyond which the stream is destroyed like a runaway direct upload.
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length;
        if (size > expected.size) return size > expected.size + LocalStorage.OVERSHOOT_BYTES ? cb(new ChunkRejectedError('WRONG_SIZE', `chunk exceeds ${expected.size} bytes`, { size: null, sha256: null })) : cb();
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    try {
      await pipeline(source, meter, createWriteStream(part, { flags: 'wx', mode: 0o600, flush: true }));
      if (size === 0) throw new UploadError('EMPTY', 'chunk is empty');
      if (size !== expected.size) throw new ChunkRejectedError('WRONG_SIZE', `chunk has ${size} bytes, not ${expected.size}`, { size, sha256: null });
      const sha256 = hash.digest('hex');
      if (expected.sha256 !== undefined && expected.sha256 !== sha256) throw new ChunkRejectedError('WRONG_CHECKSUM', `chunk has sha256 ${sha256}, not ${expected.sha256}`, { size, sha256 });
      await rename(part, final);
      return { size, sha256 };
    } catch (err) {
      await unlink(part).catch(() => {});
      if (err instanceof UploadError) throw err;
      throw new UploadError('STREAM_ERROR', `upload interrupted: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** @param {string} uploadId @param {ChunkRef[]} chunks */
  assembleChunks(uploadId, chunks) {
    return Readable.from(LocalStorage.#checkedChunks(chunks.map((chunk) => ({ chunk, path: this.#chunkPath(uploadId, chunk.idx) }))));
  }

  /** @param {{ chunk: ChunkRef, path: string }[]} parts */
  static async *#checkedChunks(parts) {
    for (const { chunk, path } of parts) {
      const hash = createHash('sha256');
      let size = 0;
      try {
        for await (const bytes of createReadStream(path)) {
          size += bytes.length;
          hash.update(bytes);
          yield bytes;
        }
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') throw new DamagedChunkError(chunk, 'is gone');
        throw err;
      }
      if (size !== chunk.size || hash.digest('hex') !== chunk.sha256) throw new DamagedChunkError(chunk, 'does not match its recorded size and checksum');
    }
  }

  /** @param {string} uploadId */
  async discardChunks(uploadId) {
    await rm(this.#chunkDir(uploadId), { recursive: true, force: true });
  }

  /** @param {string} uploadId */
  #chunkDir(uploadId) {
    if (!UPLOAD_ID_RE.test(uploadId)) throw new Error('invalid upload id');
    return join(this.dataDir, 'uploads', uploadId);
  }

  /** @param {string} uploadId @param {number} index */
  #chunkPath(uploadId, index) {
    if (!Number.isInteger(index) || index < 0 || !CHUNK_INDEX_RE.test(String(index))) throw new Error('invalid chunk index');
    return join(this.#chunkDir(uploadId), String(index));
  }

  /**
   * @param {string} token
   * @param {'object'|'variants'} kind
   */
  #trashPath(token, kind) {
    return join(this.dataDir, 'trash', `${token}.${kind}`);
  }

  /**
   * Maps a validated {@link StorageKey}/{@link TempKey} to its on-disk path. The only place a
   * filesystem path is ever constructed — every field is checked against its allowlist first.
   * @param {StorageKey|TempKey} key
   */
  #path(key) {
    if (key.kind === 'temp') {
      if (!TEMP_ID_RE.test(key.id)) throw new Error('invalid temp key');
      return join(this.dataDir, 'tmp', key.id);
    }
    if (!SHA256_RE.test(key.sha256)) throw new Error('invalid sha256');
    if (key.kind === 'object') return join(this.dataDir, 'objects', key.sha256.slice(0, 2), key.sha256.slice(2, 4), key.sha256);
    if (!VARIANT_NAME_RE.test(key.name)) throw new Error('invalid variant name');
    if (!VARIANT_VERSION_RE.test(key.version)) throw new Error('invalid variant version');
    return join(this.#variantDir(key.sha256), `${key.name}.${key.version}.webp`);
  }

  /** @param {string} sha256 */
  #variantDir(sha256) {
    if (!SHA256_RE.test(sha256)) throw new Error('invalid sha256');
    return join(this.dataDir, 'variants', sha256);
  }
}
