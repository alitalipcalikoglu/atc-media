import { Config, ConfigError } from './config.js';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { Lifecycle } from '@atc-web/atc-service-core/lifecycle';
import { Database } from './db.js';
import { ImageProcessor } from './domain/image-processor.js';
import { MediaService } from './domain/media-service.js';
import { MediaApi } from './http/media-api.js';
import { Maintenance } from './maintenance.js';
import { WebhookPublisher } from './net/webhook-publisher.js';
import { Outbox } from './outbox.js';
import { LocalStorage } from './storage/local-storage.js';
import { FileStore } from './store/file-store.js';
import { TicketStore } from './store/ticket-store.js';
import { UrlSigner } from './url-signer.js';
import { VirusScanner } from './storage/virus-scanner.js';

/** Composition root: wires everything and owns the process lifecycle. */
export class Application {
  /** How often due file events are delivered to atc-webhook-out. */
  static PUBLISH_MS = 2_000;
  /** Delivered outbox rows are kept this long for inspection. */
  static OUTBOX_RETENTION_MS = 7 * 86_400_000;

  /** @param {Config} config */
  constructor(config) {
    this.config = config;
    this.version = readServiceVersion(import.meta.url);
    this.audit = new AuditClient({ target: config.audit });
    this.db = new Database(config.dbPath, { backupDir: config.dbBackupDir });
    // File events are written in the same transaction as the file change; without WEBHOOK_OUT_URL nothing is recorded.
    this.outbox = config.webhookOut ? new Outbox(this.db) : null;
    this.publisher = config.webhookOut ? new WebhookPublisher(config.webhookOut) : null;
    this.files = new FileStore(this.db, { outbox: this.outbox });
    this.tickets = new TicketStore(this.db);
    // Stage 8: only "local" exists — config.js already fails fast on anything else, so this
    // switch is currently a single case, not a sign a second backend is coming.
    switch (config.storageDriver) {
      case 'local': this.storage = new LocalStorage(config.dataDir); break;
      default: throw new ConfigError(`STORAGE_DRIVER "${config.storageDriver}" is not supported`);
    }
    /** @type {import('fastify').FastifyInstance|null} */
    this.app = null;
    /** @type {Maintenance|null} */
    this.maintenance = null;
    /** @type {NodeJS.Timeout|null} */
    this.publishTimer = null;
    /** The in-flight outbox pass, awaited at shutdown so a half-delivered event is not cut off. */
    this.publishing = Promise.resolve();
    /** @type {(reason: string) => Promise<void>} */
    this.shutdown = async () => {};
  }

  static fromEnv() {
    try {
      return new Application(Config.fromEnv());
    } catch (err) {
      if (err instanceof Error && err.name === 'ConfigError') {
        console.error(`configuration error: ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
  }

  async start() {
    const { config } = this;
    await this.storage.prepare();
    const service = new MediaService({
      files: this.files, tickets: this.tickets, storage: this.storage,
      images: new ImageProcessor({ maxPixels: config.maxImagePixels, quality: config.variantQuality }),
      signer: new UrlSigner(config.signingSecret, config.signingSecretPrevious),
      log: /** @type {any} */ (console),
      scanner: config.clamd ? new VirusScanner(config.clamd) : null,
      options: {
        scanFailOpen: config.scanFailOpen, quarantineDays: config.quarantineDays,
        publicBaseUrl: config.publicBaseUrl, maxUploadBytes: config.maxUploadBytes, keyMaxUploadBytes: config.keyMaxUploadBytes, keyQuotaBytes: config.keyQuotaBytes, defaultQuotaBytes: config.defaultQuotaBytes, minFreeBytes: config.minFreeBytes, allowedTypes: config.allowedTypes, variants: config.variants,
        stripImageMetadata: config.stripImageMetadata, signedUrlTtlSec: config.signedUrlTtlSec, uploadTicketTtlSec: config.uploadTicketTtlSec,
        deleteGraceMs: config.deleteGraceDays * 86_400_000,
        maxConcurrentVariants: config.maxConcurrentVariants, variantWaitTimeoutMs: config.variantWaitTimeoutMs,
        trashGraceMs: config.trashGraceMs, trashMaxEntries: config.trashMaxEntries,
        maxChunkBytes: config.maxChunkBytes, uploadTtlMs: config.uploadTtlMinutes * 60_000,
      },
    });
    const app = await new MediaApi({ config, audit: this.audit, service, db: this.db, files: this.files, tickets: this.tickets, outbox: this.outbox, version: this.version }).build();
    this.app = app;
    service.log = app.log.child({ component: 'atc-media' });
    this.maintenance = new Maintenance({ service, log: app.log.child({ component: 'maintenance' }) });
    const { shutdown } = Lifecycle.install({
      // Order and budget: core README "Shutdown order"; forceExitMs is derived in Config, kill_timeout in ecosystem.config.cjs exceeds it.
      forceExitMs: config.forceExitMs,
      log: app.log,
      steps: [
        () => this.app?.close(),
        () => this.maintenance?.stop(),
        async () => { if (this.publishTimer) clearInterval(this.publishTimer); this.publishTimer = null; await this.publishing; },
        async () => { const left = await this.audit.drain({ timeoutMs: config.auditDrainMs }); if (left.pending) app.log.warn(left, 'audit backlog not delivered within AUDIT_DRAIN_MS; the remaining events are lost'); },
        () => this.audit.close(),
        () => this.db.close(),
      ],
    });
    this.shutdown = shutdown;
    this.audit.logger = app.log;
    this.audit.start();
    await app.listen({ port: config.port, host: config.host });
    app.log.info({ tls: config.tls !== null, dataDir: config.dataDir, variants: config.variants.map((v) => v.name) }, config.tls ? 'serving HTTPS' : 'serving plain HTTP, terminate TLS at a reverse proxy');
    this.maintenance.start();
    this.#startPublisher(app.log.child({ component: 'outbox' }));
    if (process.send) process.send('ready'); // PM2 wait_ready
  }

  /**
   * Deliver due file events every `PUBLISH_MS`; one pass at a time, the in-flight pass awaited at
   * shutdown. Delivered rows older than `OUTBOX_RETENTION_MS` are pruned on each pass.
   * @param {import('./types.js').Logger} log
   */
  #startPublisher(log) {
    const { outbox, publisher } = this;
    if (!outbox || !publisher) return;
    let busy = false;
    const publish = () => {
      if (busy) return;
      busy = true;
      this.publishing = outbox.publishDue(publisher, log)
        .then(() => { outbox.prune(Date.now() - Application.OUTBOX_RETENTION_MS); })
        .catch((err) => log.error({ err }, 'outbox delivery failed'))
        .finally(() => { busy = false; });
    };
    this.publishTimer = setInterval(publish, Application.PUBLISH_MS);
    this.publishTimer.unref();
  }
}
