/** Shared JSDoc typedefs for the media service. No runtime exports. */

/**
 * @typedef {object} ApiKey
 * @property {string} id
 * @property {string} secret
 * @property {'read'|'write'|'readwrite'|'admin'} role  The platform scheme; `readwrite` when the entry names none, `admin` for ids in `ADMIN_KEYS`.
 * @property {string[]|null} [scopes]  Flags of the entry's 4th field; `enduser` marks a key that acts for end users.
 */

/**
 * The owner of a file: an API key and, for a key that acts for end users, one of its users. Null (or
 * left out) means the key itself.
 * @typedef {object} OwnerRef
 * @property {string} apiKeyId
 * @property {string|null} [endUserId]
 */

/**
 * @typedef {object} VariantSpec
 * @property {string} name
 * @property {number} width
 * @property {number|null} height
 * @property {'cover'|'inside'|'contain'} fit
 */

/**
 * @typedef {object} ConfigValues
 * @property {number} port
 * @property {string} host
 * @property {string} logLevel
 * @property {string[]} trustedProxies  Reverse proxies whose forwarding headers count (`TRUSTED_PROXIES`); [] = none.
 * @property {{ certPath: string, keyPath: string }|null} tls
 * @property {{ url: string, apiKey: string }|null} audit   Audit service to forward events to; null = off.
 * @property {number} auditDrainMs  Budget for delivering the audit backlog at shutdown (`AUDIT_DRAIN_MS`).
 * @property {string} dbPath
 * @property {string} [dbBackupDir]
 * @property {string} dataDir
 * @property {string} publicBaseUrl
 * @property {ApiKey[]} apiKeys
 * @property {number} rateLimitMax
 * @property {string} signingSecret
 * @property {string} [signingSecretPrevious]  Accepted for verification only during a rotation grace period; never used to sign.
 * @property {'local'} storageDriver
 * @property {number} maxConcurrentVariants   Bounded CPU-heavy variant generations at once, process-wide.
 * @property {number} variantWaitTimeoutMs    Bound on how long a new (non-deduped) generation waits for a free slot.
 * @property {number} maxUploadBytes
 * @property {Record<string, number>} keyMaxUploadBytes  Per-key override of maxUploadBytes (key id to bytes).
 * @property {Record<string, number>} keyQuotaBytes      Per-key storage quota: bytes of live files the key, or each end user of a key that acts for them, may own.
 * @property {number} defaultQuotaBytes   Quota of keys without their own; 0 = unlimited.
 * @property {number} minFreeBytes        Uploads are refused while the data volume has less free space; 0 = no check.
 * @property {number} maxImagePixels
 * @property {string[]} allowedTypes
 * @property {VariantSpec[]} variants
 * @property {number} variantQuality
 * @property {boolean} stripImageMetadata
 * @property {{ host: string, port: number, timeoutMs: number }|null} clamd  ClamAV daemon for upload scans; null = no scan.
 * @property {boolean} scanFailOpen     Accept uploads when clamd cannot be reached (default: refuse with 503).
 * @property {number} quarantineDays    Infected uploads are kept this long, then purged.
 * @property {string[]} adminKeys       Key ids with the `admin` role (by role or `ADMIN_KEYS`): they see and manage every key's files and the quarantine.
 * @property {number} maxChunkBytes      Largest chunk of a chunked upload (`MAX_CHUNK_BYTES`).
 * @property {number} uploadTtlMinutes   How long a chunked upload session stays open (`UPLOAD_TTL_MINUTES`).
 * @property {{ url: string, apiKey: string, timeoutMs: number }|null} webhookOut  atc-webhook-out for file events; null = no events.
 * @property {number} signedUrlTtlSec
 * @property {number} uploadTicketTtlSec
 * @property {number} deleteGraceDays
 * @property {number} trashGraceMs      How long a detachForDelete()'d quarantine entry sits before reconciliation removes it.
 * @property {number} trashMaxEntries   Cap on how many quarantine entries one maintenance pass inspects.
 * @property {string[]} corsOrigins
 */

/** @typedef {import('./config.js').Config} Config */

/** @typedef {'public'|'private'} Visibility */

/**
 * Content-addressed stored object; shared by every file with the same bytes.
 * @typedef {object} BlobRow
 * @property {string} sha256
 * @property {number} size
 * @property {string} mime          Type of the first upload of these bytes; a file has its own.
 * @property {number|null} width
 * @property {number|null} height
 * @property {number} created_at
 * @property {string|null} [delete_token]  Stage 8.1: set while a purge pass has provisionally marked this blob orphaned; NULL when live or once finalized/reclaimed.
 */

/**
 * @typedef {object} FileRow
 * @property {string} id
 * @property {string} api_key_id
 * @property {string|null} end_user_id  The user the key acted for; null for the key's own files.
 * @property {string} blob_sha256
 * @property {string} mime          Sniffed type of this upload; the same bytes may be stored under another one by someone else.
 * @property {string} name          Sanitised original file name.
 * @property {Visibility} visibility
 * @property {number} created_at
 * @property {number|null} deleted_at
 * @property {string} [name_norm]   Lower-cased name, the column `q=` searches.
 */

/** Joined file + blob row returned by FileStore reads; `tags_json` is the sorted JSON array of the file's tags. @typedef {FileRow & Omit<BlobRow, 'created_at'|'mime'> & { tags_json: string }} FileRecord */

/**
 * @typedef {object} TicketRow
 * @property {string} token_hash
 * @property {string} api_key_id
 * @property {string|null} end_user_id
 * @property {Visibility} visibility
 * @property {number} max_bytes
 * @property {string|null} allowed_types  JSON array or null = service default.
 * @property {string|null} name
 * @property {number} expires_at
 * @property {number|null} used_at
 * @property {string|null} file_id
 * @property {number} created_at
 * @property {number|null} total_bytes  Set for a chunked session: the exact size the assembled file must have.
 * @property {number|null} chunk_size   Every chunk but the last is exactly this long.
 * @property {string|null} tags         JSON array of tags for the eventual file, or null.
 */

/**
 * @typedef {object} ChunkRow
 * @property {number} idx
 * @property {number} size
 * @property {string} sha256
 * @property {number} created_at
 */

/**
 * @typedef {object} OutboxRow
 * @property {number} seq
 * @property {string} type
 * @property {string} data
 * @property {number} created_at
 * @property {number} next_at
 * @property {number} attempts
 * @property {number|null} sent_at
 * @property {string|null} last_error
 * @property {number|null} dead_at  When its last attempt failed; it is not retried until requeued.
 */

/** @typedef {import('fastify').FastifyBaseLogger} Logger */

export {};
