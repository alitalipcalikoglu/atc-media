import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import sharp from 'sharp';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { MediaApi } from '../src/http/media-api.js';
import { API_KEY, OTHER_KEY, silentLog, streamOf, testImage, testMediaService } from './helpers.js';

const RUNTIME_VERSION = readServiceVersion(import.meta.url);
const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** @type {Awaited<ReturnType<typeof testMediaService>>} */
let t;
/** @type {import('fastify').FastifyInstance} */
let app;
const auth = { authorization: `Bearer ${API_KEY}` };

/** @param {string} method @param {string} url @param {{ payload?: any, headers?: Record<string, string> }} [o] */
const call = (method, url, { payload, headers = {} } = {}) => app.inject({ method: /** @type {any} */ (method), url, payload, headers: { ...auth, ...headers } });

before(async () => {
  t = await testMediaService({ CORS_ORIGINS: 'https://app.test.local', RATE_LIMIT_MAX: '500' });
  app = await new MediaApi({ config: t.config, service: t.service, db: t.db, files: t.files, logger: silentLog, version: RUNTIME_VERSION }).build();
  await app.ready();
});
after(async () => { await app.close(); t.cleanup(); });

test('probes are public; /v1 and /metrics need an API key', async () => {
  assert.equal((await app.inject('/health')).statusCode, 200);
  assert.equal((await app.inject('/ready')).statusCode, 200);
  const spec = await app.inject('/openapi.yaml');
  assert.equal(spec.body, readFileSync(new URL('../openapi.yaml', import.meta.url), 'utf8'));
  assert.match(String(spec.headers['content-type']), /^text\/yaml/);
  for (const url of ['/v1/files', '/metrics']) {
    const res = await app.inject({ url });
    assert.equal(res.statusCode, 401, url);
  }
  assert.equal((await app.inject({ url: '/nope', headers: auth })).statusCode, 404);
});

test('GET /v1/info reports service identity and current capabilities', async () => {
  const res = await app.inject('/v1/info');
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.service, 'atc-media');
  assert.equal(body.version, PACKAGE_VERSION);
  assert.equal(body.apiVersion, 'v1');
  assert.deepEqual(body.capabilities, ['content-dedup', 'signed-urls', 'ticketed-uploads', 'chunked-uploads', 'soft-delete', 'hard-delete', 'search', 'tags', 'variants', 'end-user-owners']);
  assert.equal(typeof body.schemaVersion, 'number');
  assert.equal(typeof body.serviceCore, 'string');
});

test('/ready never disturbs an upload that is still streaming into tmp', async () => {
  const { streamOf } = await import('./helpers.js');
  const receiving = t.service.storage.writeTemp(streamOf(Buffer.from('in-flight upload bytes')), { maxBytes: 1_000_000 });
  assert.equal((await app.inject('/ready')).statusCode, 200, 'first poll (may run storage.check())');
  assert.equal((await app.inject('/ready')).statusCode, 200);
  const received = await receiving;
  assert.equal(await t.service.storage.commit(received.key, { kind: 'object', sha256: received.sha256 }), true, 'the upload that was in flight during /ready still commits');
});

test('PUT /v1/files stores a raw body, GET/PATCH/DELETE/restore manage it', async () => {
  const jpg = await testImage({ width: 800, height: 600 });
  let res = await call('PUT', '/v1/files?visibility=public', { payload: jpg, headers: { 'content-type': 'image/jpeg', 'x-file-name': encodeURIComponent('tatil fotoğrafı.JPG') } });
  assert.equal(res.statusCode, 201, res.body);
  const { file } = res.json();
  assert.equal(file.mime, 'image/jpeg');
  assert.equal(file.name, 'tatil fotoğrafı.jpg');
  assert.deepEqual([file.width, file.height], [800, 600]);
  assert.equal(file.urls.original.url, `https://media.test.local/files/${file.id}/original`);
  assert.ok(file.urls.thumb);
  assert.equal(res.headers.location, `/v1/files/${file.id}`);

  res = await call('PUT', '/v1/files', { payload: Buffer.from('<html>hi</html>'), headers: { 'content-type': 'image/png' } });
  assert.equal(res.statusCode, 415, 'declared type ignored, sniffed type rules');
  assert.equal(res.json().error.code, 'UNSUPPORTED_TYPE');
  res = await call('PUT', '/v1/files', { payload: Buffer.alloc(0) });
  assert.equal(res.statusCode, 400);
  assert.equal((await call('PUT', '/v1/files?visibility=secret', { payload: jpg })).statusCode, 400);

  res = await call('GET', `/v1/files/${file.id}`);
  assert.equal(res.json().file.id, file.id);
  assert.equal((await app.inject({ url: `/v1/files/${file.id}`, headers: { authorization: `Bearer ${OTHER_KEY}` } })).statusCode, 404, 'owner scoped');
  res = await call('GET', '/v1/files?limit=1');
  assert.equal(res.json().items.length, 1);

  res = await call('PATCH', `/v1/files/${file.id}`, { payload: { visibility: 'private', name: 'renamed' } });
  assert.equal(res.json().file.visibility, 'private');
  assert.equal(res.json().file.name, 'renamed.jpg');
  assert.match(res.json().file.urls.original.url, /\?exp=\d+&sig=/);
  assert.equal((await call('PATCH', `/v1/files/${file.id}`, { payload: {} })).statusCode, 400);

  res = await call('POST', `/v1/files/${file.id}/urls?ttl=60`);
  const exp = Number(new URL(res.json().urls.original.url).searchParams.get('exp'));
  assert.ok(exp * 1000 - t.clock.now <= 60_000 && exp * 1000 - t.clock.now > 50_000);

  assert.equal((await call('DELETE', `/v1/files/${file.id}`)).statusCode, 204);
  assert.equal((await call('GET', `/v1/files/${file.id}`)).statusCode, 404);
  assert.equal((await app.inject(`/files/${file.id}/original`)).statusCode, 404, 'deleted files are not served');
  res = await call('POST', `/v1/files/${file.id}/restore`, { headers: { 'idempotency-key': 'restore-file-1' } });
  assert.equal(res.statusCode, 200);
  assert.ok(res.json().file.urls, 'the restore answer carries signed URLs');
  const again = await call('POST', `/v1/files/${file.id}/restore`, { headers: { 'idempotency-key': 'restore-file-1' } });
  assert.deepEqual([again.statusCode, again.headers['idempotent-replayed']], [200, undefined], 'a repeated restore is a fresh no-op answer, never a replay (signed URLs are not stored)');
  assert.equal(/** @type {any} */ (t.db.raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'service_idempotency'").get()).n, 0, 'media keeps no replay store at all');
  assert.match(file.id, /^fil_[0-9a-z]{6,12}[0-9a-f]{16}$/);
  assert.equal((await call('GET', `/v1/files/${file.id}`)).statusCode, 200);
  const t1 = await call('POST', '/v1/uploads', { payload: {}, headers: { 'idempotency-key': 'ticket-key-1' } });
  const t2 = await call('POST', '/v1/uploads', { payload: {}, headers: { 'idempotency-key': 'ticket-key-1' } });
  assert.notEqual(t1.json().token, t2.json().token, 'ticket tokens are never replayed');
});

test('delivery: public direct, private signed, ETag, Range, HEAD, variants, security headers', async () => {
  const png = await testImage({ width: 600, height: 400, format: 'png' });
  const pub = (await call('PUT', '/v1/files?visibility=public&name=pic', { payload: png })).json().file;
  let res = await app.inject(`/files/${pub.id}/original`);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'image/png');
  assert.equal(res.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.match(String(res.headers['content-disposition']), /^inline; filename="pic.png"/);
  assert.match(String(res.headers['content-security-policy']), /sandbox/);
  assert.equal(Number(res.headers['content-length']), pub.size);
  assert.equal(res.rawPayload.length, pub.size);
  const etag = String(res.headers.etag);
  assert.equal((await app.inject({ url: `/files/${pub.id}/original`, headers: { 'if-none-match': etag } })).statusCode, 304);

  res = await app.inject({ url: `/files/${pub.id}/original`, headers: { range: 'bytes=0-9' } });
  assert.equal(res.statusCode, 206);
  assert.equal(res.headers['content-range'], `bytes 0-9/${pub.size}`);
  assert.equal(res.rawPayload.length, 10);
  assert.ok(res.rawPayload.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
  res = await app.inject({ url: `/files/${pub.id}/original`, headers: { range: 'bytes=-5' } });
  assert.equal(res.headers['content-range'], `bytes ${pub.size - 5}-${pub.size - 1}/${pub.size}`);
  res = await app.inject({ url: `/files/${pub.id}/original`, headers: { range: `bytes=${pub.size}-` } });
  assert.equal(res.statusCode, 416);
  res = await app.inject({ method: 'HEAD', url: `/files/${pub.id}/original` });
  assert.equal(res.statusCode, 200);
  assert.equal(Number(res.headers['content-length']), pub.size);
  assert.equal(res.rawPayload.length, 0);
  const counted = Number(/media_downloaded_bytes_total (\d+)/.exec((await call('GET', '/metrics')).body)?.[1]);
  assert.equal(counted, pub.size + 10 + 5, 'the counter holds bytes actually sent: one full body, two ranges; nothing for 304, 416 and HEAD');

  res = await app.inject(`/files/${pub.id}/thumb`);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'image/webp');
  assert.match(String(res.headers['content-disposition']), /filename="pic-thumb.webp"/);
  const meta = await sharp(res.rawPayload).metadata();
  assert.deepEqual([meta.width, meta.height], [200, 200]);
  assert.equal((await app.inject(`/files/${pub.id}/nope`)).statusCode, 404);
  assert.equal((await app.inject(`/files/${pub.id}/Thumb`)).statusCode, 400);

  const priv = (await call('PUT', '/v1/files?visibility=private', { payload: png })).json().file;
  res = await app.inject(`/files/${priv.id}/original`);
  assert.equal(res.statusCode, 403);
  const signed = new URL(priv.urls.medium.url);
  res = await app.inject(`${signed.pathname}${signed.search}`);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'private, max-age=0, no-store');
  assert.equal((await app.inject(`/files/${priv.id}/thumb${signed.search}`)).statusCode, 403, 'signature bound to variant');

  const pdf = (await call('PUT', '/v1/files?visibility=public&name=report', { payload: Buffer.from('%PDF-1.4\n%%EOF') })).json().file;
  res = await app.inject(`/files/${pdf.id}/original`);
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.match(String(res.headers['content-disposition']), /^attachment; filename="report.pdf"/);
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal((await app.inject(`/files/${pdf.id}/thumb`)).statusCode, 400);
});

test('upload tickets let a browser PUT directly, once, within constraints, with CORS', async () => {
  let res = await call('POST', '/v1/uploads', { payload: { visibility: 'public', maxBytes: 100_000, allowedTypes: ['image/png'], name: 'avatar' } });
  assert.equal(res.statusCode, 201);
  const ticket = res.json();
  assert.equal(ticket.method, 'PUT');
  assert.match(ticket.uploadUrl, new RegExp(`/v1/uploads/${ticket.token}$`));
  const path = new URL(ticket.uploadUrl).pathname;

  const pre = await app.inject({ method: 'OPTIONS', url: path, headers: { origin: 'https://app.test.local', 'access-control-request-method': 'PUT' } });
  assert.equal(pre.statusCode, 204);
  assert.equal(pre.headers['access-control-allow-origin'], 'https://app.test.local');
  assert.match(String(pre.headers['access-control-allow-methods']), /PUT/);
  const denied = await app.inject({ method: 'OPTIONS', url: path, headers: { origin: 'https://evil.test' } });
  assert.equal(denied.headers['access-control-allow-origin'], undefined);

  res = await app.inject({ method: 'PUT', url: path, payload: await testImage({ format: 'jpeg' }), headers: { origin: 'https://app.test.local' } });
  assert.equal(res.statusCode, 415, 'ticket restricts types');
  res = await app.inject({ method: 'PUT', url: path, payload: await testImage({ format: 'png', width: 100, height: 100 }), headers: { origin: 'https://app.test.local' } });
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(res.headers['access-control-allow-origin'], 'https://app.test.local');
  assert.equal(res.json().file.name, 'avatar.png');
  assert.equal(res.json().file.visibility, 'public');
  res = await app.inject({ method: 'PUT', url: path, payload: await testImage({ format: 'png' }) });
  assert.equal(res.statusCode, 401, 'single use');
  assert.equal((await app.inject({ method: 'PUT', url: `/v1/uploads/${'x'.repeat(43)}`, payload: 'x' })).statusCode, 401);
  assert.equal((await call('POST', '/v1/uploads', { payload: { maxBytes: 10 ** 9 } })).statusCode, 400);

  const metrics = await call('GET', '/metrics');
  assert.match(metrics.body, /media_files \d+/);
  assert.match(metrics.body, /media_uploads_total [1-9]\d*/);
  assert.match(metrics.body, /media_downloads_total [1-9]\d*/);
});

test('trash: deleted=true lists soft-deleted files with deletedAt and no urls, scoped per key; ttl=0 is refused; a bad cursor is INVALID_CURSOR', async () => {
  const a = (await call('PUT', '/v1/files?name=keep', { payload: await testImage({ width: 20, height: 20, format: 'png' }) })).json().file;
  const b = (await call('PUT', '/v1/files?name=bin', { payload: await testImage({ width: 30, height: 30, format: 'png' }) })).json().file;
  assert.equal((await call('DELETE', `/v1/files/${b.id}`)).statusCode, 204);
  const live = (await call('GET', '/v1/files?limit=100')).json().items.map((/** @type {any} */ f) => f.id);
  assert.ok(live.includes(a.id) && !live.includes(b.id));
  const trash = (await call('GET', '/v1/files?deleted=true&limit=100')).json();
  const gone = trash.items.find((/** @type {any} */ f) => f.id === b.id);
  assert.ok(gone, 'the deleted file is in the trash');
  assert.deepEqual([typeof gone.deletedAt, gone.urls, trash.items.some((/** @type {any} */ f) => f.id === a.id)], ['string', null, false]);
  assert.deepEqual((await app.inject({ url: '/v1/files?deleted=true', headers: { authorization: `Bearer ${OTHER_KEY}` } })).json().items.filter((/** @type {any} */ f) => f.id === b.id), [], 'another key does not see it');
  assert.equal((await call('POST', `/v1/files/${b.id}/restore`)).statusCode, 200);
  assert.equal((await call('GET', '/v1/files?deleted=true&limit=100')).json().items.some((/** @type {any} */ f) => f.id === b.id), false);
  assert.equal((await call('POST', `/v1/files/${a.id}/urls?ttl=0`)).statusCode, 400);
  assert.equal((await call('POST', `/v1/files/${a.id}/urls?ttl=1`)).statusCode, 200);
  // Regression: the file cursor is the core opaque cursor; garbage, wrong-shape (a quarantine id) and the old `<ms>:<id>` form are 400.
  const enc = (/** @type {string} */ v) => Buffer.from(v).toString('base64url');
  for (const bad of ['nope!', enc('nope'), enc(JSON.stringify({ at: 1, id: 'qua_mgx1k2ab0123456789abcdef' })), enc('{"at":"1","id":"fil_mgx1k2ab0123456789abcdef"}'), enc(`${Date.now()}:${a.id}`)]) {
    const res = await call('GET', `/v1/files?cursor=${encodeURIComponent(bad)}`);
    assert.deepEqual([res.statusCode, res.json().error.code], [400, 'INVALID_CURSOR'], bad);
  }
  const p1 = (await call('GET', '/v1/files?limit=1')).json();
  const p2 = (await call('GET', `/v1/files?limit=1&cursor=${encodeURIComponent(p1.nextCursor)}`)).json();
  assert.equal(p2.items.length, 1);
  assert.notEqual(p2.items[0].id, p1.items[0].id, 'the next page starts after the cursor');
});

test('contract: the role check runs before validation (403 beats 400); read keys cannot write, write keys cannot read; HEAD serves headers only', async () => {
  const READ_KEY = 'r'.repeat(40);
  const WRITE_KEY = 'w'.repeat(40);
  const roles = await testMediaService({ MEDIA_API_KEYS: `test:${API_KEY},reader:${READ_KEY}:read,writer:${WRITE_KEY}:write` });
  const api = await new MediaApi({ ...roles, version: RUNTIME_VERSION, logger: silentLog }).build();
  await api.ready();
  try {
    const png = await testImage({ format: 'png', width: 20, height: 20 });
    const up = await api.inject({ method: 'PUT', url: '/v1/files?name=p.png&visibility=public', headers: { authorization: `Bearer ${WRITE_KEY}`, 'content-type': 'image/png' }, payload: png });
    assert.equal(up.statusCode, 201, up.body);
    const id = up.json().file.id;
    const broken = await api.inject({ method: 'PATCH', url: `/v1/files/${id}`, headers: { authorization: `Bearer ${READ_KEY}` }, payload: { nonsense: true } });
    assert.deepEqual([broken.statusCode, broken.json().error.code], [403, 'FORBIDDEN'], 'a read key with a broken body is a permission error first');
    assert.equal((await api.inject({ method: 'PATCH', url: `/v1/files/${id}`, headers: { authorization: `Bearer ${WRITE_KEY}` }, payload: { nonsense: true } })).statusCode, 400, 'the write key passes the role check and fails validation');
    assert.equal((await api.inject({ url: '/v1/files', headers: { authorization: `Bearer ${WRITE_KEY}` } })).statusCode, 403, 'a write key is write-only');
    assert.equal((await api.inject({ url: '/v1/files', headers: { authorization: `Bearer ${READ_KEY}` } })).statusCode, 200);
    assert.equal((await api.inject({ url: '/v1/quarantine', headers: { authorization: `Bearer ${API_KEY}` } })).json().error.code, 'FORBIDDEN', 'readwrite is not admin');
    const head = await api.inject({ method: 'HEAD', url: `/files/${id}/original` });
    assert.equal(head.statusCode, 200);
    assert.deepEqual([head.headers['content-type'], head.body], ['image/png', ''], 'headers without a body');
  } finally {
    await api.close();
    await roles.cleanup();
  }
});

test('a READ_ALL_KEYS key reads every key\'s files and changes none', async () => {
  const [owner, reader, plain] = ['o', 'r', 'p'].map((c) => c.repeat(40));
  const w = await testMediaService({ MEDIA_API_KEYS: `owner:${owner},reader:${reader}:read,plain:${plain}:read`, READ_ALL_KEYS: 'reader' });
  const inst = await new MediaApi({ config: w.config, service: w.service, db: w.db, files: w.files, tickets: w.tickets, logger: silentLog, version: '0.0.0' }).build();
  try {
    const as = (/** @type {string} */ key, /** @type {any} */ method, /** @type {string} */ url, /** @type {any} */ payload = undefined) => inst.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload ? { payload } : {}) });
    const f = await w.service.upload(streamOf('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF'), { apiKeyId: 'owner', visibility: 'private' });
    assert.deepEqual((await as(reader, 'GET', '/v1/files')).json().items.map((/** @type {any} */ x) => x.id), [f.id]);
    assert.equal((await as(reader, 'GET', `/v1/files/${f.id}`)).statusCode, 200);
    assert.deepEqual([(await as(plain, 'GET', '/v1/files')).json().items, (await as(plain, 'GET', `/v1/files/${f.id}`)).statusCode], [[], 404], 'a read key that is not listed sees its own files only');
    const refused = [as(reader, 'PATCH', `/v1/files/${f.id}`, { visibility: 'public' }), as(reader, 'DELETE', `/v1/files/${f.id}`), as(reader, 'DELETE', `/v1/files/${f.id}?permanent=true`), as(reader, 'POST', `/v1/files/${f.id}/restore`), as(reader, 'GET', '/v1/quarantine')];
    assert.deepEqual((await Promise.all(refused)).map((r) => r.statusCode), [403, 403, 403, 403, 403]);
  } finally { await inst.close(); w.cleanup(); }
});
