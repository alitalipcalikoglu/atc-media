import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { after, before, test } from 'node:test';
import { MediaApi } from '../src/http/media-api.js';
import { API_KEY, OTHER_KEY, silentLog, testMediaService } from './helpers.js';

const CSV = 'id,name\n1,Ada\n';
const TYPES = ['text/plain', 'text/plain; charset=utf-8', 'application/json', 'text/csv', 'image/png'];
const auth = { authorization: `Bearer ${API_KEY}` };

/** @type {Awaited<ReturnType<typeof testMediaService>>} */ let t;
/** @type {import('fastify').FastifyInstance} */ let app;
/** @type {number} */ let port;

before(async () => {
  // One key may upload far more than the rest: no route may hold that much in memory for anyone.
  t = await testMediaService({ ALLOWED_TYPES: 'text/csv', KEY_MAX_UPLOAD_BYTES: 'test:1073741824' });
  app = await new MediaApi({ config: t.config, service: t.service, db: t.db, files: t.files, tickets: t.tickets, logger: silentLog, version: '0.0.0' }).build();
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = /** @type {import('node:net').AddressInfo} */ (app.server.address()).port;
});

after(async () => {
  await app.close();
  t.cleanup();
});

/**
 * Announce a 400 MB body, send only its first kilobytes and wait for the answer. A server that
 * collects the body first cannot answer: the rest never comes.
 * @param {string} method @param {string} path @param {string} type @param {Record<string, string>} [headers]
 * @returns {Promise<number|'no answer'>}
 */
function announce(method, path, type, headers = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const timer = setTimeout(() => { socket.destroy(); resolve('no answer'); }, 1_500);
    socket.on('error', reject);
    socket.on('data', (d) => { clearTimeout(timer); socket.destroy(); resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(d.toString())?.[1])); });
    const lines = Object.entries({ host: 'x', 'content-type': type, 'content-length': String(400 * 1_048_576), ...headers }).map(([k, v]) => `${k}: ${v}\r\n`).join('');
    socket.write(`${method} ${path} HTTP/1.1\r\n${lines}\r\n${'a'.repeat(4_096)}`);
  });
}

test('a large body without a credential is refused at once, on every route and for every type', async () => {
  const token = 'A'.repeat(43);
  /** @type {[string, string, number[]][]} */
  const routes = [
    ['PUT', '/v1/files?name=a.csv', [401]], ['POST', '/v1/uploads', [401]], ['PATCH', '/v1/files/fil_x', [401]],
    ['PUT', `/v1/uploads/${token}`, [401]], ['PUT', `/v1/uploads/${token}/chunks/0`, [401]], ['POST', `/v1/uploads/${token}/complete`, [401]], ['DELETE', `/v1/uploads/${token}`, [401]],
    ['POST', '/no/such/route', [404, 413, 415]],
  ];
  const answers = await Promise.all(routes.flatMap(([method, path, allowed]) => TYPES.map(async (type) => ({ what: `${method} ${path} ${type}`, allowed, status: await announce(method, path, type) }))));
  for (const a of answers) assert.ok(a.allowed.includes(/** @type {number} */ (a.status)), `${a.what}: ${a.status}`);
});

test('with a key, a route that takes JSON refuses a large or foreign body without reading it', async () => {
  assert.equal(await announce('POST', '/v1/uploads', 'application/json', auth), 413);
  assert.equal(await announce('POST', '/v1/uploads', 'text/plain', auth), 415);
  const big = await app.inject({ method: 'POST', url: '/v1/uploads', headers: { ...auth, 'content-type': 'application/json' }, payload: JSON.stringify({ name: 'x'.repeat(70_000) }) });
  assert.deepEqual([big.statusCode, big.json().error.code], [413, 'TOO_LARGE']);
});

test('uploads of any declared type arrive byte for byte: direct, by ticket and in chunks', async () => {
  for (const type of TYPES) {
    let res = await app.inject({ method: 'PUT', url: '/v1/files?name=a.csv', headers: { ...auth, 'content-type': type }, payload: CSV });
    assert.deepEqual([res.statusCode, res.json().file?.size], [201, CSV.length], `${type}: ${res.body}`);
    let { token } = t.service.createTicket({ apiKeyId: 'test', name: 'a.csv' });
    res = await app.inject({ method: 'PUT', url: `/v1/uploads/${token}`, headers: { 'content-type': type }, payload: CSV });
    assert.deepEqual([res.statusCode, res.json().file?.size], [201, CSV.length], `${type}: ${res.body}`);
    ({ token } = t.service.createTicket({ apiKeyId: 'test', name: 'a.csv', totalBytes: CSV.length, chunkSize: 8 }));
    for (const index of [0, 1]) {
      res = await app.inject({ method: 'PUT', url: `/v1/uploads/${token}/chunks/${index}`, headers: { 'content-type': type }, payload: CSV.slice(index * 8, index * 8 + 8) });
      assert.equal(res.statusCode, 200, `${type}: ${res.body}`);
    }
    res = await app.inject({ method: 'POST', url: `/v1/uploads/${token}/complete`, headers: { 'content-type': type }, payload: '{}' });
    assert.deepEqual([res.statusCode, res.json().file?.size], [201, CSV.length], `${type}: ${res.body}`);
  }
});

test('restore: a file that no longer fits its owner\'s quota stays in the trash, whoever restores it', async () => {
  const w = await testMediaService({ ALLOWED_TYPES: 'text/csv', KEY_QUOTA_BYTES: 'test:2000', MEDIA_API_KEYS: `test:${API_KEY},other:${OTHER_KEY}:admin` });
  const api = await new MediaApi({ config: w.config, service: w.service, db: w.db, files: w.files, logger: silentLog, version: '0.0.0' }).build();
  try {
    const put = async (/** @type {string} */ body) => (await api.inject({ method: 'PUT', url: '/v1/files?name=a.csv', headers: auth, payload: body })).json().file.id;
    const restore = (/** @type {string} */ id, headers = auth) => api.inject({ method: 'POST', url: `/v1/files/${id}/restore`, headers });
    const first = await put(`a,b\n${'1,2\n'.repeat(299)}`);
    await api.inject({ method: 'DELETE', url: `/v1/files/${first}`, headers: auth });
    const second = await put(`a,b\n${'3,4\n'.repeat(299)}`);
    for (const headers of [auth, { authorization: `Bearer ${OTHER_KEY}` }]) {
      const res = await restore(first, headers);
      assert.deepEqual([res.statusCode, res.json().error?.code], [507, 'QUOTA_EXCEEDED']);
    }
    assert.equal(w.files.usedBytes({ apiKeyId: 'test' }), 1200);
    assert.equal((await restore(second)).statusCode, 200, 'a file that is not in the trash takes no room');
    await api.inject({ method: 'DELETE', url: `/v1/files/${second}`, headers: auth });
    assert.equal((await restore(first)).statusCode, 200);
    assert.equal(w.files.usedBytes({ apiKeyId: 'test' }), 1200);
  } finally { await api.close(); w.cleanup(); }
});
