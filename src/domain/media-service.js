import { createHash, randomUUID } from 'node:crypto';
import { Ids } from '@atc-web/atc-service-core/ids';
import { buffer as streamToBuffer } from 'node:stream/consumers';
import { ChunkRejectedError, DamagedChunkError, UploadError } from '../storage/storage.js';
import { TypeSniffer } from '../storage/type-sniffer.js';
import { MediaError } from './errors.js';
import { FileName } from './file-name.js';
import { Owner } from './owner.js';
import { QuotaReservations } from './quota-reservations.js';
import { Semaphore, SemaphoreQueueFullError, SemaphoreTimeoutError } from './semaphore.js';
import { Tags } from './tags.js';
import { TicketStore } from '../store/ticket-store.js';

/** @typedef {import('../types.js').FileRecord} FileRecord */
/** @typedef {import('../types.js').Visibility} Visibility */
/** @typedef {import('../types.js').OwnerRef} OwnerRef */
/** @typedef {import('../types.js').VariantSpec} VariantSpec */
/** @typedef {import('../types.js').Logger} Logger */
/** @typedef {import('../store/file-store.js').FileStore} FileStore */
/** @typedef {import('../storage/storage.js').Storage} Storage */
/** @typedef {import('../storage/storage.js').StorageKey} StorageKey */
/** @typedef {import('./image-processor.js').ImageProcessor} ImageProcessor */
/** @typedef {import('../url-signer.js').UrlSigner} UrlSigner */

/**
 * @typedef {object} UploadFields
 * @property {string|null} [name]
 * @property {Visibility} [visibility]
 * @property {number} [maxBytes]          Tighter than the service limit (tickets).
 * @property {string[]} [allowedTypes]    Subset of the service list (tickets).
 * @property {string[]} [tags]            Already normalised (`Tags.normalize`).
 * @property {number} [expectedBytes]     Size of the stream when it is known beforehand (`Content-Length`, an assembled session): its room is held before the first byte.
 * @property {boolean} [staged]           The bytes come from the owner's own chunks, which count against the quota already.
 * @property {(fileId: string) => void} [onCreate]  Runs in the transaction that creates the file.
 */
/** @typedef {OwnerRef & UploadFields} UploadOptions */

/**
 * @typedef {object} MediaServiceOptions
 * @property {string} publicBaseUrl
 * @property {number} maxUploadBytes
 * @property {Record<string, number>} [keyMaxUploadBytes]
 * @property {Record<string, number>} [keyQuotaBytes]
 * @property {number} [defaultQuotaBytes]
 * @property {number} [minFreeBytes]
 * @property {string[]} allowedTypes
 * @property {VariantSpec[]} variants
 * @property {boolean} stripImageMetadata
 * @property {number} signedUrlTtlSec
 * @property {number} uploadTicketTtlSec
 * @property {number} deleteGraceMs
 * @property {number} maxConcurrentVariants   Active CPU-bound variant generations allowed at once, process-wide.
 * @property {number} variantWaitTimeoutMs    Bound on how long a NEW (non-deduped) generation waits for a free slot.
 * @property {number} trashGraceMs    Passed straight through to `Storage#reconcileTrash`.
 * @property {number} trashMaxEntries Passed straight through to `Storage#reconcileTrash`.
 * @property {boolean} [scanFailOpen]   Accept uploads when the virus scanner cannot be reached (default: refuse).
 * @property {number} [quarantineDays]  Infected uploads are kept this long.
 * @property {number} [maxChunkBytes]   Largest chunk of a chunked upload (default 8 MiB).
 * @property {number} [uploadTtlMs]     How long a chunked upload session stays open (default one hour).
 */

/**
 * All media use-cases: upload (direct or by ticket), metadata, visibility, deletion with grace
 * period, variant generation, URL building and signed-URL authorisation. Talks to bytes only
 * through {@link Storage} — never `node:fs`, `node:path`, or a local filesystem path (the one
 * documented exception being the CPU-bound image decode below, via `Storage#localPath`'s
 * explicit, nullable escape hatch, with a buffering fallback when it is null).
 */
export class MediaService {
  /**
   * The options a configuration stands for: one place for the service and for tools that run its
   * maintenance from outside, so neither can forget one.
   * @param {import('../config.js').Config} config
   */
  static optionsOf(config) {
    return {
      scanFailOpen: config.scanFailOpen, quarantineDays: config.quarantineDays,
      publicBaseUrl: config.publicBaseUrl, maxUploadBytes: config.maxUploadBytes, keyMaxUploadBytes: config.keyMaxUploadBytes, keyQuotaBytes: config.keyQuotaBytes, defaultQuotaBytes: config.defaultQuotaBytes, minFreeBytes: config.minFreeBytes, allowedTypes: config.allowedTypes, variants: config.variants,
      stripImageMetadata: config.stripImageMetadata, signedUrlTtlSec: config.signedUrlTtlSec, uploadTicketTtlSec: config.uploadTicketTtlSec,
      deleteGraceMs: config.deleteGraceDays * 86_400_000,
      maxConcurrentVariants: config.maxConcurrentVariants, variantWaitTimeoutMs: config.variantWaitTimeoutMs,
      trashGraceMs: config.trashGraceMs, trashMaxEntries: config.trashMaxEntries,
      maxChunkBytes: config.maxChunkBytes, uploadTtlMs: config.uploadTtlMinutes * 60_000,
    };
  }

  /**
   * Stage 8.2: exactly one retry is provably sufficient, not an arbitrary bound. `healed` is false
   * only once purge's `detachForDelete` has already completed its one atomic rename for this
   * sha256 — the instant that happens the canonical path is guaranteed empty (nothing else can
   * hold it: that purge generation already spent its single fencing op on this exact sha256), so
   * the very next `commit()` (an atomic `link`) cannot collide and is guaranteed to succeed. A
   * second retry would only ever re-prove the same fact.
   */
  static SELF_HEAL_ATTEMPTS = 1;

  /** Bytes an upload of unknown size reserves on the disk at a time, and streams before its owner's files are summed again. */
  static ADMIT_STEP = 1024 * 1024;
  /** A chunked session may not need more chunks than this (the status answer lists every received index). */
  static MAX_CHUNKS = 10_000;
  static DEFAULT_MAX_CHUNK_BYTES = 8 * 1024 * 1024;
  static DEFAULT_UPLOAD_TTL_MS = 3_600_000;

  /**
   * @param {object} deps
   * @param {FileStore} deps.files
   * @param {TicketStore} deps.tickets
   * @param {Storage} deps.storage
   * @param {ImageProcessor} deps.images
   * @param {UrlSigner} deps.signer
   * @param {Logger} deps.log
   * @param {MediaServiceOptions} deps.options
   * @param {() => number} [deps.now]
   * @param {import('../storage/virus-scanner.js').VirusScanner|null} [deps.scanner]  Scans every upload when set (clamd).
   */
  constructor({ files, tickets, storage, images, signer, log, options, now = Date.now, scanner = null }) {
    this.scanner = scanner;
    this.files = files;
    this.tickets = tickets;
    this.storage = storage;
    this.images = images;
    this.signer = signer;
    this.log = log;
    this.options = options;
    this.now = now;
    /** @type {Map<string, VariantSpec>} */
    this.variants = new Map(options.variants.map((v) => [v.name, v]));
    // Two layers, applied in this order (Stage 8): (1) `inflight` — a concurrent request for the
    // SAME (object, variant) shares one generation, no matter how many callers ask; it never
    // touches the semaphore at all. (2) `semaphore` — only genuinely distinct generations (a new
    // object, or a variant nobody is currently making) contend for `maxConcurrentVariants` CPU
    // slots. This is why 20 concurrent requests for one (object, variant) cost exactly one slot,
    // not 20: the 19 followers never reach the semaphore, they just await the same promise.
    /** @type {Map<string, Promise<void>>} */
    this.inflight = new Map();
    this.semaphore = new Semaphore(options.maxConcurrentVariants);
    /** Files about to be recorded, and chunks being received: both count against the owner's quota before the database knows them. */
    this.committing = new QuotaReservations();
    this.receiving = new QuotaReservations();
    /** Direct uploads that are still streaming: what they have claimed of the quota, and what they have yet to write to the disk. */
    this.incoming = new QuotaReservations();
    this.unwritten = new QuotaReservations();
    /** Infected uploads on their way into the quarantine. */
    this.quarantining = new QuotaReservations();
  }

  // ---------------------------------------------------------------- upload

  /** The upload limit of one API key: its own override, else MAX_UPLOAD_BYTES. @param {string} [apiKeyId] */
  limitFor(apiKeyId) {
    return (apiKeyId && this.options.keyMaxUploadBytes?.[apiKeyId]) || this.options.maxUploadBytes;
  }

  /** The storage quota of one API key in bytes (its own, else the default), or null for unlimited. For a key that acts for end users it is the quota of each user. @param {string} [apiKeyId] */
  quotaFor(apiKeyId) {
    const q = (apiKeyId && this.options.keyQuotaBytes?.[apiKeyId]) || this.options.defaultQuotaBytes || 0;
    return q > 0 ? q : null;
  }

  /** What an owner has and may have. @param {OwnerRef} owner */
  usage(owner) {
    return { keyId: owner.apiKeyId, endUser: owner.endUserId ?? null, usedBytes: this.files.usedBytes(owner), retainedBytes: this.files.retainedBytes(owner), quotaBytes: this.quotaFor(owner.apiKeyId), maxUploadBytes: this.limitFor(owner.apiKeyId) };
  }

  /**
   * Bytes of an owner that count against the quota for something new. Trash and quarantine do not
   * count for a key of its own (a trusted caller). An end user could fill the disk by uploading and
   * deleting, so what is kept of theirs may reach the quota once more; the rest counts.
   * @param {OwnerRef} owner @param {number} quota
   */
  #countedBytes(owner, quota) {
    const live = this.files.usedBytes(owner);
    return (owner.endUserId ?? null) === null ? live : live + Math.max(0, this.files.retainedBytes(owner) - quota);
  }

  /**
   * Make tickets usable again whose upload a crash cut off. Call once at process start, before
   * requests are taken: the file of a claimed ticket is recorded in the same transaction as its use,
   * so a claimed ticket without one produced nothing.
   */
  recover() {
    const tickets = this.tickets.releaseClaimed();
    if (tickets) this.log.warn({ tickets }, 'released upload tickets that an interrupted process had claimed');
    return { tickets };
  }

  /** Refuse when the volume would have less than MIN_FREE_BYTES left once every running upload has written what it announced (`unwritten`). */
  async #assertFreeSpace() {
    if (!this.options.minFreeBytes) return;
    const free = await this.storage.freeBytes();
    if (free !== null && free - this.unwritten.total < this.options.minFreeBytes) throw new MediaError('STORAGE_FULL', 'the storage volume is nearly full; uploads are refused', { freeBytes: free });
  }

  /**
   * Check a file of known size against its owner's quota and hold its bytes until it is recorded. One
   * synchronous step, so of several concurrent uploads only those that fit together pass.
   * @param {OwnerRef} owner @param {number} size @param {{ what?: string, stored?: boolean }} [o]  `what`: for the message; `stored`: the bytes are on disk already (a file moving out of the trash or to another owner), so only live files count.
   * @returns {() => void} Releases the hold.
   */
  #holdQuota(owner, size, { what = 'this upload', stored = false } = {}) {
    const quota = this.quotaFor(owner.apiKeyId);
    if (quota === null) return () => {};
    const used = (stored ? this.files.usedBytes(owner) : this.#countedBytes(owner, quota)) + this.committing.held(owner);
    if (used + size > quota) throw new MediaError('QUOTA_EXCEEDED', `${what} would exceed the storage quota of ${quota} bytes`, { quotaBytes: quota, usedBytes: used });
    return this.committing.take(owner, size);
  }

  /**
   * Reserve room in the quarantine, or null when the upload may not be kept: several infected uploads
   * of an end user can pass the first quota check together. A key of its own has no bound here, as in
   * `#countedBytes`.
   * @param {OwnerRef} owner @param {number} size @returns {(() => void)|null}
   */
  #holdQuarantine(owner, size) {
    const quota = this.quotaFor(owner.apiKeyId);
    if (quota === null || (owner.endUserId ?? null) === null) return () => {};
    const kept = this.files.retainedBytes(owner) + this.quarantining.held(owner) + size;
    if (this.files.usedBytes(owner) + this.committing.held(owner) + Math.max(0, kept - quota) > quota) return null;
    return this.quarantining.take(owner, size);
  }

  /**
   * The same for a chunk: it is counted with the owner's files and with every chunk they have staged
   * in open sessions, so sessions that are never completed cannot fill the disk past the quota. A
   * chunk that replaces one of the same index only needs the difference.
   * @param {OwnerRef} owner @param {number} size @param {number} replaces @returns {() => void}
   */
  #holdChunkQuota(owner, size, replaces) {
    const quota = this.quotaFor(owner.apiKeyId);
    if (quota === null) return () => {};
    const used = this.#countedBytes(owner, quota) + this.committing.held(owner) + this.incoming.held(owner) + this.tickets.stagedBytes(owner) + this.receiving.held(owner);
    if (used - replaces + size > quota) throw new MediaError('QUOTA_EXCEEDED', `this chunk would exceed the storage quota of ${quota} bytes (stored files plus chunks of open sessions)`, { quotaBytes: quota, usedBytes: used });
    return this.receiving.take(owner, size);
  }

  /**
   * Room for one upload while it streams. `admit(size)` claims the owner's quota and the disk for a
   * total of `size` bytes, counting every other upload that is still running, and throws when one of
   * them does not have it: uploads have no time limit, so what they hold in `tmp/` has to be bounded
   * while they run and not only when they are recorded.
   * @param {OwnerRef} owner @param {boolean} staged
   */
  #admission(owner, staged) {
    const quota = this.quotaFor(owner.apiKeyId);
    let claimed = 0;
    let reserved = 0;
    let counted = 0;
    let countedAt = -1;
    let releaseQuota = () => {};
    let releaseDisk = () => {};
    return {
      admit: async (/** @type {number} */ size) => {
        if (quota !== null && size > claimed) {
          // Summing the owner's files for every piece would be slow; `incoming` is exact in between.
          if (countedAt < 0 || size - countedAt >= MediaService.ADMIT_STEP) { counted = this.#countedBytes(owner, quota); countedAt = size; }
          const used = counted + this.committing.held(owner) + (staged ? 0 : this.incoming.held(owner) - claimed);
          if (used + size > quota) throw new MediaError('QUOTA_EXCEEDED', `this upload would exceed the storage quota of ${quota} bytes`, { quotaBytes: quota, usedBytes: used });
          if (!staged) { releaseQuota(); releaseQuota = this.incoming.take(owner, size); }
          claimed = size;
        }
        if (!this.options.minFreeBytes) return;
        const more = size > reserved;
        if (more) reserved = reserved === 0 ? size : size + MediaService.ADMIT_STEP;
        releaseDisk();
        releaseDisk = this.unwritten.take(owner, reserved - (more ? 0 : size));
        if (more) await this.#assertFreeSpace();
      },
      written: () => releaseDisk(),
      release: () => { releaseDisk(); releaseQuota(); },
    };
  }

  /**
   * Store an uploaded stream. Sniffs the real type, rejects anything not allowed, validates and
   * (by default) re-encodes images, then records a file pointing at the content-addressed blob.
   * @param {NodeJS.ReadableStream} stream
   * @param {UploadOptions} o
   * @returns {Promise<FileRecord>}
   */
  async upload(stream, o) {
    /** @type {OwnerRef} */
    const owner = { apiKeyId: o.apiKeyId, endUserId: o.endUserId ?? null };
    const limit = this.limitFor(o.apiKeyId);
    const maxBytes = Math.min(o.maxBytes ?? limit, limit);
    const allowed = o.allowedTypes ? o.allowedTypes.filter((t) => this.options.allowedTypes.includes(t)) : this.options.allowedTypes;
    const room = this.#admission(owner, o.staged ?? false);
    let received;
    try {
      // An announced size over the limit is left to the stream, which answers TOO_LARGE.
      await room.admit(Math.max(1, Math.min(o.expectedBytes ?? 0, maxBytes)));
      received = await this.storage.writeTemp(stream, { maxBytes, admit: room.admit });
      room.written();
    } catch (err) {
      room.release();
      if (err instanceof DamagedChunkError) throw err; // completeUpload names the chunk to send again
      if (err instanceof UploadError) {
        throw new MediaError(/** @type {'TOO_LARGE'|'EMPTY'|'STREAM_ERROR'} */ (err.code), err.message, { maxBytes });
      }
      throw err;
    }
    let { key: tempKey, sha256, size } = received;
    let release = () => {};
    try {
      const mime = TypeSniffer.sniff(received.head) ?? TypeSniffer.textType(received.head, o.name);
      if (!mime || !allowed.includes(mime)) {
        throw new MediaError('UNSUPPORTED_TYPE', mime ? `type ${mime} is not allowed` : 'file type not recognised', { allowed });
      }
      if (this.scanner) {
        /** @type {{ clean: boolean, signature?: string }|null} */ let verdict = null;
        try {
          const path = await this.storage.localPath(/** @type {any} */ (tempKey));
          if (!path) throw new Error('this storage driver has no local file to scan');
          verdict = await this.scanner.scan(path);
        } catch (err) {
          this.log.error({ err: err instanceof Error ? err.message : String(err) }, 'virus scan unavailable');
          if (this.options.scanFailOpen) { /* accepted unscanned, by configuration */ } else if (/** @type {{ sizeLimit?: boolean }} */ (err)?.sizeLimit) {
            // Not an outage: clamd refuses streams over its StreamMaxLength. Retrying cannot help; the operator must raise the limit.
            throw new MediaError('SCAN_SIZE_LIMIT', `the upload (${size} bytes) is larger than the virus scanner accepts; raise clamd's StreamMaxLength (and MaxFileSize/MaxScanSize) above the largest allowed upload`, { size });
          } else {
            throw new MediaError('SCAN_UNAVAILABLE', 'the virus scanner cannot be reached; try again later');
          }
        }
        if (verdict && !verdict.clean) {
          const kept = this.#holdQuarantine(owner, size);
          if (!kept) {
            this.log.warn({ signature: verdict.signature, ...owner, sha256 }, 'infected upload discarded: no quarantine room left for its owner');
            throw new MediaError('INFECTED', `the file contains malware (${verdict.signature}); it was not kept`, { signature: verdict.signature });
          }
          release = kept;
          const id = Ids.create('qua', this.now());
          const name = FileName.sanitize(o.name, mime);
          await this.storage.quarantine(/** @type {any} */ (tempKey), id);
          this.files.quarantineAdd({ id, ...owner, name, mime, size, sha256, signature: /** @type {string} */ (verdict.signature) }, this.now());
          release(); // the row counts from here on
          this.log.warn({ quarantineId: id, signature: verdict.signature, ...owner, sha256 }, 'infected upload quarantined');
          throw new MediaError('INFECTED', `the file contains malware (${verdict.signature}); it was quarantined`, { quarantineId: id, signature: verdict.signature });
        }
      }
      /** @type {number|null} */ let width = null;
      /** @type {number|null} */ let height = null;
      if (TypeSniffer.isRasterImage(mime)) {
        const input = await this.#readInput(tempKey);
        const info = await this.images.inspect(input);
        width = info.width;
        height = info.height;
        if (this.options.stripImageMetadata) {
          const normalized = await this.images.normalize(input, mime);
          const cleanKey = this.storage.tempKey();
          await this.storage.writeAtomic(cleanKey, normalized.buffer);
          await this.storage.discard(tempKey);
          tempKey = cleanKey;
          sha256 = createHash('sha256').update(normalized.buffer).digest('hex');
          size = normalized.buffer.length;
          width = normalized.width;
          height = normalized.height;
        }
      }
      /** @type {import('../storage/storage.js').ObjectKey} */
      const key = { kind: 'object', sha256 };
      // The size is final only now (normalising may have changed it), and other uploads of this owner may
      // have finished meanwhile. Checked before the object exists, so a refusal leaves nothing to clean up.
      release = this.#holdQuota(owner, size);
      room.release(); // `committing` counts them now
      const stored = await this.storage.commit(tempKey, key);
      const record = this.files.createFile({
        ...owner,
        blob: { sha256, size, mime, width, height },
        name: FileName.sanitize(o.name, mime),
        visibility: o.visibility ?? 'private',
        tags: o.tags ?? [],
      }, this.now(), o.onCreate);
      release(); // the row counts from here on
      // Stage 8.2: `stored === true` means we just linked these bytes ourselves — commit() already
      // consumed tempKey, nothing to heal. `stored === false` (deduped: the object already existed)
      // is the one case a stale purge's fencing rename (`Storage#detachForDelete`, see
      // docs/READINESS.md "Purge/upload race") could have quarantined those exact bytes in the
      // narrow window between our dedup check and our `createFile` row landing. Self-heal closes
      // this: confirm with `exists()`, and if genuinely gone, `commit()` again from our own
      // still-held tempKey. This is provably sufficient in exactly one attempt (see
      // `SELF_HEAL_ATTEMPTS`'s doc) — not a probabilistic retry loop.
      if (!stored) {
        let healed = await this.storage.exists(key);
        for (let attempt = 0; !healed && attempt < MediaService.SELF_HEAL_ATTEMPTS; attempt++) {
          await this.storage.commit(tempKey, key);
          healed = await this.storage.exists(key);
        }
        if (!healed) {
          throw new Error(`object ${sha256} missing after self-heal — this should be structurally impossible; see docs/READINESS.md "Purge/upload race"`);
        }
      }
      await this.storage.discard(tempKey);
      this.log.info({ fileId: record.id, sha256, mime, size, ...owner }, 'file stored');
      return record;
    } catch (err) {
      release();
      await this.storage.discard(tempKey);
      room.release();
      throw err;
    }
  }

  /**
   * Issue a ticket a browser can use to upload once, directly, without an API key. With `totalBytes`
   * the ticket is a chunked, resumable session (`PUT …/chunks/:index`, then `POST …/complete`): the
   * size is fixed up front so the limit and the quota are checked before a single byte arrives.
   * @param {OwnerRef & { visibility?: Visibility, maxBytes?: number, allowedTypes?: string[], name?: string|null, totalBytes?: number, chunkSize?: number, tags?: string[] }} t
   * @returns {{ token: string, uploadUrl: string, expiresAt: number, maxBytes: number, allowedTypes: string[], chunked: { totalBytes: number, chunkSize: number, chunkCount: number }|null }}
   */
  createTicket(t) {
    /** @type {OwnerRef} */
    const owner = { apiKeyId: t.apiKeyId, endUserId: t.endUserId ?? null };
    const limit = this.limitFor(t.apiKeyId);
    const chunked = t.totalBytes !== undefined;
    if (!chunked && t.chunkSize !== undefined) throw new MediaError('INVALID_ARGUMENT', 'chunkSize needs totalBytes');
    const maxBytes = chunked ? /** @type {number} */ (t.totalBytes) : t.maxBytes ?? limit;
    if (chunked && t.maxBytes !== undefined && t.maxBytes < maxBytes) throw new MediaError('INVALID_ARGUMENT', 'totalBytes is larger than maxBytes');
    if (maxBytes < 1 || maxBytes > limit) {
      throw new MediaError('INVALID_ARGUMENT', `${chunked ? 'totalBytes' : 'maxBytes'} must be 1..${limit}`);
    }
    const allowedTypes = t.allowedTypes ?? this.options.allowedTypes;
    const unknown = allowedTypes.filter((x) => !this.options.allowedTypes.includes(x));
    if (unknown.length) throw new MediaError('INVALID_ARGUMENT', `types not allowed by this service: ${unknown.join(', ')}`);
    // An owner whose quota is used up gets no ticket: the browser would otherwise upload the whole file to a 507.
    // A chunked session knows its size, so it is refused as soon as it would not fit.
    const quota = this.quotaFor(t.apiKeyId);
    if (quota !== null) {
      const used = this.#countedBytes(owner, quota);
      if (used >= quota || (chunked && used + maxBytes > quota)) throw new MediaError('QUOTA_EXCEEDED', chunked ? `an upload of ${maxBytes} bytes would exceed the storage quota of ${quota} bytes` : `storage quota of ${quota} bytes is used up`, { quotaBytes: quota, usedBytes: used });
    }
    const tags = Tags.normalize(t.tags);
    /** @type {{ totalBytes: number, chunkSize: number, chunkCount: number }|null} */
    let plan = null;
    if (chunked) {
      const maxChunk = this.options.maxChunkBytes ?? MediaService.DEFAULT_MAX_CHUNK_BYTES;
      if (t.chunkSize !== undefined && (t.chunkSize < 1 || t.chunkSize > maxChunk)) throw new MediaError('INVALID_ARGUMENT', `chunkSize must be 1..${maxChunk}`, { maxChunkBytes: maxChunk });
      const chunkSize = Math.min(t.chunkSize ?? maxChunk, maxBytes); // a file smaller than one chunk is one chunk
      const chunkCount = Math.ceil(maxBytes / chunkSize);
      if (chunkCount > MediaService.MAX_CHUNKS) throw new MediaError('INVALID_ARGUMENT', `the upload would need ${chunkCount} chunks; at most ${MediaService.MAX_CHUNKS} are allowed, use a larger chunkSize`, { maxChunks: MediaService.MAX_CHUNKS });
      plan = { totalBytes: maxBytes, chunkSize, chunkCount };
    }
    const { token, expiresAt } = this.tickets.create({
      ...owner, visibility: t.visibility ?? 'private', maxBytes, allowedTypes: t.allowedTypes ?? null, name: t.name ?? null,
      ttlMs: chunked ? (this.options.uploadTtlMs ?? MediaService.DEFAULT_UPLOAD_TTL_MS) : this.options.uploadTicketTtlSec * 1000,
      totalBytes: plan?.totalBytes ?? null, chunkSize: plan?.chunkSize ?? null, tags,
    }, this.now());
    return { token, uploadUrl: `${this.options.publicBaseUrl}/v1/uploads/${token}`, expiresAt, maxBytes, allowedTypes, chunked: plan };
  }

  // ---------------------------------------------------------------- chunked uploads

  /**
   * Refuse a ticket that belongs to another owner, with the answer an unknown one gets. For a request
   * that carries an API key besides the token; without one the token alone is the credential.
   * @param {string} token
   * @param {OwnerRef|undefined} scope  undefined = any owner (admin keys).
   */
  assertTicketOwner(token, scope) {
    const ticket = this.tickets.find(token);
    if (ticket && !Owner.owns(ticket, scope)) throw new MediaError('INVALID_TICKET', 'upload ticket is invalid, used or expired');
  }

  /**
   * The live chunked session behind a token, or the matching error.
   * @param {string} token
   * @returns {import('../types.js').TicketRow & { total_bytes: number, chunk_size: number }}
   */
  #chunkedSession(token) {
    const ticket = this.tickets.live(token, this.now());
    if (!ticket) throw new MediaError('INVALID_TICKET', 'upload ticket is invalid, used or expired');
    if (ticket.total_bytes === null || ticket.chunk_size === null) throw new MediaError('NOT_CHUNKED', 'this ticket is a single PUT upload, not a chunked session');
    return /** @type {any} */ (ticket);
  }

  /** @param {{ total_bytes: number, chunk_size: number }} s */
  static #chunkCount(s) {
    return Math.ceil(s.total_bytes / s.chunk_size);
  }

  /**
   * Where a chunked session stands: which chunk indexes have arrived.
   * @param {string} token
   */
  uploadStatus(token) {
    const s = this.#chunkedSession(token);
    const received = this.tickets.chunks(TicketStore.hash(token)).map((c) => c.idx);
    return MediaService.#sessionView(s, received);
  }

  /** @param {import('../types.js').TicketRow & { total_bytes: number, chunk_size: number }} s @param {number[]} received */
  static #sessionView(s, received) {
    const chunkCount = MediaService.#chunkCount(s);
    return { totalBytes: s.total_bytes, chunkSize: s.chunk_size, chunkCount, received, complete: received.length === chunkCount, expiresAt: s.expires_at, visibility: s.visibility, name: s.name, tags: s.tags ? JSON.parse(s.tags) : [] };
  }

  /**
   * Store one chunk. Every chunk but the last must be exactly `chunkSize` long; the last one is
   * whatever remains. Size and the optional client checksum (`X-Chunk-Sha256`) are verified before
   * the chunk is stored: re-sending an index replaces the earlier chunk, a refused one leaves it
   * (and every other chunk) as it was. Chunks count against the owner's quota while they are staged.
   * @param {string} token
   * @param {number} index
   * @param {NodeJS.ReadableStream} stream
   * @param {{ sha256?: string }} [o]
   */
  async putChunk(token, index, stream, o = {}) {
    const s = this.#chunkedSession(token);
    const chunkCount = MediaService.#chunkCount(s);
    if (index >= chunkCount) throw new MediaError('INVALID_ARGUMENT', `chunk index must be 0..${chunkCount - 1}`, { chunkCount });
    const expected = index === chunkCount - 1 ? s.total_bytes - s.chunk_size * (chunkCount - 1) : s.chunk_size;
    const hash = TicketStore.hash(token);
    const stored = this.tickets.chunks(hash).find((c) => c.idx === index);
    const release = this.#holdChunkQuota(Owner.of(s), expected, stored?.size ?? 0);
    const releaseDisk = this.unwritten.take(Owner.of(s), expected);
    try {
      await this.#assertFreeSpace();
      const written = await this.storage.writeChunk(hash, index, stream, { size: expected, sha256: o.sha256?.toLowerCase() });
      if (!this.tickets.open(hash)) { // aborted or completed while the chunk was on its way: do not leave files nobody would remove
        await this.storage.discardChunks(hash);
        throw new MediaError('INVALID_TICKET', 'upload ticket is invalid, used or expired');
      }
      this.tickets.chunkReceived(hash, { idx: index, ...written }, this.now());
    } catch (err) {
      if (err instanceof ChunkRejectedError && err.code === 'WRONG_CHECKSUM') {
        throw new MediaError('CHUNK_CHECKSUM_MISMATCH', `chunk ${index} arrived with sha256 ${err.received.sha256}, the client announced ${o.sha256}`, { index, sha256: err.received.sha256 });
      }
      if (err instanceof ChunkRejectedError) {
        throw new MediaError('CHUNK_SIZE_MISMATCH', `chunk ${index} must be exactly ${expected} bytes`, { index, expectedBytes: expected, ...(err.received.size === null ? {} : { receivedBytes: err.received.size }) });
      }
      if (err instanceof UploadError) throw new MediaError(/** @type {'EMPTY'|'STREAM_ERROR'} */ (err.code), err.message, { index, expectedBytes: expected });
      throw err;
    } finally {
      release();
      releaseDisk();
    }
    return this.uploadStatus(token);
  }

  /**
   * Assemble the chunks into one upload: the same sniffing, scanning, normalisation and quota rules
   * as a direct upload apply to the whole. The ticket is consumed on success and released on failure
   * (the chunks stay until the session expires, so a `SCAN_UNAVAILABLE` can simply be retried). Every
   * chunk is checked against its recorded checksum on the way; one that no longer matches is
   * forgotten and named as missing, so the client sends just that one again.
   * @param {string} token
   * @param {{ name?: string|null }} [o]
   * @returns {Promise<FileRecord>}
   */
  async completeUpload(token, o = {}) {
    const s = this.#chunkedSession(token);
    const hash = TicketStore.hash(token);
    const chunkCount = MediaService.#chunkCount(s);
    const chunks = this.tickets.chunks(hash);
    const have = new Set(chunks.map((c) => c.idx));
    const missing = Array.from({ length: chunkCount }, (_, i) => i).filter((i) => !have.has(i));
    if (missing.length) throw new MediaError('UPLOAD_INCOMPLETE', `${missing.length} of ${chunkCount} chunks are missing`, { missing: missing.slice(0, 100), chunkCount });
    const ticket = this.tickets.claim(token, this.now());
    if (!ticket) throw new MediaError('INVALID_TICKET', 'upload ticket is invalid, used or expired');
    let record;
    try {
      record = await this.upload(this.storage.assembleChunks(hash, chunks), {
        ...Owner.of(ticket),
        visibility: ticket.visibility,
        maxBytes: ticket.max_bytes,
        allowedTypes: ticket.allowed_types ? JSON.parse(ticket.allowed_types) : undefined,
        name: o.name ?? ticket.name,
        tags: ticket.tags ? JSON.parse(ticket.tags) : [],
        expectedBytes: s.total_bytes,
        staged: true,
        onCreate: (fileId) => this.tickets.complete(token, fileId),
      });
    } catch (err) {
      this.tickets.release(token);
      if (!(err instanceof DamagedChunkError)) throw err;
      this.tickets.forgetChunk(hash, err.chunk);
      this.log.warn({ index: err.chunk.idx }, err.message);
      throw new MediaError('UPLOAD_INCOMPLETE', `${err.message}; send it again`, { missing: [err.chunk.idx], chunkCount });
    }
    // The file exists: leftover chunk files are only disk space, removed at the latest when the session expires.
    await this.storage.discardChunks(hash).catch((err) => this.log.error({ err }, 'failed to remove the chunks of a completed upload session'));
    return record;
  }

  /**
   * Abort a chunked session: its chunks are removed now instead of at expiry. A completed or
   * unknown session answers `INVALID_TICKET`.
   * @param {string} token
   */
  async abortUpload(token) {
    this.#chunkedSession(token);
    const hash = TicketStore.hash(token);
    await this.storage.discardChunks(hash);
    this.tickets.remove(hash);
  }

  /**
   * Upload against a ticket. The ticket is released if the upload fails so the client can retry.
   * @param {string} token
   * @param {NodeJS.ReadableStream} stream
   * @param {{ name?: string|null, expectedBytes?: number }} [o]
   * @returns {Promise<FileRecord>}
   */
  async uploadWithTicket(token, stream, o = {}) {
    const ticket = this.tickets.claim(token, this.now());
    if (!ticket) throw new MediaError('INVALID_TICKET', 'upload ticket is invalid, used or expired');
    if (ticket.total_bytes !== null) {
      this.tickets.release(token);
      throw new MediaError('INVALID_ARGUMENT', 'this ticket is a chunked session: send its chunks to /chunks/:index and complete it');
    }
    try {
      const record = await this.upload(stream, {
        ...Owner.of(ticket),
        visibility: ticket.visibility,
        maxBytes: ticket.max_bytes,
        allowedTypes: ticket.allowed_types ? JSON.parse(ticket.allowed_types) : undefined,
        name: o.name ?? ticket.name,
        tags: ticket.tags ? JSON.parse(ticket.tags) : [],
        expectedBytes: o.expectedBytes,
        onCreate: (fileId) => this.tickets.complete(token, fileId),
      });
      return record;
    } catch (err) {
      this.tickets.release(token);
      throw err;
    }
  }

  // ---------------------------------------------------------------- files

  /**
   * Live file by id, optionally scoped to an owner.
   * @param {string} id
   * @param {OwnerRef} [scope]  undefined = any owner (admin keys).
   * @returns {FileRecord}
   */
  get(id, scope) {
    const f = this.files.byId(id);
    if (!f || f.deleted_at !== null || !Owner.owns(f, scope)) throw new MediaError('NOT_FOUND', 'file not found');
    return f;
  }

  /**
   * @param {OwnerRef|undefined} scope  undefined = any owner (admin keys), then `apiKeyId`/`endUserId` of `q` may narrow it.
   * @param {import('../store/file-store.js').ListQuery} q  `deleted`: the trash instead of the live files; `q`/`mime`/`sha256`/`tag` narrow it.
   */
  list(scope, q) {
    return this.files.list(scope ? { ...q, apiKeyId: scope.apiKeyId, endUserId: scope.endUserId ?? null } : q);
  }

  /**
   * @param {string} id
   * @param {OwnerRef|undefined} scope  undefined = any owner (admin keys).
   * @param {{ visibility?: Visibility, name?: string, tags?: string[] }} patch  `tags` replaces the whole set.
   * @returns {FileRecord}
   */
  update(id, scope, patch) {
    const f = this.get(id, scope);
    const clean = {
      ...patch,
      ...(patch.name !== undefined ? { name: FileName.sanitize(patch.name, f.mime) } : {}),
      ...(patch.tags !== undefined ? { tags: Tags.normalize(patch.tags) } : {}),
    };
    this.files.update(id, Owner.of(f), clean, this.now());
    return this.get(id, scope);
  }

  /**
   * Soft delete; bytes are removed by {@link purge} after the grace period.
   * @param {string} id
   * @param {OwnerRef|undefined} scope  undefined = any owner (admin keys).
   */
  delete(id, scope) {
    const f = this.get(id, scope);
    this.files.softDelete(id, Owner.of(f), this.now());
    this.log.info({ fileId: id, ...Owner.of(f) }, 'file soft-deleted');
  }

  /**
   * Remove a file for good, now: row, tags, and — when no other file shares the content — the
   * object and its variants. Works on live files and on files in the trash. The bytes go through the
   * same two-phase mark/finalize protocol as the grace-period purge, scoped to this one sha256, so a
   * concurrent upload of identical content keeps them (see docs/READINESS.md "Purge/upload race").
   * @param {string} id
   * @param {OwnerRef|undefined} scope  undefined = any owner (admin keys).
   * @returns {Promise<{ bytesRemoved: boolean }>}
   */
  async purgeNow(id, scope) {
    const f = this.files.byId(id);
    if (!f || !Owner.owns(f, scope)) throw new MediaError('NOT_FOUND', 'file not found');
    this.files.hardDelete(id, this.now());
    this.files.markOrphanBlobs(f.sha256);
    const confirmed = this.files.finalizeOrphanBlobs(f.sha256);
    let bytesRemoved = false;
    if (confirmed.length) {
      const token = randomUUID();
      const detached = await this.storage.detachForDelete({ kind: 'object', sha256: f.sha256 }, token);
      if (detached) await this.storage.discardDetached(token);
      bytesRemoved = detached;
    }
    this.log.info({ fileId: id, ...Owner.of(f), sha256: f.sha256, bytesRemoved }, 'file purged');
    return { bytesRemoved };
  }

  /**
   * Undo a soft delete within the grace period. The trash does not count against the quota, so the
   * file must fit its owner's quota again (also when an admin key restores it).
   * @param {string} id
   * @param {OwnerRef|undefined} scope  undefined = any owner (admin keys).
   * @returns {FileRecord}
   */
  restore(id, scope) {
    const f = this.files.byId(id);
    if (!f || !Owner.owns(f, scope)) throw new MediaError('NOT_FOUND', 'file not found');
    if (f.deleted_at !== null) {
      const release = this.#holdQuota(Owner.of(f), f.size, { what: 'restoring this file', stored: true });
      try { this.files.restore(id, Owner.of(f), this.now()); } finally { release(); }
    }
    return this.get(id, scope);
  }

  /**
   * Give a file, live or in the trash, to another owner (admin keys): how files uploaded before their
   * key acted for end users get their user. A live file must fit the new owner's quota.
   * @param {string} id
   * @param {{ apiKeyId?: string, endUserId: string|null }} to  Without `apiKeyId` the key stays.
   * @returns {{ file: FileRecord, previous: OwnerRef }}
   */
  assign(id, to) {
    const f = this.files.byId(id);
    if (!f) throw new MediaError('NOT_FOUND', 'file not found');
    const previous = Owner.of(f);
    const owner = { apiKeyId: to.apiKeyId ?? f.api_key_id, endUserId: to.endUserId };
    if (Owner.key(owner) !== Owner.key(previous)) {
      const release = f.deleted_at === null ? this.#holdQuota(owner, f.size, { what: 'this file', stored: true }) : () => {};
      try { this.files.setOwner(id, owner, this.now()); } finally { release(); }
      this.log.info({ fileId: id, ...owner, previous }, 'file assigned to another owner');
    }
    return { file: /** @type {FileRecord} */ (this.files.byId(id)), previous };
  }

  // ---------------------------------------------------------------- delivery

  /**
   * Storage key and type of the bytes to serve for a variant, generating it on first request.
   * @param {FileRecord} f
   * @param {string} variant "original" or a preset name.
   * @param {{ signal?: AbortSignal }} [o] `signal`: this ONE caller's own abort (e.g. its HTTP
   *   client disconnected) — stops THIS call from waiting any longer and lets it return control
   *   to its caller, but never cancels the underlying generation itself: `#generate`'s promise is
   *   shared by every concurrent request for the same (object, variant) (see below), so one
   *   caller giving up must never fail the others still waiting on the same result, and the
   *   generation is left to finish and populate the cache regardless.
   * @returns {Promise<{ key: StorageKey, mime: string, size: number }>}
   */
  async resolve(f, variant, { signal } = {}) {
    if (variant === 'original') return { key: { kind: 'object', sha256: f.sha256 }, mime: f.mime, size: f.size };
    const spec = this.variants.get(variant);
    if (!spec) throw new MediaError('UNKNOWN_VARIANT', `unknown variant "${variant}"`);
    if (!TypeSniffer.isRasterImage(f.mime)) throw new MediaError('NOT_AN_IMAGE', 'variants exist for images only');
    /** @type {StorageKey} */
    const key = { kind: 'variant', sha256: f.sha256, name: variant, version: this.images.variantVersion(spec) };
    let st = await this.storage.stat(key);
    if (!st) {
      await MediaService.#abortable(this.#generate(f, spec, key), signal);
      st = await this.storage.stat(key);
      if (!st) throw new Error('variant vanished after generation');
    }
    return { key, mime: 'image/webp', size: st.size };
  }

  /**
   * @param {FileRecord} f
   * @param {VariantSpec} spec
   * @param {import('../storage/storage.js').VariantKey} key
   */
  #generate(f, spec, key) {
    const cacheKey = `${key.sha256}:${key.name}:${key.version}`;
    let p = this.inflight.get(cacheKey);
    if (p) return p; // Layer 1 (dedupe): share the one generation already in flight; no semaphore wait at all.
    p = (async () => {
      // Layer 2 (bounded concurrency): only a genuinely new generation reaches here. Bounded by
      // `variantWaitTimeoutMs` only — NOT by any individual caller's signal, since this promise
      // may be shared by several callers (see `resolve`'s doc); one of them disconnecting must
      // not abandon a wait the others are still relying on.
      const release = await this.semaphore.acquire({ timeoutMs: this.options.variantWaitTimeoutMs }).catch((err) => {
        throw err instanceof SemaphoreTimeoutError || err instanceof SemaphoreQueueFullError
          ? new MediaError('VARIANT_BUSY', 'too many variants are being generated right now; try again shortly')
          : err;
      });
      try {
        const started = Date.now();
        const input = await this.#readInput({ kind: 'object', sha256: f.sha256 });
        const buffer = await this.images.variant(input, spec);
        await this.storage.writeAtomic(key, buffer);
        await this.storage.discardOtherVersions(key).catch((err) => this.log.warn({ err, sha256: f.sha256 }, 'failed to remove the old version of a variant'));
        this.log.info({ sha256: f.sha256, variant: spec.name, bytes: buffer.length, durationMs: Date.now() - started }, 'variant generated');
      } finally {
        release();
      }
    })().finally(() => this.inflight.delete(cacheKey));
    this.inflight.set(cacheKey, p);
    return p;
  }

  /**
   * Race `promise` against `signal` without affecting `promise` itself — used so ONE caller's
   * abort only stops that caller's own wait, never a generation or semaphore wait shared with
   * others.
   * @param {Promise<void>} promise
   * @param {AbortSignal|undefined} signal
   */
  static #abortable(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('aborted', 'AbortError'));
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new DOMException('aborted', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }

  /**
   * Bytes for `key` as whatever `ImageProcessor` (sharp) can decode most efficiently: a real
   * local path when the backend has one (`Storage#localPath` — always true for `LocalStorage`),
   * or the fully-buffered content otherwise. This is the one place `MediaService` ever sees
   * something path-shaped, and it is never retained, logged or passed anywhere except straight
   * into `sharp`.
   * @param {StorageKey|import('../storage/storage.js').TempKey} key
   * @returns {Promise<string|Buffer>}
   */
  async #readInput(key) {
    const localPath = await this.storage.localPath(key);
    if (localPath !== null) return localPath;
    return streamToBuffer(await this.storage.open(key));
  }

  /**
   * Whether a download request may proceed. Public files: always. Private: valid signature.
   * @param {FileRecord} f
   * @param {string} variant
   * @param {{ exp?: string, sig?: string }} query
   */
  authorize(f, variant, query) {
    return f.visibility === 'public' || this.signer.verify({ fileId: f.id, variant, exp: query.exp, sig: query.sig }, this.now());
  }

  /**
   * Download URL. Private files get a signature valid for `ttlSec` (default from config).
   * @param {FileRecord} f
   * @param {string} variant
   * @param {number} [ttlSec]
   * @returns {{ url: string, expiresAt: string|null }}
   */
  url(f, variant, ttlSec = this.options.signedUrlTtlSec) {
    const base = `${this.options.publicBaseUrl}/files/${f.id}/${variant}`;
    if (f.visibility === 'public') return { url: base, expiresAt: null };
    const exp = Math.floor(this.now() / 1000) + ttlSec;
    return { url: `${base}?${this.signer.query(f.id, variant, exp)}`, expiresAt: new Date(exp * 1000).toISOString() };
  }

  /**
   * All URLs for a file: original plus every variant when it is an image.
   * @param {FileRecord} f
   * @param {number} [ttlSec]
   */
  urls(f, ttlSec) {
    /** @type {Record<string, { url: string, expiresAt: string|null }>} */
    const out = { original: this.url(f, 'original', ttlSec) };
    if (TypeSniffer.isRasterImage(f.mime)) for (const name of this.variants.keys()) out[name] = this.url(f, name, ttlSec);
    return out;
  }

  // ---------------------------------------------------------------- maintenance

  /**
   * Hard-delete files past the grace period, drop orphaned blobs and their bytes, expire tickets.
   *
   * Stage 8.2 blob/byte cleanup protocol (see docs/READINESS.md "Purge/upload race" for the full
   * analysis) — deliberately not one transaction, so a concurrent upload's DB write has a real
   * chance to land in between:
   * 1. `markOrphanBlobs()` — mark every currently-orphaned, not-already-marked blob row.
   * 2. `finalizeOrphanBlobs()` — compare-and-swap delete: a row is only actually deleted if its
   *    mark is still exactly what was just set (or set by an earlier, crashed pass) — a
   *    concurrent upload referencing that content again in the meantime already cleared it
   *    (`FileStore#createFile`'s blob upsert), and that row survives instead.
   * 3. For each row step 2 actually deleted: a final guard re-check of `files.blob(sha256)` — a
   *    fresh upload's DB write can land after the CAS delete but before this loop reaches it; if a
   *    row exists now, skip physical action for this sha256 entirely. This is an optimization, not
   *    the correctness argument: it only narrows how often step 4 runs.
   * 4. `storage.detachForDelete(key, token)` — one atomic rename, fencing the canonical object
   *    (and its variant directory) into quarantine scoped to a fresh, single-use token. This is the
   *    actual correctness primitive: the instant it returns, the canonical path is either already
   *    free for a concurrent `commit()`/`writeAtomic()` to recreate independently, or it was free
   *    before this ran and a concurrent upload already recreated it (nothing to detach). Either
   *    way, this purge can never again touch whatever now lives at the canonical path — only
   *    `discardDetached(token)` on its own quarantine copy.
   * 5. `storage.reconcileTrash(...)` — post-production Phase 4: sweeps quarantine for entries step
   *    4 detached but a crash prevented step 4's own `discardDetached(token)` from ever running for
   *    (the accepted disk leak the Stage 8.2 crash-window tests document). Runs every pass —
   *    startup, timer and manual alike — same as every step above; never touches the canonical
   *    namespaces, only quarantine's own.
   * 6. Expired chunked upload sessions lose their chunk files before `tickets.purge` drops the rows.
   * @returns {Promise<{ files: number, blobs: number, tickets: number, uploads: number, trashReconciled: number, trashSkipped: number, trashErrors: number, quarantine: number }>}
   */
  async purge() {
    const now = this.now();
    const files = this.files.purgeExpiredFiles(now - this.options.deleteGraceMs, now);
    this.files.markOrphanBlobs();
    const confirmed = this.files.finalizeOrphanBlobs();
    for (const sha256 of confirmed) {
      try {
        if (this.files.blob(sha256)) continue; // final guard: a fresh upload already reclaimed this sha256
        const token = randomUUID();
        const detached = await this.storage.detachForDelete({ kind: 'object', sha256 }, token);
        if (detached) await this.storage.discardDetached(token);
      } catch (err) {
        // The DB row is already gone — permanently, correctly — regardless of whether this
        // succeeds. A failure here leaks orphan bytes on disk (no live reference exists, accepted
        // per docs/READINESS.md); it must never abort cleanup of the other confirmed blobs.
        this.log.error({ err, sha256 }, 'failed to purge blob bytes; DB row already deleted, bytes may need manual cleanup');
      }
    }
    const { reconciled: trashReconciled, skipped: trashSkipped, errors: trashErrors } = await this.storage.reconcileTrash({
      graceMs: this.options.trashGraceMs, maxEntries: this.options.trashMaxEntries, now,
    });
    if (trashErrors) this.log.error({ trashErrors }, 'trash reconciliation had failures; see storage-level logs/manual inspection');
    let uploads = 0;
    for (const hash of this.tickets.expiredChunked(now)) {
      try { await this.storage.discardChunks(hash); uploads++; } catch (err) { this.log.error({ err }, 'failed to remove the chunks of an expired upload session'); }
    }
    const tickets = this.tickets.purge(now);
    let quarantine = 0;
    for (const id of this.files.quarantineOlderThan(now - (this.options.quarantineDays ?? 30) * 86_400_000)) {
      await this.storage.removeQuarantined(id);
      if (this.files.quarantineRemove(id)) quarantine++;
    }
    return { files, blobs: confirmed.length, tickets, uploads, trashReconciled, trashSkipped, trashErrors, quarantine };
  }

  /**
   * Infected uploads kept for review, newest first.
   * @param {{ limit: number, before?: { createdAt: number, id: string } }} q
   */
  listQuarantine(q) {
    return this.files.quarantined(q);
  }

  /** Delete one quarantined upload (record and bytes). @param {string} id */
  async deleteQuarantined(id) {
    if (!this.files.quarantinedOne(id)) throw new MediaError('NOT_FOUND', 'no such quarantined upload');
    await this.storage.removeQuarantined(id);
    this.files.quarantineRemove(id);
  }
}
