import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { MediaApi } from '../src/http/media-api.js';
import { WebhookPublisher } from '../src/net/webhook-publisher.js';
import { Outbox } from '../src/outbox.js';
import { API_KEY, silentLog, streamOf, testConfig, testImage, testMediaService } from './helpers.js';

const VERSION = readServiceVersion(import.meta.url);
const auth = { authorization: `Bearer ${API_KEY}` };

test('config: WEBHOOK_OUT_URL and WEBHOOK_OUT_API_KEY come together, https only, and lengthen the shutdown budget', () => {
  assert.equal(testConfig().webhookOut, null);
  assert.throws(() => testConfig({ WEBHOOK_OUT_URL: 'https://hooks.test' }), /must be set together/);
  assert.throws(() => testConfig({ WEBHOOK_OUT_API_KEY: 'w'.repeat(40) }), /must be set together/);
  assert.throws(() => testConfig({ WEBHOOK_OUT_URL: 'https://hooks.test', WEBHOOK_OUT_API_KEY: 'short' }), /at least 32/);
  assert.throws(() => testConfig({ WEBHOOK_OUT_URL: 'http://hooks.test', WEBHOOK_OUT_API_KEY: 'w'.repeat(40) }), /ALLOW_INSECURE_URLS|https/);
  const c = testConfig({ WEBHOOK_OUT_URL: 'https://hooks.test', WEBHOOK_OUT_API_KEY: 'w'.repeat(40), WEBHOOK_OUT_TIMEOUT_MS: '15000' });
  assert.deepEqual(c.webhookOut, { url: 'https://hooks.test', apiKey: 'w'.repeat(40), timeoutMs: 15_000 });
  assert.equal(c.forceExitMs, 85_000);
});

test('every file change writes its event in the same transaction: created, updated, deleted, restored, purged; the view carries tags and no urls', async () => {
  const t = await testMediaService({}, { events: true });
  const outbox = /** @type {Outbox} */ (t.outbox);
  const app = await new MediaApi({ config: t.config, service: t.service, db: t.db, files: t.files, outbox, logger: silentLog, version: VERSION }).build();
  try {
    assert.ok((await app.inject({ url: '/v1/info' })).json().capabilities.includes('file-events'));
    const f = (await app.inject({ method: 'PUT', url: '/v1/files?name=evt&tags=a', headers: auth, payload: await testImage({ width: 10, height: 10, format: 'png' }) })).json().file;
    await app.inject({ method: 'PATCH', url: `/v1/files/${f.id}`, headers: auth, payload: { visibility: 'public', tags: ['b'] } });
    await app.inject({ method: 'DELETE', url: `/v1/files/${f.id}`, headers: auth });
    await app.inject({ method: 'POST', url: `/v1/files/${f.id}/restore`, headers: auth });
    await t.service.purgeNow(f.id, undefined);
    const events = outbox.due(t.clock.now + 1, 100);
    assert.deepEqual(events.map((e) => e.type), ['file.created', 'file.updated', 'file.deleted', 'file.restored', 'file.purged']);
    const data = events.map((e) => JSON.parse(e.data));
    assert.deepEqual([data[0].id, data[0].tags, data[0].visibility, 'urls' in data[0]], [f.id, ['a'], 'private', false]);
    assert.deepEqual([data[1].tags, data[1].visibility], [['b'], 'public']);
    assert.deepEqual([typeof data[2].deletedAt, data[3].deletedAt], ['string', null]);
    assert.equal(data[4].sha256, f.sha256);
    assert.match((await app.inject({ url: '/metrics', headers: auth })).body, /media_outbox\{state="pending"\} 5/);
    // The grace-period purge records file.purged for each expired file as well.
    const g = await t.service.upload(streamOf('%PDF-1.4 x'), { apiKeyId: 'test' });
    t.service.delete(g.id, undefined);
    t.clock.now += 8 * 86_400_000;
    await t.service.purge();
    assert.equal(outbox.due(t.clock.now, 100).filter((e) => e.type === 'file.purged' && JSON.parse(e.data).id === g.id).length, 1);
  } finally {
    await app.close();
    t.cleanup();
  }
});

test('publishDue delivers oldest first with a stable idempotency key, backs off on failure without blocking later events, and gives up after MAX_ATTEMPTS', async () => {
  const t = await testMediaService({}, { events: true });
  const outbox = /** @type {Outbox} */ (t.outbox);
  try {
    /** @type {{ key: string, body: any }[]} */ const calls = [];
    let fail = false;
    const publisher = new WebhookPublisher({ url: 'https://hooks.test', apiKey: 'w'.repeat(40), timeoutMs: 1000 }, /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => {
      assert.equal(url, 'https://hooks.test/v1/events');
      assert.equal(init.headers.authorization, `Bearer ${'w'.repeat(40)}`);
      calls.push({ key: init.headers['idempotency-key'], body: JSON.parse(init.body) });
      return fail ? new Response(JSON.stringify({ error: { message: 'subscriber store down' } }), { status: 503 }) : new Response('{}', { status: 200 });
    }));
    const now = t.clock.now;
    outbox.add('file.created', { id: 'fil_1' }, now);
    outbox.add('file.deleted', { id: 'fil_1' }, now + 1);
    assert.equal(await outbox.publishDue(publisher, silentLog, now + 2), 2);
    assert.deepEqual(calls.map((c) => [c.key, c.body.type]), [['atc-media:1', 'file.created'], ['atc-media:2', 'file.deleted']]);
    assert.deepEqual(outbox.stats(), { pending: 0, dead: 0 });
    fail = true;
    outbox.add('file.updated', { id: 'fil_1' }, now + 3);
    outbox.add('file.restored', { id: 'fil_1' }, now + 4);
    assert.equal(await outbox.publishDue(publisher, silentLog, now + 5), 0, 'the pass stops at the first failure');
    const [stuck, next] = outbox.due(now + 10_000_000, 10);
    assert.deepEqual([stuck.attempts, stuck.next_at, next.attempts, stuck.last_error], [1, now + 5 + 1000, 0, 'atc-webhook-out: subscriber store down']);
    assert.equal(outbox.due(now + 6, 10).length, 1, 'the failed event waits out its backoff while the next one is due');
    fail = false;
    assert.equal(await outbox.publishDue(publisher, silentLog, now + 6), 1, 'the later event goes out although the earlier one is still backing off');
    assert.equal(await outbox.publishDue(publisher, silentLog, now + 2000), 1, 'and the retried one follows');
    fail = true;
    outbox.add('file.purged', { id: 'fil_1' }, now + 3000);
    let at = now + 3000;
    for (let i = 0; i < Outbox.MAX_ATTEMPTS; i++) { await outbox.publishDue(publisher, silentLog, at); at += Outbox.BACKOFF_CAP_MS + 1; }
    assert.deepEqual(outbox.stats(), { pending: 0, dead: 1 });
    assert.equal(outbox.due(at, 10).length, 0, 'a dead event is never retried');
    assert.equal(outbox.prune(now + 1), 0);
    assert.equal(outbox.prune(now + 10_000), 4, 'delivered rows older than the cutoff are dropped');
  } finally {
    t.cleanup();
  }
});
