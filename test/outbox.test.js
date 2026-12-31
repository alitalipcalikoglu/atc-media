import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { MediaApi } from '../src/http/media-api.js';
import { Application } from '../src/application.js';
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
  const outbox = /** @type {import('@atc-web/atc-service-core/outbox').Outbox} */ (t.outbox);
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

test('the service delivers under its own name, and records nothing without WEBHOOK_OUT_URL', async () => {
  const app = new Application(testConfig({ WEBHOOK_OUT_URL: 'https://hooks.test', WEBHOOK_OUT_API_KEY: 'w'.repeat(40) }));
  app.outbox.add('file.created', { id: 'fil_1' });
  /** @type {any[]} */ const sent = [];
  assert.equal(await app.outbox.publishDue({ send: async (e) => { sent.push(e); } }), 1);
  assert.match(sent[0].key, /^atc-media:[0-9a-f-]{36}$/);
  assert.deepEqual(sent, [{ key: sent[0].key, type: 'file.created', data: { id: 'fil_1' } }]);
  app.db.close();
  const off = new Application(testConfig());
  off.outbox.add('file.created', { id: 'fil_1' });
  assert.deepEqual([off.webhookOut, off.outbox.stats()], [null, { pending: 0, dead: 0 }]);
  off.db.close();
});
