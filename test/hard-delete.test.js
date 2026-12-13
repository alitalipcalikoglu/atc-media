import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { MediaApi } from '../src/http/media-api.js';
import { API_KEY, OTHER_KEY, silentLog, testImage, testMediaService } from './helpers.js';

const VERSION = readServiceVersion(import.meta.url);
const user = { authorization: `Bearer ${API_KEY}` };
const admin = { authorization: `Bearer ${OTHER_KEY}` };
/** @type {Awaited<ReturnType<typeof testMediaService>>} */ let t;
/** @type {import('fastify').FastifyInstance} */ let app;
/** @type {any[]} */ const events = [];

before(async () => {
  t = await testMediaService({ ADMIN_KEYS: 'other' });
  const audit = /** @type {any} */ ({ enabled: true, record: (/** @type {any} */ e) => { events.push(e); return true; } });
  app = await new MediaApi({ config: t.config, service: t.service, db: t.db, files: t.files, audit, logger: silentLog, version: VERSION }).build();
  await app.ready();
});
after(async () => { await app.close(); t.cleanup(); });

const upload = async (/** @type {string} */ name, /** @type {Buffer} */ bytes) => { const r = await app.inject({ method: 'PUT', url: `/v1/files?name=${name}`, headers: user, payload: bytes }); assert.equal(r.statusCode, 201, r.body); return r.json().file; };

test('DELETE ?permanent=true is admin-only, removes row, tags and bytes at once, and is audited as atc-media.file.purge', async () => {
  const png = await testImage({ width: 24, height: 24, format: 'png' });
  const f = await upload('gone&tags=secret', png);
  assert.equal(await t.storage.exists({ kind: 'object', sha256: f.sha256 }), true);
  let res = await app.inject({ method: 'DELETE', url: `/v1/files/${f.id}?permanent=true`, headers: user });
  assert.deepEqual([res.statusCode, res.json().error.code], [403, 'FORBIDDEN'], 'a readwrite key may only soft-delete');
  assert.equal((await app.inject({ url: `/v1/files/${f.id}`, headers: user })).statusCode, 200, 'nothing happened');
  res = await app.inject({ method: 'DELETE', url: `/v1/files/${f.id}?permanent=true`, headers: admin });
  assert.equal(res.statusCode, 204, res.body);
  assert.equal((await app.inject({ url: `/v1/files/${f.id}`, headers: admin })).statusCode, 404);
  assert.equal((await app.inject({ url: '/v1/files?deleted=true&tag=secret', headers: admin })).json().items.length, 0, 'not in the trash either');
  assert.equal((await app.inject({ method: 'POST', url: `/v1/files/${f.id}/restore`, headers: admin })).statusCode, 404, 'nothing to restore');
  assert.equal(await t.storage.exists({ kind: 'object', sha256: f.sha256 }), false, 'the bytes are gone now, not after the grace period');
  assert.equal(t.files.blob(f.sha256), undefined);
  const purge = events.filter((e) => e.action === 'atc-media.file.purge');
  assert.deepEqual(purge.map((e) => [e.outcome, e.target.id, e.actor.id]), [['denied', f.id, 'test'], ['success', f.id, 'other']], 'the refused attempt and the purge are both on record');
  assert.equal(events.filter((e) => e.action === 'atc-media.file.delete').length, 0, 'the soft-delete action was not recorded for a permanent delete');
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/files/${f.id}?permanent=true`, headers: admin })).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/files/${f.id}?permanent=maybe`, headers: admin })).statusCode, 400, 'the flag is validated');
});

test('shared content survives: purging one of two files with identical bytes keeps the blob for the other; a file in the trash can be purged too', async () => {
  const jpeg = await testImage({ width: 32, height: 32, format: 'jpeg' });
  const a = await upload('one', jpeg);
  const b = await upload('two', jpeg);
  assert.equal(a.sha256, b.sha256);
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/files/${a.id}`, headers: user })).statusCode, 204, 'soft delete first');
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/files/${a.id}?permanent=true`, headers: admin })).statusCode, 204, 'purged straight from the trash');
  assert.equal(await t.storage.exists({ kind: 'object', sha256: a.sha256 }), true, 'b still points at the bytes');
  assert.equal((await app.inject({ url: `/v1/files/${b.id}`, headers: user })).statusCode, 200);
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/files/${b.id}?permanent=true`, headers: admin })).statusCode, 204);
  assert.equal(await t.storage.exists({ kind: 'object', sha256: a.sha256 }), false, 'the last reference took the bytes with it');
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/files/${b.id}?permanent=false`, headers: user })).statusCode, 404, 'permanent=false is the plain soft delete route');
  const r = await t.service.purge();
  assert.equal(r.blobs, 0, 'maintenance finds nothing left to clean up');
});
