import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { Outbox } from '@atc-web/atc-service-core/outbox';
import { MediaApi } from '../src/http/media-api.js';
import { Maintenance } from '../src/maintenance.js';
import { API_KEY, silentLog, streamOf, testDb, testMediaService } from './helpers.js';

const WRITE_KEY = 'w'.repeat(40);
const DAY = 86_400_000;

/** @param {Outbox} outbox @param {number} now */
function kill(outbox, now) {
  outbox.db.prepare('UPDATE outbox SET attempts = ?, last_error = ?, dead_at = ? WHERE sent_at IS NULL').run(Outbox.MAX_ATTEMPTS, 'atc-webhook-out responded 503', now);
}

test('dead file events: listed newest first with paging, requeued by seq or all; admin only, audited, counted', async () => {
  const t = await testMediaService({ MEDIA_API_KEYS: `test:${API_KEY}:admin,app:${WRITE_KEY}:write` }, { events: true });
  const outbox = /** @type {Outbox} */ (t.outbox);
  const audit = new AuditClient({ target: { url: 'http://audit.test', apiKey: 'a'.repeat(40) }, logger: silentLog, fetch: async () => new Response('{}') });
  const app = await new MediaApi({ config: t.config, service: t.service, db: t.db, files: t.files, outbox, audit, logger: silentLog, version: readServiceVersion(import.meta.url) }).build();
  const headers = { authorization: `Bearer ${API_KEY}` };
  try {
    const now = t.clock.now;
    for (let i = 1; i <= 3; i++) outbox.add('file.created', { id: `fil_${i}` }, { now });
    kill(outbox, now);
    outbox.add('file.deleted', { id: 'fil_9' }, { now }); // alive
    const get = async (/** @type {string} */ q) => (await app.inject({ url: `/v1/outbox/dead${q}`, headers })).json();
    const page = await get('?limit=2');
    assert.deepEqual(page.items.map((/** @type {any} */ e) => e.seq), [3, 2]);
    assert.deepEqual(page.items[0], { seq: 3, type: 'file.created', data: { id: 'fil_3' }, attempts: Outbox.MAX_ATTEMPTS, lastError: 'atc-webhook-out responded 503', createdAt: new Date(now).toISOString(), deadAt: new Date(now).toISOString() });
    assert.deepEqual((await get(`?limit=2&cursor=${page.nextCursor}`)).items.map((/** @type {any} */ e) => e.seq), [1]);
    assert.equal((await app.inject({ url: '/v1/outbox/dead?cursor=nope', headers })).statusCode, 400);

    const requeue = (/** @type {any} */ payload, /** @type {Record<string, string>} */ h = headers) => app.inject({ method: 'POST', url: '/v1/outbox/dead/requeue', headers: h, payload });
    for (const bad of [{}, { all: false }, { seqs: [] }, { seqs: [1], all: true }]) assert.equal((await requeue(bad)).statusCode, 400, JSON.stringify(bad));
    assert.deepEqual((await requeue({ seqs: [2, 4, 999] })).json(), { requeued: 1 }, 'only dead ones');
    assert.deepEqual(outbox.stats(), { pending: 2, dead: 2 });
    assert.equal(outbox.due(Date.now(), 10).find((e) => e.seq === 2)?.attempts, 0);
    assert.deepEqual((await requeue({ all: true })).json(), { requeued: 2 });
    assert.deepEqual(audit.buffer.at(-1), { ...audit.buffer.at(-1), action: 'atc-media.outbox.requeue', outcome: 'success', meta: { all: true, requeued: 2 } });

    const app2 = { authorization: `Bearer ${WRITE_KEY}` };
    assert.equal((await app.inject({ url: '/v1/outbox/dead', headers: app2 })).statusCode, 403);
    assert.equal((await requeue({ all: true }, app2)).statusCode, 403);
    assert.equal((await app.inject({ url: '/v1/outbox/dead' })).statusCode, 401);
    assert.match((await app.inject({ url: '/metrics', headers })).body, /audit_forward_enabled 1/);
  } finally { await app.close(); t.cleanup(); }
});

test('maintenance drops delivered and dead events after the retention; with delivery off nothing is written and old rows go', async () => {
  const t = await testMediaService({}, { events: true });
  const outbox = /** @type {Outbox} */ (t.outbox);
  try {
    const old = Date.now() - 8 * DAY;
    const sent = (/** @type {number} */ seq, /** @type {number} */ at) => outbox.db.prepare('UPDATE outbox SET sent_at = ? WHERE seq = ?').run(at, seq);
    outbox.add('file.created', { id: 'a' }, { now: old });
    sent(1, old);
    outbox.add('file.created', { id: 'b' }, { now: old });
    kill(outbox, old);
    outbox.add('file.created', { id: 'c' }, { now: old }); // waiting, however old
    outbox.add('file.created', { id: 'd' }, { now: Date.now() - DAY });
    sent(4, Date.now() - DAY);
    await new Maintenance({ service: t.service, log: silentLog, outbox }).run();
    assert.deepEqual(t.db.prepare('SELECT seq FROM outbox ORDER BY seq').all().map((r) => r.seq), [3, 4]);

    const db = testDb();
    new Outbox(db, { source: 'atc-media' }).add('file.created', { id: 'x' }, { now: old });
    const off = new Outbox(db, { source: 'atc-media', enabled: false });
    off.add('file.created', { id: 'y' });
    assert.deepEqual([off.stats().pending, off.prune(Date.now() - 7 * DAY), off.stats().pending], [1, 1, 0]);
    assert.ok(await t.service.upload(streamOf('%PDF-1.4 x'), { apiKeyId: 'test' }));
  } finally { t.cleanup(); }
});
