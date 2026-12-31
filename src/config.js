import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { ApiKeyAuth } from './http/api-key-auth.js';
import { ConfigError, EnvReader, parseApiKeys, parseAudit, parseTrustedProxies } from '@atc-web/atc-service-core/config';
import { WebhookOutClient } from '@atc-web/atc-service-core/events';

/** @typedef {import('./types.js').ApiKey} ApiKey */
/** @typedef {import('./types.js').VariantSpec} VariantSpec */

export { ConfigError };

/** Image variant preset, parsed from `name:WIDTHxHEIGHT:fit` or `name:WIDTH`. */
export class VariantPreset {
  static MAX_DIMENSION = 4096;

  /**
   * @param {string} raw
   * @returns {VariantSpec}
   */
  static parse(raw) {
    const m = /^([a-z][a-z0-9-]{0,31}):(\d{1,4})(?:x(\d{1,4}))?(?::(cover|inside|contain))?$/.exec(raw.trim());
    if (!m) throw new ConfigError(`VARIANTS entry "${raw}" must look like name:800, name:200x200 or name:200x200:cover`);
    const width = Number(m[2]);
    const height = m[3] ? Number(m[3]) : null;
    if (width < 1 || width > VariantPreset.MAX_DIMENSION || (height !== null && (height < 1 || height > VariantPreset.MAX_DIMENSION))) {
      throw new ConfigError(`VARIANTS entry "${raw}" dimensions must be 1..${VariantPreset.MAX_DIMENSION}`);
    }
    const fit = /** @type {VariantSpec['fit']} */ (m[4] ?? (height ? 'cover' : 'inside'));
    return { name: m[1], width, height, fit };
  }

  /**
   * @param {string} csv
   * @returns {VariantSpec[]}
   */
  static parseList(csv) {
    const specs = csv.split(',').map((s) => s.trim()).filter(Boolean).map(VariantPreset.parse);
    if (new Set(specs.map((s) => s.name)).size !== specs.length) throw new ConfigError('VARIANTS names must be unique');
    if (specs.some((s) => s.name === 'original')) throw new ConfigError('VARIANTS name "original" is reserved');
    return specs;
  }
}

/** Validated service configuration. Build with {@link Config.fromEnv}. */
export class Config {
  static MIN_SECRET_LENGTH = 32;
  static DEFAULT_TYPES = 'image/jpeg,image/png,image/webp,image/gif,image/avif,application/pdf';
  static DEFAULT_VARIANTS = 'thumb:200x200:cover,small:400,medium:800,large:1600';
  static KNOWN_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/svg+xml', 'application/pdf', 'text/csv', 'application/x-ndjson', 'application/vnd.sqlite3', 'application/gzip', 'application/vnd.atc-backup', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']);

  /** @param {import('./types.js').ConfigValues} v */
  constructor(v) {
    this.port = v.port;
    this.host = v.host;
    this.logLevel = v.logLevel;
    this.trustedProxies = v.trustedProxies;
    this.tls = v.tls;
    this.audit = v.audit;
    this.auditDrainMs = v.auditDrainMs;
    this.dbPath = v.dbPath;
    this.dbBackupDir = v.dbBackupDir;
    this.dataDir = v.dataDir;
    this.publicBaseUrl = v.publicBaseUrl;
    this.apiKeys = v.apiKeys;
    this.rateLimitMax = v.rateLimitMax;
    this.signingSecret = v.signingSecret;
    this.signingSecretPrevious = v.signingSecretPrevious;
    this.storageDriver = v.storageDriver;
    this.maxConcurrentVariants = v.maxConcurrentVariants;
    this.variantWaitTimeoutMs = v.variantWaitTimeoutMs;
    this.maxUploadBytes = v.maxUploadBytes;
    this.keyMaxUploadBytes = Object.freeze({ ...v.keyMaxUploadBytes });
    this.keyQuotaBytes = Object.freeze({ ...v.keyQuotaBytes });
    this.defaultQuotaBytes = v.defaultQuotaBytes;
    this.minFreeBytes = v.minFreeBytes;
    this.maxImagePixels = v.maxImagePixels;
    this.allowedTypes = v.allowedTypes;
    this.variants = v.variants;
    this.variantQuality = v.variantQuality;
    this.stripImageMetadata = v.stripImageMetadata;
    this.signedUrlTtlSec = v.signedUrlTtlSec;
    this.uploadTicketTtlSec = v.uploadTicketTtlSec;
    this.deleteGraceDays = v.deleteGraceDays;
    this.trashGraceMs = v.trashGraceMs;
    this.trashMaxEntries = v.trashMaxEntries;
    this.corsOrigins = v.corsOrigins;
    this.clamd = v.clamd;
    this.scanFailOpen = v.scanFailOpen;
    this.quarantineDays = v.quarantineDays;
    this.adminKeys = v.adminKeys;
    this.maxChunkBytes = v.maxChunkBytes;
    this.uploadTtlMinutes = v.uploadTtlMinutes;
    this.webhookOut = v.webhookOut;
    Object.freeze(this);
  }

  /** Room for the close calls (server, maintenance, database) after the longest operation and the audit drain. */
  static SHUTDOWN_MARGIN_MS = 5_000;
  /** Default clamd timeout, used in the shutdown budget when no scanner is configured so the budget does not shrink when one is added. */
  static DEFAULT_CLAMD_TIMEOUT_MS = 30_000;
  /** Default atc-webhook-out timeout, in the budget even without `WEBHOOK_OUT_URL` for the same reason. */
  static DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;

  /**
   * Force-exit budget of a graceful shutdown: the longest server-bounded step of an upload (the virus
   * scan, `CLAMD_TIMEOUT_MS`) plus the longest wait of a download (`VARIANT_WAIT_TIMEOUT_MS`) plus one
   * in-flight event delivery (`WEBHOOK_OUT_TIMEOUT_MS`) plus the audit drain budget plus a margin. Streams themselves have no server-side timeout by design (large
   * uploads on slow links); one still open when the budget is spent is cut by the force-exit, and the
   * upload is retried by the client. PM2's `kill_timeout` in `ecosystem.config.cjs` must exceed it.
   */
  get forceExitMs() {
    return (this.clamd?.timeoutMs ?? Config.DEFAULT_CLAMD_TIMEOUT_MS) + this.variantWaitTimeoutMs + (this.webhookOut?.timeoutMs ?? Config.DEFAULT_WEBHOOK_TIMEOUT_MS) + this.auditDrainMs + Config.SHUTDOWN_MARGIN_MS;
  }

  /**
   * @param {NodeJS.ProcessEnv} [env]
   * @returns {Config}
   */
  static fromEnv(env = process.env) {
    const r = new EnvReader(env);
    const certPath = r.optional('TLS_CERT_PATH');
    const keyPath = r.optional('TLS_KEY_PATH');
    if (Boolean(certPath) !== Boolean(keyPath)) throw new ConfigError('TLS_CERT_PATH and TLS_KEY_PATH must be set together');

    // https only; http needs ALLOW_INSECURE_URLS=true (a local install), see EnvReader#url.
    const publicBaseUrl = r.url('PUBLIC_BASE_URL', { required: true });
    if (!/^https?:\/\/[^\s/]+$/.test(publicBaseUrl)) throw new ConfigError('PUBLIC_BASE_URL must be an origin like https://media.example.com');

    const signingSecret = r.required('SIGNING_SECRET');
    if (signingSecret.length < Config.MIN_SECRET_LENGTH) throw new ConfigError(`SIGNING_SECRET must be at least ${Config.MIN_SECRET_LENGTH} characters`);
    const signingSecretPrevious = r.optional('SIGNING_SECRET_PREVIOUS') || undefined;
    if (signingSecretPrevious !== undefined && signingSecretPrevious.length < Config.MIN_SECRET_LENGTH) {
      throw new ConfigError(`SIGNING_SECRET_PREVIOUS must be at least ${Config.MIN_SECRET_LENGTH} characters`);
    }
    if (signingSecretPrevious !== undefined && signingSecretPrevious === signingSecret) {
      throw new ConfigError('SIGNING_SECRET_PREVIOUS must not be the same as SIGNING_SECRET');
    }

    // Stage 8: the only backend today. Fail fast on anything else rather than silently ignoring
    // an operator's typo — see Application#start for where this actually selects a Storage.
    const storageDriver = r.optional('STORAGE_DRIVER') || 'local';
    if (storageDriver !== 'local') throw new ConfigError(`STORAGE_DRIVER "${storageDriver}" is not supported; only "local" exists today`);

    const allowedTypes = r.list('ALLOWED_TYPES', Config.DEFAULT_TYPES).map((t) => t.toLowerCase());
    for (const t of allowedTypes) if (!Config.KNOWN_TYPES.has(t)) throw new ConfigError(`ALLOWED_TYPES contains unsupported type "${t}"`);

    const corsOrigins = r.list('CORS_ORIGINS', '');
    for (const o of corsOrigins) if (o !== '*' && !/^https?:\/\/[^\s/]+$/.test(o)) throw new ConfigError(`CORS_ORIGINS entry "${o}" must be an origin`);

    const parsedKeys = Config.#parseApiKeys(r.required('MEDIA_API_KEYS'));
    const keyIds = parsedKeys.map((k) => k.id);
    const listedAdmins = r.list('ADMIN_KEYS', '');
    for (const id of listedAdmins) if (!keyIds.includes(id)) throw new ConfigError(`ADMIN_KEYS names unknown key "${id}"`);
    const readAll = r.list('READ_ALL_KEYS', '');
    for (const id of readAll) if (!keyIds.includes(id)) throw new ConfigError(`READ_ALL_KEYS names unknown key "${id}"`);
    for (const k of parsedKeys) {
      // `read` on the entry is a promise that the key changes nothing; a list may not take it back.
      if (k.role === 'read' && listedAdmins.includes(k.id)) throw new ConfigError(`ADMIN_KEYS lists "${k.id}", whose role in MEDIA_API_KEYS is read; list it in READ_ALL_KEYS to let it read every key's files, or give it the admin role`);
      if (k.role !== 'read' && readAll.includes(k.id)) throw new ConfigError(`READ_ALL_KEYS lists "${k.id}", whose role in MEDIA_API_KEYS is ${k.role}; it is for keys with the read role`);
    }
    const apiKeys = parsedKeys.map((k) => ({ ...k, ...(listedAdmins.includes(k.id) ? { role: /** @type {const} */ ('admin') } : {}), allOwners: readAll.includes(k.id) }));
    const adminKeys = apiKeys.filter((k) => k.role === 'admin').map((k) => k.id);
    const keyQuotaBytes = Config.#parseKeyLimits(r.optional('KEY_QUOTA_BYTES'), keyIds, 'KEY_QUOTA_BYTES');
    const defaultQuotaBytes = r.integer('DEFAULT_QUOTA_BYTES', 0, { min: 0 });
    for (const k of apiKeys.filter(ApiKeyAuth.actsForEndUsers)) {
      // Such a key sees every file; end users behind it would too.
      if (k.role === 'admin') throw new ConfigError(`MEDIA_API_KEYS key "${k.id}" acts for end users (${ApiKeyAuth.END_USER_FLAG}) and must not have the admin role or be listed in ADMIN_KEYS`);
      if (k.allOwners) throw new ConfigError(`MEDIA_API_KEYS key "${k.id}" acts for end users (${ApiKeyAuth.END_USER_FLAG}) and must not be listed in READ_ALL_KEYS`);
      // End users are not trusted callers: without a limit one of them can fill the disk for all.
      if (!keyQuotaBytes[k.id] && !defaultQuotaBytes) throw new ConfigError(`MEDIA_API_KEYS key "${k.id}" acts for end users (${ApiKeyAuth.END_USER_FLAG}) and needs a storage quota per user: set KEY_QUOTA_BYTES=${k.id}:<bytes> or DEFAULT_QUOTA_BYTES`);
    }
    const clamdHost = r.optional('CLAMD_HOST');
    const clamd = clamdHost ? {
      host: clamdHost,
      port: r.integer('CLAMD_PORT', 3310, { min: 1, max: 65535 }),
      timeoutMs: r.integer('CLAMD_TIMEOUT_MS', 30_000, { min: 1_000, max: 600_000 }),
    } : null;

    return new Config({
      port: r.port('PORT', 3003),
      host: r.optional('HOST') || '0.0.0.0',
      logLevel: r.optional('LOG_LEVEL') || 'info',
      trustedProxies: parseTrustedProxies(r),
      tls: certPath ? { certPath, keyPath } : null,
      audit: parseAudit(r),
      auditDrainMs: r.duration('AUDIT_DRAIN_MS', 5_000, { min: 0, max: 60_000 }),
      dbPath: r.optional('DB_PATH') || './data/media.db',
      dbBackupDir: r.optional('DB_BACKUP_DIR') || undefined,
      dataDir: r.optional('DATA_DIR') || './data/files',
      publicBaseUrl,
      apiKeys,
      rateLimitMax: r.integer('RATE_LIMIT_MAX', 600, { min: 1 }),
      signingSecret,
      signingSecretPrevious,
      storageDriver,
      maxConcurrentVariants: r.integer('MAX_CONCURRENT_VARIANTS', 4, { min: 1, max: 64 }),
      variantWaitTimeoutMs: r.integer('VARIANT_WAIT_TIMEOUT_MS', 30_000, { min: 1_000, max: 300_000 }),
      maxUploadBytes: r.integer('MAX_UPLOAD_BYTES', 25 * 1024 * 1024, { min: 1024 }),
      keyMaxUploadBytes: Config.#parseKeyLimits(r.optional('KEY_MAX_UPLOAD_BYTES'), keyIds, 'KEY_MAX_UPLOAD_BYTES'),
      keyQuotaBytes,
      defaultQuotaBytes,
      minFreeBytes: r.integer('MIN_FREE_BYTES', 0, { min: 0 }),
      maxImagePixels: r.integer('MAX_IMAGE_PIXELS', 50_000_000, { min: 10_000 }),
      allowedTypes,
      variants: VariantPreset.parseList(r.optional('VARIANTS') || Config.DEFAULT_VARIANTS),
      variantQuality: r.integer('VARIANT_QUALITY', 82, { min: 1, max: 100 }),
      stripImageMetadata: r.boolean('STRIP_IMAGE_METADATA', true),
      signedUrlTtlSec: r.integer('SIGNED_URL_TTL_SEC', 900, { min: 10, max: 604_800 }),
      uploadTicketTtlSec: r.integer('UPLOAD_TICKET_TTL_SEC', 900, { min: 30, max: 86_400 }),
      deleteGraceDays: r.integer('DELETE_GRACE_DAYS', 7, { min: 0 }),
      // Post-production Phase 4: how long a detachForDelete()'d quarantine entry sits before
      // trash reconciliation will remove it, and how many entries one maintenance pass will even
      // look at — see LocalStorage#reconcileTrash. Default conservative (1 hour — a full
      // maintenance interval of buffer); tests use a much shorter value.
      trashGraceMs: r.integer('TRASH_GRACE_MS', 3_600_000, { min: 0 }),
      trashMaxEntries: r.integer('TRASH_MAX_ENTRIES', 1_000, { min: 1, max: 100_000 }),
      corsOrigins,
      clamd,
      scanFailOpen: r.boolean('SCAN_FAIL_OPEN', false),
      quarantineDays: r.integer('QUARANTINE_DAYS', 30, { min: 1, max: 3650 }),
      adminKeys,
      maxChunkBytes: r.integer('MAX_CHUNK_BYTES', 8 * 1024 * 1024, { min: 64 * 1024, max: 1024 * 1024 * 1024 }),
      uploadTtlMinutes: r.integer('UPLOAD_TTL_MINUTES', 60, { min: 1, max: 1440 }),
      webhookOut: WebhookOutClient.parseEnv(r, { timeoutMs: Config.DEFAULT_WEBHOOK_TIMEOUT_MS, maxTimeoutMs: 30_000, minKeyLength: Config.MIN_SECRET_LENGTH }),
    });
  }

  /**
   * `id:bytes,id:bytes`: an upload limit for one API key, above or below MAX_UPLOAD_BYTES (a backup
   * service needs far more than an avatar uploader). Every id must be a configured key.
   * @param {string} raw @param {string[]} keyIds @param {string} name @returns {Record<string, number>}
   */
  static #parseKeyLimits(raw, keyIds, name) {
    /** @type {Record<string, number>} */
    const out = {};
    for (const entry of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
      const [id, n, ...rest] = entry.split(':');
      const bytes = Number(n);
      if (rest.length || !id || !/^\d+$/.test(n ?? '') || bytes < 1024) throw new ConfigError(`${name} entry "${entry}" must be id:bytes (at least 1024)`);
      if (!keyIds.includes(id)) throw new ConfigError(`${name} names unknown key "${id}"`);
      out[id] = bytes;
    }
    return out;
  }

  /**
   * `id:secret[:role[:enduser]]`; the flag marks a key that acts for end users.
   * @param {string} raw
   * @returns {ApiKey[]}
   */
  static #parseApiKeys(raw) {
    return /** @type {ApiKey[]} */ (parseApiKeys(raw, 'MEDIA_API_KEYS', { roles: [...CoreApiKeyAuth.ROLES], minSecretLength: Config.MIN_SECRET_LENGTH, scopeValidate: (s) => s === ApiKeyAuth.END_USER_FLAG, scopeNoun: 'flag' }));
  }
}
