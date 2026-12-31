import { readFileSync } from 'node:fs';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { AuditClient, AuditMetrics } from '@atc-web/atc-service-core/audit';
import { createErrorHandler, registerInfo, registerOpenApi, registerProbes, registerRequestContext, requestOptions } from '@atc-web/atc-service-core/fastify';
import { Cursor, Page } from '@atc-web/atc-service-core/pagination';
import { MediaError } from '../domain/errors.js';
import { Owner } from '../domain/owner.js';
import { Tags } from '../domain/tags.js';
import { TicketStore } from '../store/ticket-store.js';
import { ApiKeyAuth } from './api-key-auth.js';
import { Cors } from './cors.js';
import { FileServer } from './file-server.js';
import { Schemas } from './schemas.js';

/** @typedef {import('../config.js').Config} Config */
/** @typedef {import('../domain/media-service.js').MediaService} MediaService */
/** @typedef {import('../types.js').FileRecord} FileRecord */
/** @typedef {import('../types.js').OwnerRef} OwnerRef */
/** @typedef {import('fastify').FastifyInstance} FastifyInstance */
/** @typedef {import('fastify').FastifyRequest} FastifyRequest */

/** Keyset positions (`{ at: created_at, id }`) behind the opaque cursors of the file and quarantine lists. */
class ListCursors {
  /**
   * @param {Record<string, unknown>} p
   * @returns {p is { at: number, id: string }}
   */
  static isFile(p) {
    return Number.isSafeInteger(p.at) && typeof p.id === 'string' && /^fil_[0-9a-z]{6,12}[0-9a-f]{16}$/.test(p.id);
  }

  /**
   * @param {Record<string, unknown>} p
   * @returns {p is { at: number, id: string }}
   */
  static isQuarantine(p) {
    return Number.isSafeInteger(p.at) && typeof p.id === 'string' && /^qua_[0-9a-z]{6,12}[0-9a-f]{16}$/.test(p.id);
  }

  /**
   * @param {string|undefined} raw
   * @param {(p: Record<string, unknown>) => p is { at: number, id: string }} check
   * @returns {{ createdAt: number, id: string }|undefined}
   */
  static before(raw, check) {
    if (!raw) return undefined;
    const p = Cursor.decode(raw, check);
    return { createdAt: p.at, id: p.id };
  }
}

/**
 * Route constraint that branches on `?permanent=true`, so the soft delete and the immediate hard
 * delete of `DELETE /v1/files/:id` are two routes with their own role, audit action and handler
 * instead of one handler with an `if`. Derived from the raw URL before parsing: find-my-way asks
 * for it while routing, when the query string is not parsed yet.
 */
const PERMANENT_RE = /[?&]permanent=true(?:&|$)/;
export const permanentConstraint = {
  name: 'permanent',
  storage() {
    /** @type {Record<string, unknown>} */ const handlers = {};
    return { get: (/** @type {string} */ v) => handlers[v] || null, set: (/** @type {string} */ v, /** @type {unknown} */ store) => { handlers[v] = store; } };
  },
  /** @param {import('node:http').IncomingMessage} req */
  deriveConstraint: (req) => (PERMANENT_RE.test(req.url ?? '') ? 'true' : undefined),
  /** @param {unknown} value */
  validate(value) { if (value !== 'true') throw new Error('the permanent constraint only takes "true"'); },
  mustMatchWhenDerived: true,
};

/**
 * HTTP surface.
 *  - `/v1/*` (API key, plus `X-User-Id` for a key that acts for end users): upload, metadata, tickets, signing.
 *  - `/v1/uploads/:token` (ticket, browser): direct upload, chunked sessions.
 *  - `/files/:id/:variant` (public or signed): delivery.
 */
export class MediaApi {
  static READY_CACHE_MS = 30_000;
  /** Largest JSON body. Everything bigger is an upload, and uploads are streamed ({@link MediaApi.streamed}), never read into memory. */
  static JSON_LIMIT = 65_536;

  /**
   * @param {object} deps
   * @param {Config} deps.config
   * @param {MediaService} deps.service
   * @param {import('../db.js').Database} deps.db
   * @param {import('../store/file-store.js').FileStore} deps.files
   * @param {import('../store/ticket-store.js').TicketStore|null} [deps.tickets]  For the open-sessions metric.
   * @param {import('@atc-web/atc-service-core/outbox').Outbox|null} [deps.outbox]  Its dead events are listed and requeued here; also the outbox metric and the `file-events` capability.
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {import('@atc-web/atc-service-core/audit').AuditClient} [deps.audit]
   * @param {string} deps.version
   */
  constructor({ config, audit, service, db, files, tickets = null, outbox = null, logger, version }) {
    this.config = config;
    this.audit = audit;
    this.service = service;
    this.db = db;
    this.files = files;
    this.tickets = tickets;
    this.outbox = outbox;
    this.logger = logger;
    this.version = version;
    this.auth = new ApiKeyAuth(config.apiKeys);
    this.cors = new Cors(config.corsOrigins);
    this.fileServer = new FileServer(service.storage);
    this.counters = { uploads: 0, downloads: 0, bytesOut: 0 };
  }

  /** @returns {Promise<FastifyInstance>} */
  async build() {
    const { config } = this;
    const app = Fastify({
      ...(config.tls ? { https: { cert: readFileSync(config.tls.certPath), key: readFileSync(config.tls.keyPath), minVersion: 'TLSv1.2' } } : {}),
      ...requestOptions({ trustedProxies: config.trustedProxies, logger: this.logger, logLevel: config.logLevel }),
      bodyLimit: MediaApi.JSON_LIMIT,
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
      routerOptions: { constraints: { permanent: /** @type {any} */ (permanentConstraint) } },
    });
    // JSON is the only body read into memory; the default text parser would do that to any text/plain body.
    app.removeContentTypeParser('text/plain');
    registerRequestContext(app, { trustedProxies: config.trustedProxies });
    app.decorateRequest('apiKeyId', '');
    app.decorateRequest('apiKeyRole', /** @type {any} */ (''));
    app.decorateRequest('allOwners', false);
    app.decorateRequest('endUserId', null);
    app.setErrorHandler(createErrorHandler(MediaError, {
      extra: (err, _request, reply) => {
        if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') { reply.code(413).send({ error: { code: 'TOO_LARGE', message: `the request body exceeds ${MediaApi.JSON_LIMIT} bytes` } }); return true; }
        if (err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') { reply.code(415).send({ error: { code: 'UNSUPPORTED_TYPE', message: 'this route takes application/json' } }); return true; }
        return false;
      },
    }));
    app.addHook('onSend', AuditClient.hook(this.audit));
    app.setNotFoundHandler((_request, reply) => {
      reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } });
    });
    if (this.cors.enabled) app.addHook('onRequest', this.cors.hook);
    registerProbes(app, async () => {
      this.db.ping();
      await this.service.storage.check();
      if (this.service.scanner) await this.service.scanner.ping();
    }, { cacheMs: MediaApi.READY_CACHE_MS });
    registerOpenApi(app, new URL('../../openapi.yaml', import.meta.url));
    registerInfo(app, {
      service: 'atc-media',
      version: this.version,
      capabilities: ['content-dedup', 'signed-urls', 'ticketed-uploads', 'chunked-uploads', 'soft-delete', 'hard-delete', 'search', 'tags', 'variants', 'end-user-owners', ...(config.clamd ? ['virus-scan'] : []), ...(this.outbox?.enabled ? ['file-events'] : [])],
      schemaVersion: this.db.schemaVersion,
    });
    await app.register(async (delivery) => this.#registerDelivery(this.cors.routes(delivery)));
    await app.register(async (uploads) => this.#registerTicketUpload(this.cors.routes(MediaApi.streamed(uploads))));
    await app.register((api) => this.#registerV1(api), { prefix: '/v1' });
    await app.register((ops) => this.#registerMetrics(ops));
    return app;
  }


  /**
   * Make every route of this scope take a body of any declared type as an unread stream. The default
   * JSON parser must go as well: it would collect a whole `application/json` upload first, on the
   * ticket routes before the ticket has even been looked at.
   * @param {FastifyInstance} scope An encapsulated instance of its own.
   */
  static streamed(scope) {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
    return scope;
  }

  /**
   * @param {FileRecord} f
   * @param {number} [ttlSec]
   */
  #view(f, ttlSec) {
    return {
      id: f.id,
      name: f.name,
      mime: f.mime,
      size: f.size,
      width: f.width,
      height: f.height,
      sha256: f.sha256,
      visibility: f.visibility,
      owner: f.api_key_id,
      endUser: f.end_user_id,
      tags: JSON.parse(f.tags_json ?? '[]'),
      createdAt: new Date(f.created_at).toISOString(),
      deletedAt: f.deleted_at === null ? null : new Date(f.deleted_at).toISOString(),
      urls: f.deleted_at === null ? this.service.urls(f, ttlSec) : null,
    };
  }

  /** The announced size of a raw body, when the client sent one. @param {FastifyRequest} request */
  static #contentLength(request) {
    const n = Number(Cors.header(request, 'Content-Length'));
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  }

  /**
   * Raw upload body plus optional `X-File-Name`.
   * @param {FastifyRequest} request
   */
  static #fileName(request) {
    const header = Cors.header(request, 'X-File-Name');
    if (!header) return null;
    try {
      return decodeURIComponent(header);
    } catch {
      return header;
    }
  }

  /** Public + signed delivery. @param {FastifyInstance} app */
  #registerDelivery(app) {
    const handler = async (/** @type {FastifyRequest} */ request, /** @type {import('fastify').FastifyReply} */ reply) => {
      const { id, variant } = /** @type {{ id: string, variant: string }} */ (request.params);
      const query = /** @type {{ exp?: string, sig?: string, download?: string }} */ (request.query);
      const file = this.service.get(id);
      if (!this.service.authorize(file, variant, query)) throw new MediaError('FORBIDDEN', 'missing or invalid signature');
      // Best-effort: stop waiting for a variant slot if the client already went away — never
      // cancels a generation other callers still depend on (see MediaService#resolve).
      const abort = new AbortController();
      request.raw.on('close', () => abort.abort());
      const target = await this.service.resolve(file, variant, { signal: abort.signal });
      if (query.download === '1') reply.header('x-media-force-download', '1');
      this.counters.downloads += 1;
      this.counters.bytesOut += await this.fileServer.send(request, reply, file, target, variant);
      return reply;
    };
    /** @type {import('fastify').RouteShorthandOptions} */
    const opts = { schema: { params: Schemas.idVariantParams, querystring: Schemas.downloadQuery }, config: { browserHeaders: FileServer.REQUEST_HEADERS }, logLevel: 'warn' };
    app.get('/files/:id/:variant', opts, handler);
  }

  /** @param {ReturnType<MediaService['uploadStatus']>} s */
  static #sessionView(s) {
    return { ...s, expiresAt: new Date(s.expiresAt).toISOString() };
  }

  /**
   * Ticketed browser uploads: no API key, the ticket is the credential. One `PUT` for a plain ticket;
   * for a chunked session: chunk `PUT`s, status, completion and abort. The file goes to the owner the
   * ticket was issued for.
   * @param {FastifyInstance} app
   */
  #registerTicketUpload(app) {
    // Through the gateway a ticket arrives with the gateway's key and a user: then it must be that user's own.
    app.addHook('onRequest', this.auth.optional);
    app.addHook('onRequest', async (request) => {
      if (request.apiKeyId) this.service.assertTicketOwner(token(request), this.#scope(request));
    });
    const token = (/** @type {FastifyRequest} */ request) => /** @type {{ token: string }} */ (request.params).token;
    app.put('/v1/uploads/:token', { config: { browserHeaders: ['Content-Type', 'X-File-Name'] }, schema: { params: Schemas.tokenParams, querystring: Schemas.ticketUploadQuery } }, async (request, reply) => {
      const q = /** @type {{ name?: string }} */ (request.query);
      const f = await this.service.uploadWithTicket(token(request), /** @type {NodeJS.ReadableStream} */ (request.raw), { name: q.name ?? MediaApi.#fileName(request), expectedBytes: MediaApi.#contentLength(request) });
      this.counters.uploads += 1;
      reply.header('location', `/v1/files/${f.id}`);
      return reply.code(201).send({ file: this.#view(f) });
    });
    app.get('/v1/uploads/:token', { config: { browserHeaders: [] }, schema: { params: Schemas.tokenParams } }, async (request) => ({ upload: MediaApi.#sessionView(this.service.uploadStatus(token(request))) }));
    app.put('/v1/uploads/:token/chunks/:index', { config: { browserHeaders: ['Content-Type', 'X-Chunk-Sha256'] }, schema: { params: Schemas.chunkParams } }, async (request) => {
      const sha256 = Cors.header(request, 'X-Chunk-Sha256');
      if (sha256 !== undefined && !/^[0-9a-fA-F]{64}$/.test(sha256)) throw new MediaError('INVALID_ARGUMENT', 'X-Chunk-Sha256 must be 64 hex characters');
      const status = await this.service.putChunk(token(request), Number(/** @type {{ index: string }} */ (request.params).index), /** @type {NodeJS.ReadableStream} */ (request.raw), { sha256 });
      return { upload: MediaApi.#sessionView(status) };
    });
    app.post('/v1/uploads/:token/complete', { config: { browserHeaders: ['Content-Type', 'X-File-Name'] }, schema: { params: Schemas.tokenParams, querystring: Schemas.ticketUploadQuery } }, async (request, reply) => {
      const q = /** @type {{ name?: string }} */ (request.query);
      const f = await this.service.completeUpload(token(request), { name: q.name ?? MediaApi.#fileName(request) });
      this.counters.uploads += 1;
      reply.header('location', `/v1/files/${f.id}`);
      return reply.code(201).send({ file: this.#view(f) });
    });
    app.delete('/v1/uploads/:token', { config: { browserHeaders: [] }, schema: { params: Schemas.tokenParams } }, async (request, reply) => {
      await this.service.abortUpload(token(request));
      return reply.code(204).send();
    });
  }

  /** Who a request acts for: its key and, for a key that acts for end users, the user. @param {FastifyRequest} request @returns {OwnerRef} */
  static #owner(request) {
    return { apiKeyId: request.apiKeyId, endUserId: request.endUserId };
  }

  /**
   * The owner filter for a request: `admin` keys (by role, or listed in ADMIN_KEYS) see and manage every
   * owner's files, `read` keys listed in READ_ALL_KEYS see them (the route's role guard keeps them from
   * changing any), everybody else only their own.
   * @param {FastifyRequest} request @returns {OwnerRef|undefined}
   */
  #scope(request) {
    return request.allOwners ? undefined : MediaApi.#owner(request);
  }

  /**
   * Audit config of a write route: `AuditClient.route`, with the end user the key acted for added to `meta`
   * (the actor is the key).
   * @param {string} action
   * @param {import('@atc-web/atc-service-core/audit').AuditRouteConfig['target']} target
   * @param {(request: any, body: any) => Record<string, unknown>|undefined} [meta]
   */
  static #audit(action, target, meta) {
    return AuditClient.route(action, target, (request, body) => {
      const own = meta?.(request, body);
      const { endUserId } = /** @type {FastifyRequest} */ (request);
      return endUserId === null ? own : { ...own, endUser: endUserId };
    });
  }

  /**
   * The new owner of a file, checked so that somebody can see it afterwards.
   * @param {FileRecord} f @param {{ owner?: string, endUser: string|null }} body
   */
  #newOwner(f, body) {
    const id = body.owner ?? f.api_key_id;
    const key = this.config.apiKeys.find((k) => k.id === id);
    if (!key) throw new MediaError('INVALID_ARGUMENT', `owner "${id}" is not a key in MEDIA_API_KEYS`);
    if (body.endUser !== null && !ApiKeyAuth.actsForEndUsers(key)) throw new MediaError('INVALID_ARGUMENT', `key "${id}" does not act for end users; endUser must be null`);
    return { apiKeyId: id, endUserId: body.endUser };
  }

  /** @param {Record<string, any>} q */
  static #quarantineView(q) {
    return { id: q.id, owner: q.api_key_id, endUser: q.end_user_id, name: q.name, mime: q.mime, size: q.size, sha256: q.sha256, signature: q.signature, createdAt: new Date(q.created_at).toISOString() };
  }

  /** @param {import('@atc-web/atc-service-core/outbox').OutboxRow} e */
  static #deadEventView(e) {
    return { seq: e.seq, type: e.type, data: JSON.parse(e.data), attempts: e.attempts, lastError: e.last_error, createdAt: new Date(e.created_at).toISOString(), deadAt: new Date(/** @type {number} */ (e.dead_at)).toISOString() };
  }

  /** @param {FastifyInstance} api */
  async #registerV1(api) {
    api.addHook('onRequest', this.auth.hook);
    await api.register(rateLimit, {
      max: this.config.rateLimitMax,
      timeWindow: '1 minute',
      // One end user's requests must not use up what the others behind the same key may send.
      keyGenerator: (request) => Owner.key(MediaApi.#owner(request)),
      errorResponseBuilder: (_request, context) => Object.assign(new Error(`rate limit exceeded, retry in ${context.after}`), { statusCode: 429, code: 'RATE_LIMITED' }),
    });
    const s = this.service;

    // preValidation: a key without the role gets 403 before the body is validated.
    const read = { preValidation: ApiKeyAuth.require('read') };
    const write = { preValidation: ApiKeyAuth.require('write') };
    const admin = { preValidation: ApiKeyAuth.require('admin') };
    await api.register(async (uploads) => MediaApi.streamed(uploads).put('/files', { ...write, config: { audit: MediaApi.#audit('atc-media.file.upload', (_r, b) => ({ type: 'file', id: b.file.id }), (_r, b) => ({ name: b?.file?.name, visibility: b?.file?.visibility, tags: b?.file?.tags })) },  schema: { querystring: Schemas.uploadQuery } }, async (request, reply) => {
      const q = /** @type {{ visibility?: 'public'|'private', name?: string, tags?: string }} */ (request.query);
      const f = await s.upload(/** @type {NodeJS.ReadableStream} */ (request.raw), { ...MediaApi.#owner(request), visibility: q.visibility, name: q.name ?? MediaApi.#fileName(request), tags: Tags.fromCsv(q.tags), expectedBytes: MediaApi.#contentLength(request) });
      this.counters.uploads += 1;
      reply.header('location', `/v1/files/${f.id}`);
      return reply.code(201).send({ file: this.#view(f) });
    }));

    api.get('/usage', read, async (request) => s.usage(MediaApi.#owner(request)));

    api.get('/files', { ...read, schema: { querystring: Schemas.listQuery } }, async (request) => {
      const q = /** @type {{ limit?: string, cursor?: string, owner?: string, endUser?: string, unassigned?: string, deleted?: string, q?: string, mime?: string, sha256?: string, tag?: string }} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 20;
      const unassigned = q.unassigned === 'true';
      if (unassigned && q.endUser !== undefined) throw new MediaError('INVALID_ARGUMENT', 'endUser and unassigned=true exclude each other');
      // `deleted=true` browses the trash: soft-deleted files still inside DELETE_GRACE_DAYS, restorable by id.
      const rows = s.list(this.#scope(request), { apiKeyId: q.owner, endUserId: unassigned ? null : q.endUser, limit: limit + 1, before: ListCursors.before(q.cursor, ListCursors.isFile), deleted: q.deleted === 'true', q: q.q, mime: q.mime, sha256: q.sha256, tag: q.tag });
      const { items, nextCursor } = Page.of(rows, limit, (last) => ({ at: last.created_at, id: last.id }));
      return { items: items.map((f) => this.#view(f)), nextCursor };
    });

    api.get('/files/:id', { ...read, schema: { params: Schemas.idParams } }, async (request) => ({
      file: this.#view(s.get(/** @type {{ id: string }} */ (request.params).id, this.#scope(request))),
    }));

    api.patch('/files/:id', { ...write, config: { audit: MediaApi.#audit('atc-media.file.update', (r) => ({ type: 'file', id: /** @type {any} */ (r.params).id }), (r) => ({ patch: r.body })) },  schema: { params: Schemas.idParams, body: Schemas.patchBody } }, async (request) => ({
      file: this.#view(s.update(/** @type {{ id: string }} */ (request.params).id, this.#scope(request), /** @type {any} */ (request.body))),
    }));

    api.delete('/files/:id', { ...write, config: { audit: MediaApi.#audit('atc-media.file.delete', (r) => ({ type: 'file', id: /** @type {any} */ (r.params).id })) },  schema: { params: Schemas.idParams, querystring: Schemas.deleteQuery } }, async (request, reply) => {
      s.delete(/** @type {{ id: string }} */ (request.params).id, this.#scope(request));
      return reply.code(204).send();
    });

    // `?permanent=true`: the same path, routed by the constraint above to an admin-only hard delete with its own audit action.
    api.delete('/files/:id', { constraints: { permanent: 'true' }, ...admin, config: { audit: MediaApi.#audit('atc-media.file.purge', (r) => ({ type: 'file', id: /** @type {any} */ (r.params).id })) },  schema: { params: Schemas.idParams, querystring: Schemas.deleteQuery } }, async (request, reply) => {
      await s.purgeNow(/** @type {{ id: string }} */ (request.params).id, this.#scope(request));
      return reply.code(204).send();
    });

    // How a file gets another owner; the only way to give one uploaded before its key acted for end users to its user.
    api.put('/files/:id/owner', { ...admin, config: { audit: MediaApi.#audit('atc-media.file.assign', (r) => ({ type: 'file', id: /** @type {any} */ (r.params).id }), (_r, b) => ({ owner: b?.file?.owner, endUser: b?.file?.endUser, previous: b?.previous })) }, schema: { params: Schemas.idParams, body: Schemas.ownerBody } }, async (request) => {
      const { id } = /** @type {{ id: string }} */ (request.params);
      const f = this.files.byId(id);
      if (!f) throw new MediaError('NOT_FOUND', 'file not found');
      const { file, previous } = s.assign(id, this.#newOwner(f, /** @type {any} */ (request.body)));
      return { file: this.#view(file), previous: { owner: previous.apiKeyId, endUser: previous.endUserId ?? null } };
    });

    // Not idempotent on purpose: the answer carries signed URLs, which must never sit in the replay store.
    api.post('/files/:id/restore', { ...write, config: { audit: MediaApi.#audit('atc-media.file.restore', (r) => ({ type: 'file', id: /** @type {any} */ (r.params).id })) },  schema: { params: Schemas.idParams } }, async (request) => ({
      file: this.#view(s.restore(/** @type {{ id: string }} */ (request.params).id, this.#scope(request))),
    }));

    api.post('/files/:id/urls', { ...read, schema: { params: Schemas.idParams, querystring: Schemas.signQuery } }, async (request) => {
      const f = s.get(/** @type {{ id: string }} */ (request.params).id, this.#scope(request));
      const q = /** @type {{ ttl?: string }} */ (request.query);
      const ttl = q.ttl ? Math.min(Number(q.ttl), 604_800) : undefined;
      return { urls: s.urls(f, ttl) };
    });

    api.post('/uploads', { ...write, config: { audit: MediaApi.#audit('atc-media.upload.ticket', (_r, b) => ({ type: 'ticket', id: TicketStore.hash(b.token) }), (_r, b) => (b?.chunked ? { chunked: b.chunked } : undefined)) },  schema: { body: Schemas.ticketBody } }, async (request, reply) => {
      const body = /** @type {any} */ (request.body ?? {});
      const t = s.createTicket({ ...body, ...MediaApi.#owner(request) });
      return reply.code(201).send({ ...t, expiresAt: new Date(t.expiresAt).toISOString(), method: 'PUT' });
    });

    api.get('/quarantine', { ...admin, schema: { querystring: Schemas.quarantineQuery } }, async (request) => {
      const q = /** @type {{ limit?: string, cursor?: string }} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 50;
      const rows = s.listQuarantine({ limit: limit + 1, before: ListCursors.before(q.cursor, ListCursors.isQuarantine) });
      const { items, nextCursor } = Page.of(rows, limit, (last) => ({ at: Number(last.created_at), id: String(last.id) }));
      return { items: items.map((x) => MediaApi.#quarantineView(x)), nextCursor };
    });

    api.delete('/quarantine/:id', { ...admin, config: { audit: MediaApi.#audit('atc-media.quarantine.delete', (r) => ({ type: 'quarantine', id: /** @type {any} */ (r.params).id })) }, schema: { params: Schemas.quarantineParams } }, async (request, reply) => {
      await s.deleteQuarantined(/** @type {{ id: string }} */ (request.params).id);
      return reply.code(204).send();
    });

    // ---- file events that used up their attempts (admin keys: they name every key's files)
    const { outbox } = this;
    if (!outbox) return;
    api.get('/outbox/dead', { ...admin, schema: { querystring: Schemas.deadQuery } }, async (request) => {
      const q = /** @type {{ limit?: string, cursor?: string }} */ (request.query);
      const r = outbox.listDead({ limit: q.limit ? Number(q.limit) : 50, cursor: q.cursor });
      return { items: r.items.map(MediaApi.#deadEventView), nextCursor: r.nextCursor };
    });
    api.post('/outbox/dead/requeue', { ...admin, config: { audit: MediaApi.#audit('atc-media.outbox.requeue', () => null, (r, b) => ({ seqs: /** @type {any} */ (r.body)?.seqs, all: /** @type {any} */ (r.body)?.all === true, requeued: b?.requeued })) }, schema: { body: Schemas.requeue } }, async (request) => ({ requeued: outbox.requeueDead(/** @type {any} */ (request.body)) }));
  }

  /** @param {FastifyInstance} ops */
  #registerMetrics(ops) {
    ops.addHook('onRequest', this.auth.hook);
    // Totals over every owner; a key that acts for end users is as public as its application.
    ops.addHook('onRequest', async (request) => {
      if (request.endUserId !== null) throw new MediaError('FORBIDDEN', 'a key that acts for end users may not read the metrics');
    });
    ops.get('/metrics', { logLevel: 'warn' }, async (_request, reply) => {
      const st = this.files.stats();
      reply.type('text/plain; version=0.0.4; charset=utf-8');
      return [
        '# HELP media_files Live files.', '# TYPE media_files gauge', `media_files ${st.files}`,
        '# HELP media_blobs Stored unique objects.', '# TYPE media_blobs gauge', `media_blobs ${st.blobs}`,
        '# HELP media_stored_bytes Bytes of stored originals.', '# TYPE media_stored_bytes gauge', `media_stored_bytes ${st.bytes}`,
        '# HELP media_storage_free_bytes Free bytes on the data volume (only with MIN_FREE_BYTES set).', '# TYPE media_storage_free_bytes gauge', ...(this.config.minFreeBytes ? [`media_storage_free_bytes ${await this.service.storage.freeBytes() ?? 0}`] : []),
        '# HELP media_quarantined Infected uploads kept in quarantine.', '# TYPE media_quarantined gauge', `media_quarantined ${this.files.quarantineCount()}`,
        ...(this.tickets ? ['# HELP media_chunked_uploads Chunked upload sessions still open.', '# TYPE media_chunked_uploads gauge', `media_chunked_uploads ${this.tickets.openChunked(Date.now())}`] : []),
        ...(this.outbox?.enabled ? ['# HELP media_outbox File events waiting for atc-webhook-out (pending) or given up (dead).', '# TYPE media_outbox gauge', ...Object.entries(this.outbox.stats()).map(([state, n]) => `media_outbox{state="${state}"} ${n}`)] : []),
        '# HELP media_uploads_total Successful uploads since start.', '# TYPE media_uploads_total counter', `media_uploads_total ${this.counters.uploads}`,
        '# HELP media_downloads_total Delivery requests since start.', '# TYPE media_downloads_total counter', `media_downloads_total ${this.counters.downloads}`,
        '# HELP media_downloaded_bytes_total Bytes requested since start.', '# TYPE media_downloaded_bytes_total counter', `media_downloaded_bytes_total ${this.counters.bytesOut}`,
        ...AuditMetrics.lines(this.audit),
        '# HELP media_process_uptime_seconds Process uptime.', '# TYPE media_process_uptime_seconds gauge', `media_process_uptime_seconds ${process.uptime().toFixed(0)}`,
        '',
      ].join('\n');
    });
  }
}
