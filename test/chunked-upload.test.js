import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import Fastify from 'fastify';
import sharp from 'sharp';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { MediaError } from '../src/domain/errors.js';
import { Cors } from '../src/http/cors.js';
import { MediaApi } from '../src/http/media-api.js';
import { TicketStore } from '../src/store/ticket-store.js';
import { API_KEY, silentLog, streamOf, testMediaService } from './helpers.js';

const VERSION = readServiceVersion(import.meta.url);
const auth = { authorization: `Bearer ${API_KEY}` };

/** @type {Awaited<ReturnType<typeof testMediaService>>} */ let t;
/** @type {import('fastify').FastifyInstance} */ let app;

before(async () => {
  t = await testMediaService({ MAX_CHUNK_BYTES: '65536', UPLOAD_TTL_MINUTES: '5', CORS_ORIGINS: 'https://app.test.local', KEY_QUOTA_BYTES: `other:${200_000}` });
  app = await new MediaApi({ config: t.config, service: t.service, db: t.db, files: t.files, tickets: t.tickets, logger: silentLog, version: VERSION }).build();
  await app.ready();
});
after(async () => { await app.close(); t.cleanup(); });

/** @param {Buffer} bytes @param {number} size */
const split = (bytes, size) => Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size));
/** The page a browser uploads from. */
const ORIGIN = 'https://app.test.local';
const sha = (/** @type {Buffer} */ b) => createHash('sha256').update(b).digest('hex');

test('a chunked ticket fixes the size up front, chunks arrive in any order with optional checksums, complete assembles and stores the file once', async () => {
  // Noise does not compress: 300 x 300 x 3 random bytes make a PNG far larger than one 64 KiB chunk.
  const png = await sharp(randomBytes(300 * 300 * 3), { raw: { width: 300, height: 300, channels: 3 } }).png().toBuffer();
  assert.ok(png.length > 65_536 * 1.5, `the test image must span several chunks (${png.length} bytes)`);
  let res = await app.inject({ method: 'POST', url: '/v1/uploads', headers: auth, payload: { totalBytes: png.length, chunkSize: 65_536, visibility: 'public', name: 'poster', tags: ['hero', 'campaign-1'] } });
  assert.equal(res.statusCode, 201, res.body);
  const ticket = res.json();
  assert.deepEqual([ticket.method, ticket.maxBytes, ticket.chunked], ['PUT', png.length, { totalBytes: png.length, chunkSize: 65_536, chunkCount: Math.ceil(png.length / 65_536) }]);
  const base = `/v1/uploads/${ticket.token}`;

  res = await app.inject({ url: base });
  assert.deepEqual([res.statusCode, res.json().upload.received, res.json().upload.complete], [200, [], false]);
  const chunks = split(png, 65_536);
  // Last chunk first: order does not matter, a checksum is verified when sent.
  res = await app.inject({ method: 'PUT', url: `${base}/chunks/${chunks.length - 1}`, payload: chunks.at(-1), headers: { 'x-chunk-sha256': sha(/** @type {Buffer} */ (chunks.at(-1))), origin: 'https://app.test.local' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().upload.received, [chunks.length - 1]);
  assert.equal(res.headers['access-control-allow-origin'], 'https://app.test.local', 'browser clients get CORS headers on chunk routes');
  res = await app.inject({ method: 'PUT', url: `${base}/chunks/0`, payload: chunks[0], headers: { 'x-chunk-sha256': 'f'.repeat(64) } });
  assert.deepEqual([res.statusCode, res.json().error.code], [400, 'CHUNK_CHECKSUM_MISMATCH']);
  res = await app.inject({ method: 'POST', url: `${base}/complete` });
  assert.deepEqual([res.statusCode, res.json().error.code, res.json().error.details.missing.includes(0)], [409, 'UPLOAD_INCOMPLETE', true]);
  for (let i = 0; i < chunks.length - 1; i++) {
    res = await app.inject({ method: 'PUT', url: `${base}/chunks/${i}`, payload: chunks[i] });
    assert.equal(res.statusCode, 200, res.body);
  }
  assert.equal((await app.inject({ url: base })).json().upload.complete, true);
  res = await app.inject({ method: 'POST', url: `${base}/complete?name=poster-final`, headers: { origin: 'https://app.test.local' } });
  assert.equal(res.statusCode, 201, res.body);
  const file = res.json().file;
  assert.deepEqual([file.name, file.visibility, file.tags, file.mime, file.width], ['poster-final.png', 'public', ['campaign-1', 'hero'], 'image/png', 300]);
  assert.equal(res.headers.location, `/v1/files/${file.id}`);
  // The session is consumed: status, chunks and a second complete all answer INVALID_TICKET; the chunk files are gone.
  assert.equal((await app.inject({ url: base })).json().error.code, 'INVALID_TICKET');
  assert.equal((await app.inject({ method: 'POST', url: `${base}/complete` })).statusCode, 401);
  assert.equal((await app.inject({ method: 'PUT', url: `${base}/chunks/0`, payload: chunks[0] })).statusCode, 401);
  const dir = `${t.dir}/uploads/${TicketStore.hash(ticket.token)}`;
  assert.throws(() => readFileSync(`${dir}/0`), 'chunk files are removed after completion');
  const stored = (await app.inject({ url: `/v1/files/${file.id}`, headers: auth })).json().file;
  assert.equal(stored.size > 0, true);
  assert.match((await app.inject({ url: '/metrics', headers: auth })).body, /media_chunked_uploads 0/);
});

test('chunk rules: every chunk but the last is exactly chunkSize, an index past the plan is refused, a plain ticket is not a session and a session is not a plain upload', async () => {
  const bytes = Buffer.alloc(100_000, 7);
  const ticket = t.service.createTicket({ apiKeyId: 'test', totalBytes: bytes.length, chunkSize: 65_536 });
  const base = `/v1/uploads/${ticket.token}`;
  let res = await app.inject({ method: 'PUT', url: `${base}/chunks/0`, payload: bytes.subarray(0, 1000) });
  assert.deepEqual([res.statusCode, res.json().error.code], [400, 'CHUNK_SIZE_MISMATCH']);
  res = await app.inject({ method: 'PUT', url: `${base}/chunks/0`, payload: bytes.subarray(0, 70_000) });
  assert.deepEqual([res.statusCode, res.json().error.code, res.json().error.details.expectedBytes], [400, 'CHUNK_SIZE_MISMATCH', 65_536], 'a chunk longer than the plan is cut off and refused');
  res = await app.inject({ method: 'PUT', url: `${base}/chunks/2`, payload: bytes.subarray(0, 10) });
  assert.deepEqual([res.statusCode, res.json().error.code], [400, 'INVALID_ARGUMENT']);
  res = await app.inject({ method: 'PUT', url: `${base}/chunks/1`, payload: bytes.subarray(65_536) });
  assert.equal(res.statusCode, 200, 'the last chunk is the remainder');
  res = await app.inject({ method: 'PUT', url: base, payload: bytes });
  assert.deepEqual([res.statusCode, res.json().error.code], [400, 'INVALID_ARGUMENT'], 'a session cannot be used as a single PUT');
  assert.equal((await app.inject({ url: base })).json().upload.received.length, 1, 'the refused PUT released the ticket, the session is still open');
  const plain = t.service.createTicket({ apiKeyId: 'test' });
  res = await app.inject({ url: `/v1/uploads/${plain.token}` });
  assert.deepEqual([res.statusCode, res.json().error.code], [400, 'NOT_CHUNKED']);
  assert.equal((await app.inject({ method: 'PUT', url: `${base}/chunks/abc`, payload: 'x' })).statusCode, 400, 'index is validated');
  assert.equal((await app.inject({ method: 'PUT', url: `${base}/chunks/0`, payload: 'x', headers: { 'x-chunk-sha256': 'short' } })).json().error.code, 'INVALID_ARGUMENT');
});

test('abort removes the chunks now; expired sessions are swept by maintenance; limits and quota are checked when the session is created', async () => {
  const bytes = Buffer.alloc(70_000, 1);
  const ticket = t.service.createTicket({ apiKeyId: 'test', totalBytes: bytes.length, chunkSize: 65_536 });
  const hash = TicketStore.hash(ticket.token);
  await t.service.putChunk(ticket.token, 0, streamOf(bytes.subarray(0, 65_536)));
  assert.equal(readFileSync(`${t.dir}/uploads/${hash}/0`).length, 65_536);
  const open = t.tickets.openChunked(t.clock.now);
  const res = await app.inject({ method: 'DELETE', url: `/v1/uploads/${ticket.token}` });
  assert.equal(res.statusCode, 204);
  assert.equal(t.tickets.openChunked(t.clock.now), open - 1, 'the metric counts one session less');
  assert.throws(() => readFileSync(`${t.dir}/uploads/${hash}/0`));
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/uploads/${ticket.token}` })).statusCode, 401, 'gone');

  const expiring = t.service.createTicket({ apiKeyId: 'test', totalBytes: bytes.length });
  await t.service.putChunk(expiring.token, 0, streamOf(bytes.subarray(0, 65_536)));
  const expiringHash = TicketStore.hash(expiring.token);
  t.clock.now += 5 * 60_000 + 1;
  await assert.rejects(t.service.putChunk(expiring.token, 1, streamOf(bytes.subarray(65_536))), (/** @type {any} */ e) => e.code === 'INVALID_TICKET');
  const r = await t.service.purge();
  assert.deepEqual([r.uploads >= 1, r.tickets >= 1], [true, true], 'every expired session of this suite is swept');
  assert.throws(() => readFileSync(`${t.dir}/uploads/${expiringHash}/0`), 'the expired session\'s chunks are gone');
  assert.deepEqual(t.tickets.chunks(expiringHash), [], 'and so are its rows');

  const codes = (/** @type {() => unknown} */ fn) => { try { fn(); return 'ok'; } catch (e) { return e instanceof MediaError ? e.code : 'other'; } };
  assert.equal(codes(() => t.service.createTicket({ apiKeyId: 'test', totalBytes: 3_000_000 })), 'INVALID_ARGUMENT', 'above the key limit');
  assert.equal(codes(() => t.service.createTicket({ apiKeyId: 'test', totalBytes: 1000, chunkSize: 70_000 })), 'INVALID_ARGUMENT', 'chunkSize above MAX_CHUNK_BYTES');
  assert.equal(codes(() => t.service.createTicket({ apiKeyId: 'test', chunkSize: 1000 })), 'INVALID_ARGUMENT', 'chunkSize needs totalBytes');
  assert.equal(codes(() => t.service.createTicket({ apiKeyId: 'test', totalBytes: 1_000_000, chunkSize: 1 })), 'INVALID_ARGUMENT', 'too many chunks');
  assert.equal(codes(() => t.service.createTicket({ apiKeyId: 'other', totalBytes: 150_000 })), 'ok', 'fits the 200 000 byte quota');
  assert.equal(codes(() => t.service.createTicket({ apiKeyId: 'other', totalBytes: 250_000 })), 'QUOTA_EXCEEDED', 'would not fit, refused before any byte arrives');
  assert.equal(codes(() => t.service.createTicket({ apiKeyId: 'test', totalBytes: 100, chunkSize: 1000 })), 'ok', 'chunkSize is clamped to totalBytes');
  assert.equal(t.service.createTicket({ apiKeyId: 'test', totalBytes: 100, chunkSize: 1000 }).chunked?.chunkCount, 1);
});

test('complete runs the full upload pipeline: an unrecognised type releases the ticket and keeps the chunks for another try', async () => {
  const bytes = Buffer.alloc(90_000, 0xab); // no known magic bytes
  const ticket = t.service.createTicket({ apiKeyId: 'test', totalBytes: bytes.length, chunkSize: 65_536 });
  for (const [i, c] of split(bytes, 65_536).entries()) await t.service.putChunk(ticket.token, i, streamOf(c));
  const res = await app.inject({ method: 'POST', url: `/v1/uploads/${ticket.token}/complete` });
  assert.deepEqual([res.statusCode, res.json().error.code], [415, 'UNSUPPORTED_TYPE']);
  const status = (await app.inject({ url: `/v1/uploads/${ticket.token}` })).json().upload;
  assert.deepEqual([status.complete, status.received.length], [true, 2], 'the session is still open with its chunks');
});

test('CORS: a preflight allows every method and header a browser may use on the ticket and delivery routes', async () => {
  const token = 'x'.repeat(43);
  for (const [method, url, headers] of /** @type {[string, string, string[]][]} */ ([
    ['PUT', `/v1/uploads/${token}`, ['content-type', 'x-file-name']],
    ['PUT', `/v1/uploads/${token}/chunks/0`, ['content-type', 'x-chunk-sha256']],
    ['POST', `/v1/uploads/${token}/complete`, ['x-file-name']],
    ['DELETE', `/v1/uploads/${token}`, []],
    ['GET', '/files/fil_x/original', ['range', 'if-none-match']],
    ['HEAD', '/files/fil_x/original', []],
  ])) {
    const res = await app.inject({ method: 'OPTIONS', url, headers: { origin: ORIGIN, 'access-control-request-method': method, 'access-control-request-headers': headers.join(',') } });
    assert.equal(res.statusCode, 204);
    assert.ok(String(res.headers['access-control-allow-methods']).split(', ').includes(method), `${method} ${url}`);
    const allowed = String(res.headers['access-control-allow-headers']).toLowerCase().split(', ');
    for (const h of headers) assert.ok(allowed.includes(h), `${h} on ${method} ${url}`);
    assert.ok(!allowed.includes('authorization'), 'keys do not belong into a page');
  }
});

test('CORS: a browser route cannot be added without saying which headers it takes, nor read one it does not say', async () => {
  const scoped = Fastify();
  const cors = new Cors([ORIGIN]);
  await assert.rejects(async () => { await scoped.register(async (s) => { cors.routes(s).patch('/v1/uploads/:token', async () => 'ok'); }); }, /must declare config\.browserHeaders/);
  const other = Fastify();
  await other.register(async (s) => { cors.routes(s).patch('/x', { config: { browserHeaders: ['X-A'] } }, async (request) => [Cors.header(request, 'X-A'), Cors.header(request, 'X-B')]); });
  assert.equal((await other.inject({ method: 'PATCH', url: '/x', headers: { 'x-a': '1' } })).statusCode, 500);
  assert.deepEqual([[...cors.allowMethods], [...cors.allowHeaders]], [['OPTIONS', 'PATCH'], ['X-A']]);
  // Handlers read headers through Cors.header only; the key check serves callers that are no browsers.
  for (const file of ['media-api.js', 'file-server.js']) assert.doesNotMatch(readFileSync(new URL(`../src/http/${file}`, import.meta.url), 'utf8'), /\brequest\.(raw\.)?headers\b/, file);
});
