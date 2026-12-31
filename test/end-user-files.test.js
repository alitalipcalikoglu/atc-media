import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { channel } from 'node:diagnostics_channel';
import { after, before, beforeEach, test } from 'node:test';
import { ConfigError } from '../src/config.js';
import { MediaApi } from '../src/http/media-api.js';
import { API_KEY, OTHER_KEY, silentLog, testConfig, testMediaService } from './helpers.js';

const ADMIN_KEY = 'a'.repeat(40);
const KEYS = `gw:${API_KEY}:readwrite:enduser,backend:${OTHER_KEY},ops:${ADMIN_KEY}:admin`;
const QUOTA = 3000;
const CSV = 'id,name\n1,Ada\n';

/** @typedef {{ status: number, headers: Headers, json: any, text: string }} Answer */
/** @typedef {{ secret: string, user?: string }} Caller */

const ANA = { secret: API_KEY, user: 'usr_ana' };
const BEN = { secret: API_KEY, user: 'usr_ben' };
const BACKEND = { secret: OTHER_KEY };
const ADMIN = { secret: ADMIN_KEY };

/** @type {Awaited<ReturnType<typeof testMediaService>>} */ let t;
/** @type {MediaApi} */ let api;
/** @type {import('fastify').FastifyInstance} */ let app;
/** @type {string} */ let base;
/** Every route the service registers, as `METHOD url` (plus the constraint). @type {Set<string>} */
const registered = new Set();
/** @type {any[]} */ const audited = [];

before(async () => {
  t = await testMediaService({ MEDIA_API_KEYS: KEYS, KEY_QUOTA_BYTES: `gw:${QUOTA}`, ALLOWED_TYPES: 'text/csv,application/x-ndjson,image/png', RATE_LIMIT_MAX: '400' }, { events: true });
  // Fastify announces every new instance here, before any route is registered.
  const watch = (/** @type {any} */ { fastify }) => fastify.addHook('onRoute', (/** @type {any} */ r) => {
    for (const method of [r.method].flat()) if (method !== 'HEAD') registered.add(`${method} ${r.url}${r.constraints?.permanent ? '?permanent=true' : ''}`);
  });
  channel('fastify.initialization').subscribe(watch);
  const audit = /** @type {any} */ ({ enabled: true, record: (/** @type {any} */ e) => audited.push(e), stats: {}, pendingCount: () => 0 });
  api = new MediaApi({ config: t.config, service: t.service, db: t.db, files: t.files, tickets: t.tickets, outbox: t.outbox, audit, logger: silentLog, version: '0.0.0' });
  app = await api.build();
  channel('fastify.initialization').unsubscribe(watch);
  base = await app.listen({ port: 0, host: '127.0.0.1' });
});

after(async () => { await app.close(); t.cleanup(); });
beforeEach(() => { audited.length = 0; });

/**
 * @param {string} method @param {string} path @param {Caller|null} [who] @param {string|object} [body] @param {Record<string, string>} [headers]
 * @returns {Promise<Answer>}
 */
async function call(method, path, who = null, body, headers = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(who ? { authorization: `Bearer ${who.secret}` } : {}), ...(who?.user === undefined ? {} : { 'x-user-id': who.user }), ...(typeof body === 'object' ? { 'content-type': 'application/json' } : {}), ...headers },
    body: typeof body === 'object' ? JSON.stringify(body) : body,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, headers: res.headers, json, text };
}

let serial = 0;
/** A small file with bytes of its own. @param {Caller} who @param {string} [query] */
async function upload(who, query = '') {
  const res = await call('PUT', `/v1/files?name=f${++serial}.csv${query}`, who, `${CSV}${serial},x\n`);
  assert.equal(res.status, 201, res.text);
  return res.json.file;
}
/** @param {Caller} who */
async function chunkedTicket(who) {
  const res = await call('POST', '/v1/uploads', who, { name: 's.csv', totalBytes: CSV.length, chunkSize: 8 });
  assert.equal(res.status, 201, res.text);
  return res.json.token;
}
/** @param {Answer} res */
const outcome = (res) => [res.status, res.json?.error?.code, res.json?.error?.message];
const MISSING_FILE = `fil_${'0'.repeat(8)}${'0'.repeat(16)}`;
const MISSING_TOKEN = 'A'.repeat(43);

/** Another user's file answers like a missing one, and is still the way it was. @param {string} method @param {(id: string) => string} path @param {object} [body] @param {boolean} [trashed] */
const likeMissingFile = (method, path, body, trashed = false) => async () => {
  const f = await upload(ANA);
  if (trashed) assert.equal((await call('DELETE', `/v1/files/${f.id}`, ANA)).status, 204);
  const row = t.files.byId(f.id);
  const missing = outcome(await call(method, path(MISSING_FILE), BEN, body));
  assert.deepEqual(missing.slice(0, 2), [404, 'NOT_FOUND']);
  assert.deepEqual(outcome(await call(method, path(f.id), BEN, body)), missing);
  assert.deepEqual(outcome(await call(method, path(f.id), BACKEND, body)), missing, 'another key');
  assert.deepEqual(t.files.byId(f.id), row, 'untouched');
  assert.ok((await call(method, path(f.id), ANA, body)).status < 300, 'the owner may');
};
/** Another user's ticket, sent with the shared key, answers like an unknown one. @param {string} method @param {(token: string) => string} path @param {string} [body] @param {boolean} [filled] */
const likeMissingTicket = (method, path, body, filled = false) => async () => {
  const token = await chunkedTicket(ANA);
  if (filled) for (const [i, part] of [CSV.slice(0, 8), CSV.slice(8)].entries()) assert.equal((await call('PUT', `/v1/uploads/${token}/chunks/${i}`, ANA, part)).status, 200);
  const missing = outcome(await call(method, path(MISSING_TOKEN), BEN, body));
  assert.deepEqual(missing.slice(0, 2), [401, 'INVALID_TICKET']);
  for (const other of [BEN, BACKEND]) assert.deepEqual(outcome(await call(method, path(token), other, body)), missing);
  assert.ok((await call(method, path(token), ANA, body)).status < 300, 'the owner may');
};
/** @param {string} method @param {string} path @param {object} [body] */
const adminOnly = (method, path, body) => async () => {
  for (const who of [ANA, BACKEND]) assert.deepEqual(outcome(await call(method, path, who, body)).slice(0, 2), [403, 'FORBIDDEN']);
};

/**
 * What a second user on the same key gets from every /v1 route. A route that is registered but not
 * listed here fails the test below: decide whose data it shows, then add it.
 * @type {Record<string, () => Promise<void>>}
 */
const COVERED = {
  'PUT /v1/files': async () => {
    const mine = await upload(ANA);
    assert.deepEqual([mine.owner, mine.endUser], ['gw', 'usr_ana']);
    assert.deepEqual((await upload(BACKEND)).endUser, null);
  },
  'GET /v1/files': async () => {
    const mine = await upload(ANA, '&tags=shared');
    const trashed = await upload(ANA, '&tags=shared');
    await call('DELETE', `/v1/files/${trashed.id}`, ANA);
    const own = await upload(BEN, '&tags=shared');
    for (const query of ['', '?tag=shared', `?q=${mine.name}`, `?sha256=${mine.sha256}`, '?mime=text/csv', '?deleted=true', '?owner=gw', '?endUser=usr_ana', '?owner=gw&endUser=usr_ana', '?unassigned=true', '?owner=backend']) {
      const items = (await call('GET', `/v1/files${query}`, BEN)).json.items;
      assert.ok(items.every((/** @type {any} */ f) => f.owner === 'gw' && f.endUser === 'usr_ben'), query);
      assert.ok(!(await call('GET', `/v1/files${query}`, BACKEND)).json.items.some((/** @type {any} */ f) => f.owner !== 'backend'), query);
    }
    assert.deepEqual((await call('GET', '/v1/files?tag=shared', BEN)).json.items.map((/** @type {any} */ f) => f.id), [own.id]);
    assert.deepEqual((await call('GET', '/v1/files?tag=shared&deleted=true', ANA)).json.items.map((/** @type {any} */ f) => f.id), [trashed.id]);
    // A page position taken from one user's list stays inside the other's.
    const cursor = (await call('GET', '/v1/files?limit=1', ANA)).json.nextCursor;
    if (cursor) assert.ok((await call('GET', `/v1/files?cursor=${encodeURIComponent(cursor)}`, BEN)).json.items.every((/** @type {any} */ f) => f.endUser === 'usr_ben'));
  },
  'GET /v1/usage': async () => {
    const who = { secret: API_KEY, user: 'usr_fresh' };
    await upload(ANA);
    assert.deepEqual((await call('GET', '/v1/usage', who)).json, { keyId: 'gw', endUser: 'usr_fresh', usedBytes: 0, retainedBytes: 0, quotaBytes: QUOTA, maxUploadBytes: 2000000 });
    const f = await upload(who);
    assert.equal((await call('GET', '/v1/usage', who)).json.usedBytes, f.size);
  },
  'GET /v1/files/:id': likeMissingFile('GET', (id) => `/v1/files/${id}`),
  'PATCH /v1/files/:id': likeMissingFile('PATCH', (id) => `/v1/files/${id}`, { visibility: 'public', name: 'x.csv', tags: ['x'] }),
  'DELETE /v1/files/:id': likeMissingFile('DELETE', (id) => `/v1/files/${id}`),
  'DELETE /v1/files/:id?permanent=true': adminOnly('DELETE', `/v1/files/${MISSING_FILE}?permanent=true`),
  'POST /v1/files/:id/restore': likeMissingFile('POST', (id) => `/v1/files/${id}/restore`, undefined, true),
  'POST /v1/files/:id/urls': likeMissingFile('POST', (id) => `/v1/files/${id}/urls?ttl=60`),
  'PUT /v1/files/:id/owner': adminOnly('PUT', `/v1/files/${MISSING_FILE}/owner`, { endUser: 'usr_ben' }),
  'POST /v1/uploads': async () => {
    const { token } = (await call('POST', '/v1/uploads', ANA, { name: 'browser.csv' })).json;
    assert.deepEqual(outcome(await call('PUT', `/v1/uploads/${token}`, BEN, CSV)).slice(0, 2), [401, 'INVALID_TICKET']);
    // Straight from the browser: the token alone is the credential, the file is its owner's.
    const { file } = (await call('PUT', `/v1/uploads/${token}`, null, CSV)).json;
    assert.deepEqual([file.owner, file.endUser], ['gw', 'usr_ana']);
    assert.equal((await call('GET', `/v1/files/${file.id}`, BEN)).status, 404);
  },
  'PUT /v1/uploads/:token': async () => {
    const { token } = (await call('POST', '/v1/uploads', ANA, {})).json;
    const missing = outcome(await call('PUT', `/v1/uploads/${MISSING_TOKEN}?name=a.csv`, BEN, CSV));
    for (const other of [BEN, BACKEND]) assert.deepEqual(outcome(await call('PUT', `/v1/uploads/${token}?name=a.csv`, other, CSV)), missing);
    assert.equal((await call('PUT', `/v1/uploads/${token}?name=a.csv`, ANA, CSV)).status, 201, 'and the refused attempts did not use the ticket up');
  },
  'GET /v1/uploads/:token': likeMissingTicket('GET', (x) => `/v1/uploads/${x}`),
  'DELETE /v1/uploads/:token': likeMissingTicket('DELETE', (x) => `/v1/uploads/${x}`),
  'PUT /v1/uploads/:token/chunks/:index': likeMissingTicket('PUT', (x) => `/v1/uploads/${x}/chunks/0`, CSV.slice(0, 8)),
  'POST /v1/uploads/:token/complete': likeMissingTicket('POST', (x) => `/v1/uploads/${x}/complete`, undefined, true),
  'GET /v1/quarantine': adminOnly('GET', '/v1/quarantine'),
  'DELETE /v1/quarantine/:id': adminOnly('DELETE', `/v1/quarantine/qua_${'0'.repeat(24)}`),
  'GET /v1/outbox/dead': adminOnly('GET', '/v1/outbox/dead'),
  'POST /v1/outbox/dead/requeue': adminOnly('POST', '/v1/outbox/dead/requeue', { all: true }),
};
/** Answers the same to everybody and names no file. */
const NO_OWNER = new Set(['GET /v1/info']);

test('every registered /v1 route has an ownership check here', () => {
  const v1 = [...registered].filter((r) => r.split(' ')[1].startsWith('/v1/'));
  assert.ok(v1.length > 15, 'the routes were seen');
  assert.deepEqual(v1.filter((r) => !COVERED[r] && !NO_OWNER.has(r)), []);
  assert.deepEqual(Object.keys(COVERED).filter((r) => !registered.has(r)), [], 'no entry for a route that is gone');
});

for (const [route, check] of Object.entries(COVERED)) test(`two users on one key: ${route}`, check);

test('X-User-Id: required once and well-formed with a flagged key, refused with every other key, on every route that takes a key', async () => {
  const { port } = /** @type {import('node:net').AddressInfo} */ (app.server.address());
  /** Header lines exactly as given. @param {string} method @param {string} path @param {string[]} lines @returns {Promise<string>} */
  const raw = (method, path, lines) => new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => s.write(`${method} ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: 0\r\n${lines.map((l) => `${l}\r\n`).join('')}\r\n`));
    let text = '';
    s.on('data', (c) => { text += c; });
    s.on('error', reject);
    s.on('close', () => resolve(`${text.split(' ')[1]} ${/"code":"(\w+)"/.exec(text)?.[1]}`));
  });
  const gw = `Authorization: Bearer ${API_KEY}`;
  /** @type {[string[], string][]} */
  const cases = [
    [[gw], '400 END_USER_REQUIRED'],
    [[gw, 'X-User-Id:'], '400 END_USER_INVALID'],
    [[gw, 'X-User-Id: a', 'X-User-Id: b'], '400 END_USER_INVALID'],
    [[gw, 'X-User-Id: a', 'x-user-id: a'], '400 END_USER_INVALID'],
    [[gw, 'X-User-Id: a, b'], '400 END_USER_INVALID'],
    [[gw, 'X-User-Id: a b'], '400 END_USER_INVALID'],
    [[gw, 'X-User-Id: a%0a'], '400 END_USER_INVALID'],
    [[gw, `X-User-Id: ${'a'.repeat(129)}`], '400 END_USER_INVALID'],
    [[`Authorization: Bearer ${OTHER_KEY}`, 'X-User-Id: usr_ana'], '403 END_USER_NOT_ALLOWED'],
    [[`Authorization: Bearer ${ADMIN_KEY}`, 'X-User-Id: usr_ana'], '403 END_USER_NOT_ALLOWED'],
    [[`Authorization: Bearer ${OTHER_KEY}`, 'X-User-Id:'], '403 END_USER_NOT_ALLOWED'],
  ];
  for (const route of [...Object.keys(COVERED), 'GET /metrics']) {
    const [method, url] = route.split(' ');
    const path = url.replace(':id', url.includes('quarantine') ? `qua_${'0'.repeat(24)}` : MISSING_FILE).replace(':token', MISSING_TOKEN).replace(':index', '0');
    for (const [lines, expected] of route === 'GET /v1/files' ? cases : cases.filter((_c, i) => [0, 2, 8].includes(i))) assert.equal(await raw(method, path, lines), expected, `${route} ${lines.slice(1).join(' | ')}`);
  }
  assert.equal(await raw('GET', '/v1/files', [gw, `X-User-Id: auth0|a.b-c_d:e@f${'x'.repeat(100)}`]), '200 undefined');
});

test('storing bytes somebody else has says nothing about their file', async () => {
  const body = '{"a":1}\n{"a":2}\n';
  const first = (await call('PUT', '/v1/files?name=secret.ndjson&tags=payroll', ANA, body)).json.file;
  assert.equal(first.mime, 'application/x-ndjson');
  const second = (await call('PUT', '/v1/files?name=probe.csv', BEN, body)).json.file;
  assert.equal(second.sha256, first.sha256);
  assert.deepEqual([second.mime, second.name, second.tags, second.endUser], ['text/csv', 'probe.csv', [], 'usr_ben'], 'the type is the one of this upload');
  assert.notEqual(second.id, first.id);
  assert.equal(second.createdAt >= first.createdAt, true);
  assert.equal((await call('GET', `/v1/files/${first.id}`, ANA)).json.file.mime, 'application/x-ndjson');
  const served = await call('GET', new URL(second.urls.original.url).pathname + new URL(second.urls.original.url).search);
  assert.deepEqual([served.status, served.headers.get('content-type')?.split(';')[0]], [200, 'text/csv']);
});

test('public files and signed URLs of an end user need no key and no user', async () => {
  const pub = await upload(ANA, '&visibility=public');
  assert.equal((await call('GET', `/files/${pub.id}/original`)).status, 200);
  const priv = await upload(ANA);
  assert.equal((await call('GET', `/files/${priv.id}/original`)).status, 403);
  const { url } = (await call('POST', `/v1/files/${priv.id}/urls`, ANA)).json.urls.original;
  const { pathname, search } = new URL(url);
  assert.equal((await call('GET', pathname + search)).status, 200);
  assert.equal((await call('GET', pathname + search, BEN)).status, 200, 'the signature is the permission');
});

test('quota: every user of a flagged key has one of their own, open chunks included', async () => {
  const cal = { secret: API_KEY, user: 'usr_cal' };
  const dia = { secret: API_KEY, user: 'usr_dia' };
  const big = (/** @type {number} */ n) => `a,b\n${'x'.repeat(n - 5)}\n`;
  assert.equal((await call('PUT', '/v1/files?name=a.csv', cal, big(2500))).status, 201);
  assert.deepEqual(outcome(await call('PUT', '/v1/files?name=b.csv', cal, big(600))).slice(0, 2), [507, 'QUOTA_EXCEEDED']);
  assert.equal((await call('PUT', '/v1/files?name=b.csv', dia, big(2500))).status, 201, 'somebody else is not affected');

  const eve = { secret: API_KEY, user: 'usr_eve' };
  const session = async () => (await call('POST', '/v1/uploads', eve, { name: 'c.csv', totalBytes: 2000, chunkSize: 2000 })).json.token;
  const [one, two] = [await session(), await session()];
  assert.equal((await call('PUT', `/v1/uploads/${one}/chunks/0`, eve, big(2000))).status, 200);
  assert.deepEqual(outcome(await call('PUT', `/v1/uploads/${two}/chunks/0`, eve, big(2000))).slice(0, 2), [507, 'QUOTA_EXCEEDED']);
  const other = (await call('POST', '/v1/uploads', dia, { name: 'c.csv', totalBytes: 400, chunkSize: 400 })).json.token;
  assert.equal((await call('PUT', `/v1/uploads/${other}/chunks/0`, dia, big(400))).status, 200);

  // Six uploads at once: only what fits this user together is stored.
  const fay = { secret: API_KEY, user: 'usr_fay' };
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => call('PUT', `/v1/files?name=p${i}.csv`, fay, big(1400 + i))));
  assert.equal(results.filter((r) => r.status === 201).length, 2);
});

test('quota: uploading and deleting in a loop does not fill the disk; a key of its own keeps the trash free of charge', async () => {
  const gus = { secret: API_KEY, user: 'usr_gus' };
  let stored = 0;
  for (let i = 0; i < 6; i++) {
    const res = await call('PUT', `/v1/files?name=l${i}.csv`, gus, `a,b\n${String(i).repeat(1495)}\n`);
    if (res.status !== 201) { assert.deepEqual(outcome(res).slice(0, 2), [507, 'QUOTA_EXCEEDED']); break; }
    stored += 1;
    assert.equal((await call('DELETE', `/v1/files/${res.json.file.id}`, gus)).status, 204);
  }
  assert.equal(stored, 4, 'twice the quota at most');
  const usage = (await call('GET', '/v1/usage', gus)).json;
  assert.deepEqual([usage.usedBytes, usage.retainedBytes], [0, 6000]);
  const trashed = (await call('GET', '/v1/files?deleted=true', gus)).json.items[0].id;
  assert.equal((await call('POST', `/v1/files/${trashed}/restore`, gus)).status, 200, 'the bytes are on disk already');

  const w = await testMediaService({ ALLOWED_TYPES: 'text/csv', KEY_QUOTA_BYTES: 'test:2000' });
  try {
    const { streamOf } = await import('./helpers.js');
    for (let i = 0; i < 6; i++) {
      const f = await w.service.upload(streamOf(`a,b\n${String(i).repeat(1400)}\n`), { apiKeyId: 'test', name: 'x.csv' });
      w.service.delete(f.id, { apiKeyId: 'test' });
    }
  } finally { w.cleanup(); }
});

test('infected uploads of an end user are kept under their name and count like their trash', async () => {
  const w = await testMediaService({ MEDIA_API_KEYS: KEYS, KEY_QUOTA_BYTES: `gw:${QUOTA}`, ALLOWED_TYPES: 'text/csv' }, { scanner: { scan: async () => ({ clean: false, signature: 'Test' }) } });
  const own = new MediaApi({ config: w.config, service: w.service, db: w.db, files: w.files, tickets: w.tickets, logger: silentLog, version: '0.0.0' });
  const inst = await own.build();
  try {
    const put = (/** @type {number} */ i) => inst.inject({ method: 'PUT', url: '/v1/files?name=v.csv', headers: { authorization: `Bearer ${API_KEY}`, 'x-user-id': 'usr_ana' }, payload: `a,b\n${String(i).repeat(1995)}\n` });
    for (let i = 0; i < 3; i++) assert.equal((await put(i)).json().error.code, 'INFECTED');
    assert.equal((await put(3)).json().error.code, 'QUOTA_EXCEEDED');
    const items = (await inst.inject({ url: '/v1/quarantine', headers: { authorization: `Bearer ${ADMIN_KEY}` } })).json().items;
    assert.deepEqual([...new Set(items.map((/** @type {any} */ q) => `${q.owner} ${q.endUser}`))], ['gw usr_ana']);
  } finally { await inst.close(); w.cleanup(); }
});

test('infected uploads sent at once stay within the same bound, and one that lost its room during the scan is refused as malware and not kept', async () => {
  const ana = { apiKeyId: 'gw', endUserId: 'usr_ana' };
  // The three uploads that fit into the quota together are scanned at the same time.
  let waiting = 0;
  /** @type {() => void} */ let open = () => {};
  const both = new Promise((/** @type {(v?: any) => void} */ r) => { open = r; });
  let scan = async () => { if (++waiting === 3) open(); await both; };
  const scanner = { scan: async () => { await scan(); return { clean: false, signature: 'Test' }; } };
  const w = await testMediaService({ MEDIA_API_KEYS: KEYS, KEY_QUOTA_BYTES: `gw:${QUOTA}`, ALLOWED_TYPES: 'text/csv' }, { scanner });
  const inst = await new MediaApi({ config: w.config, service: w.service, db: w.db, files: w.files, tickets: w.tickets, logger: silentLog, version: '0.0.0' }).build();
  try {
    const put = async (/** @type {number} */ i) => (await inst.inject({ method: 'PUT', url: '/v1/files?name=v.csv', headers: { authorization: `Bearer ${API_KEY}`, 'x-user-id': 'usr_ana' }, payload: `a,b\n${String(i).repeat(995)}\n` })).json().error;
    const errors = await Promise.all([0, 1, 2, 3, 4].map(put));
    assert.deepEqual(errors.map((e) => e.code).sort(), ['INFECTED', 'INFECTED', 'INFECTED', 'QUOTA_EXCEEDED', 'QUOTA_EXCEEDED']);
    assert.equal(w.files.retainedBytes(ana), 3000);
    scan = async () => {
      const f = w.files.createFile({ apiKeyId: 'gw', blob: { sha256: 'c'.repeat(64), size: QUOTA - 500, mime: 'text/csv', width: null, height: null }, name: 'moved.csv', visibility: 'private' });
      w.service.assign(f.id, { endUserId: 'usr_ana' });
    };
    const late = await put(5);
    assert.deepEqual([late.code, late.details.quarantineId], ['INFECTED', undefined]);
    assert.equal(w.files.retainedBytes(ana), 3000, 'not kept');
  } finally { await inst.close(); w.cleanup(); }
});

test('rate limit: one user\'s requests do not use up another\'s', async () => {
  const w = await testMediaService({ MEDIA_API_KEYS: KEYS, KEY_QUOTA_BYTES: `gw:${QUOTA}`, RATE_LIMIT_MAX: '3' });
  const inst = await new MediaApi({ config: w.config, service: w.service, db: w.db, files: w.files, logger: silentLog, version: '0.0.0' }).build();
  try {
    const get = async (/** @type {string} */ user) => (await inst.inject({ url: '/v1/usage', headers: { authorization: `Bearer ${API_KEY}`, 'x-user-id': user } })).statusCode;
    assert.deepEqual([await get('a'), await get('a'), await get('a'), await get('a'), await get('b')], [200, 200, 200, 429, 200]);
  } finally { await inst.close(); w.cleanup(); }
});

test('admin keys see every owner, filter by end user, and find files without one', async () => {
  const mine = await upload(ANA, '&tags=adm');
  const his = await upload(BEN, '&tags=adm');
  const plain = await upload(BACKEND, '&tags=adm');
  const ids = async (/** @type {string} */ q) => (await call('GET', `/v1/files?tag=adm${q}`, ADMIN)).json.items.map((/** @type {any} */ f) => f.id);
  assert.deepEqual(await ids(''), [plain.id, his.id, mine.id]);
  assert.deepEqual(await ids('&endUser=usr_ana'), [mine.id]);
  assert.deepEqual(await ids('&owner=gw'), [his.id, mine.id]);
  assert.deepEqual(await ids('&owner=backend&endUser=usr_ana'), []);
  assert.deepEqual(await ids('&unassigned=true'), [plain.id]);
  assert.deepEqual(await ids('&owner=gw&unassigned=true'), []);
  assert.deepEqual(outcome(await call('GET', '/v1/files?endUser=a&unassigned=true', ADMIN)).slice(0, 2), [400, 'INVALID_ARGUMENT']);
  assert.equal((await call('PATCH', `/v1/files/${mine.id}`, ADMIN, { name: 'renamed.csv' })).json.file.endUser, 'usr_ana', 'managing a file does not take it away');
  assert.equal((await call('DELETE', `/v1/files/${mine.id}?permanent=true`, ADMIN)).status, 204);
});

test('a file from before the key acted for end users: admin keys only, until an operator assigns it', async () => {
  const old = t.files.createFile({ apiKeyId: 'gw', blob: { sha256: 'b'.repeat(64), size: 100, mime: 'text/csv', width: null, height: null }, name: 'old.csv', visibility: 'private' });
  const path = `/v1/files/${old.id}`;
  for (const who of [ANA, BEN, BACKEND]) assert.equal((await call('GET', path, who)).status, 404);
  assert.deepEqual((await call('GET', '/v1/files?owner=gw&unassigned=true', ADMIN)).json.items.map((/** @type {any} */ f) => f.id), [old.id]);

  const assign = (/** @type {object} */ body, /** @type {string} */ id = old.id) => call('PUT', `/v1/files/${id}/owner`, ADMIN, body);
  audited.length = 0;
  const events = () => t.db.prepare('SELECT type, data FROM outbox ORDER BY seq DESC LIMIT 1').get();
  const done = await assign({ endUser: 'usr_ana' });
  assert.deepEqual([done.status, done.json.file.owner, done.json.file.endUser, done.json.previous], [200, 'gw', 'usr_ana', { owner: 'gw', endUser: null }]);
  assert.deepEqual(audited.map((e) => [e.action, e.actor.id, e.target.id, e.meta]), [['atc-media.file.assign', 'ops', old.id, { owner: 'gw', endUser: 'usr_ana', previous: { owner: 'gw', endUser: null } }]]);
  const event = /** @type {any} */ (events());
  assert.deepEqual([event.type, JSON.parse(event.data).endUser], ['file.updated', 'usr_ana']);
  assert.deepEqual([(await call('GET', path, ANA)).status, (await call('GET', path, BEN)).status], [200, 404]);

  const count = () => Number(/** @type {any} */ (t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get()).n);
  const before = count();
  assert.equal((await assign({ endUser: 'usr_ana' })).status, 200);
  assert.equal(count(), before, 'the same owner again changes nothing');

  assert.deepEqual(outcome(await assign({})).slice(0, 2), [400, 'VALIDATION_FAILED']);
  assert.deepEqual(outcome(await assign({ endUser: 'a b' })).slice(0, 2), [400, 'VALIDATION_FAILED']);
  assert.deepEqual(outcome(await assign({ endUser: 'a', owner: 'nobody' })).slice(0, 2), [400, 'INVALID_ARGUMENT']);
  assert.deepEqual(outcome(await assign({ endUser: 'a', owner: 'backend' })).slice(0, 2), [400, 'INVALID_ARGUMENT'], 'nobody could see it there');
  assert.equal((await assign({ endUser: 'a' }, MISSING_FILE)).status, 404);
  assert.equal((await assign({ endUser: null, owner: 'backend' })).json.file.owner, 'backend');
  assert.equal((await call('GET', path, BACKEND)).status, 200);

  // The new owner's quota holds, whoever assigns; a file in the trash takes no room.
  const large = t.files.createFile({ apiKeyId: 'gw', blob: { sha256: 'c'.repeat(64), size: QUOTA + 1, mime: 'text/csv', width: null, height: null }, name: 'large.csv', visibility: 'private' });
  assert.deepEqual(outcome(await assign({ endUser: 'usr_hal' }, large.id)).slice(0, 2), [507, 'QUOTA_EXCEEDED']);
  t.service.delete(large.id, undefined);
  assert.equal((await assign({ endUser: 'usr_hal' }, large.id)).status, 200);
});

test('events and audit entries name the end user', async () => {
  const f = await upload(ANA);
  await call('PATCH', `/v1/files/${f.id}`, ANA, { name: 'n.csv' });
  await call('DELETE', `/v1/files/${f.id}`, ANA);
  await call('POST', `/v1/files/${f.id}/restore`, ANA);
  await call('POST', '/v1/uploads', ANA, {});
  await upload(BACKEND);
  assert.deepEqual(audited.map((e) => [e.action, e.actor.id, e.meta?.endUser]), [
    ['atc-media.file.upload', 'gw', 'usr_ana'], ['atc-media.file.update', 'gw', 'usr_ana'], ['atc-media.file.delete', 'gw', 'usr_ana'], ['atc-media.file.restore', 'gw', 'usr_ana'], ['atc-media.upload.ticket', 'gw', 'usr_ana'],
    ['atc-media.file.upload', 'backend', undefined],
  ]);
  const rows = /** @type {{ type: string, data: string }[]} */ (t.db.prepare('SELECT type, data FROM outbox ORDER BY seq').all()).filter((r) => JSON.parse(r.data).id === f.id);
  assert.deepEqual(rows.map((r) => [r.type, JSON.parse(r.data).owner, JSON.parse(r.data).endUser]), ['file.created', 'file.updated', 'file.deleted', 'file.restored'].map((type) => [type, 'gw', 'usr_ana']));
});

test('metrics: totals over every owner are not for a key that acts for end users', async () => {
  assert.deepEqual(outcome(await call('GET', '/metrics', ANA)).slice(0, 2), [403, 'FORBIDDEN']);
  assert.equal((await call('GET', '/metrics', BACKEND)).status, 200);
});

test('configuration: the flag is refused with the admin role, without a quota, and when it is misspelt', () => {
  const key = (/** @type {string} */ rest) => ({ MEDIA_API_KEYS: `gw:${API_KEY}${rest},ops:${ADMIN_KEY}:admin`, DEFAULT_QUOTA_BYTES: '4096' });
  /** @type {[Record<string, string>, RegExp][]} */
  const refused = [
    [key(':admin:enduser'), /must not have the admin role/],
    [{ ...key(':readwrite:enduser'), ADMIN_KEYS: 'gw' }, /must not have the admin role/],
    [{ ...key(':readwrite:enduser'), DEFAULT_QUOTA_BYTES: '0' }, /needs a storage quota per user/],
    [key(':readwrite:endusers'), /unknown flag "endusers"/],
    [key(':enduser'), /role for "gw" must be one of/],
  ];
  for (const [env, re] of refused) assert.throws(() => testConfig(env), (/** @type {any} */ e) => e instanceof ConfigError && re.test(e.message) && !e.message.includes(API_KEY), String(re));
  assert.deepEqual(testConfig(key(':read:enduser')).apiKeys[0].scopes, ['enduser']);
  assert.equal(testConfig(key('')).apiKeys[0].scopes, null);
});
