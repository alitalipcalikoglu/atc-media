import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { Tags } from '../src/domain/tags.js';
import { MediaApi } from '../src/http/media-api.js';
import { API_KEY, OTHER_KEY, silentLog, testImage, testMediaService } from './helpers.js';

const VERSION = readServiceVersion(import.meta.url);
const auth = { authorization: `Bearer ${API_KEY}` };
/** @type {Awaited<ReturnType<typeof testMediaService>>} */ let t;
/** @type {import('fastify').FastifyInstance} */ let app;
/** @type {Record<string, any>} */ const files = {};

before(async () => {
  t = await testMediaService({ ADMIN_KEYS: 'other', ALLOWED_TYPES: 'image/png,image/jpeg,application/pdf' });
  app = await new MediaApi({ config: t.config, service: t.service, db: t.db, files: t.files, logger: silentLog, version: VERSION }).build();
  await app.ready();
  const put = async (/** @type {string} */ query, /** @type {Buffer|string} */ payload) => { const r = await app.inject({ method: 'PUT', url: `/v1/files?${query}`, headers: auth, payload }); assert.equal(r.statusCode, 201, r.body); return r.json().file; };
  files.hero = await put('name=Hero%20Banner&tags=hero,campaign-2026', await testImage({ width: 40, height: 20, format: 'png' }));
  files.logo = await put('name=logo-dark&tags=brand', await testImage({ width: 30, height: 30, format: 'jpeg' }));
  files.invoice = await put('name=Invoice%20March&tags=invoice,2026-03', '%PDF-1.4 march invoice');
  files.dup = await put('name=hero-copy', await testImage({ width: 40, height: 20, format: 'png' }));
});
after(async () => { await app.close(); t.cleanup(); });

/** @param {string} query */
const ids = async (query) => { const r = await app.inject({ url: `/v1/files?${query}`, headers: auth }); assert.equal(r.statusCode, 200, r.body); return r.json().items.map((/** @type {any} */ f) => f.id); };

test('q= is a case-insensitive name substring; mime=, sha256= and tag= are exact; filters combine and page', async () => {
  assert.deepEqual(await ids('q=HERO'), [files.dup.id, files.hero.id], 'newest first, case-insensitive');
  assert.deepEqual(await ids('q=hero%20b'), [files.hero.id], 'the space survives: a substring, not a word search');
  assert.deepEqual(await ids('q=%25'), [], 'LIKE wildcards are literal characters in the query');
  assert.deepEqual(await ids('mime=application/pdf'), [files.invoice.id]);
  assert.deepEqual(await ids(`sha256=${files.hero.sha256}`), [files.dup.id, files.hero.id], 'identical bytes: two files, one blob');
  assert.deepEqual(await ids('tag=hero'), [files.hero.id]);
  assert.deepEqual(await ids('tag=campaign-2026&mime=image/png'), [files.hero.id]);
  assert.deepEqual(await ids('tag=campaign-2026&mime=image/jpeg'), []);
  assert.deepEqual(await ids('q=hero&limit=1'), [files.dup.id]);
  const page = (await app.inject({ url: '/v1/files?q=hero&limit=1', headers: auth })).json();
  assert.deepEqual(await ids(`q=hero&limit=1&cursor=${encodeURIComponent(page.nextCursor)}`), [files.hero.id], 'the cursor keeps the filter');
  assert.deepEqual(files.hero.tags, ['campaign-2026', 'hero'], 'tags come back sorted on the view');
  assert.equal((await app.inject({ url: '/v1/files?q=', headers: auth })).statusCode, 400, 'an empty q is a validation error, not "everything"');
  assert.equal((await app.inject({ url: `/v1/files?sha256=${'z'.repeat(64)}`, headers: auth })).statusCode, 400);
  assert.equal((await app.inject({ url: '/v1/files?mime=not-a-type', headers: auth })).statusCode, 400);
});

test('search is scoped like the list: another key sees nothing, an admin key sees everything and may narrow by owner', async () => {
  const other = { authorization: `Bearer ${OTHER_KEY}` };
  assert.deepEqual((await app.inject({ url: '/v1/files?q=hero', headers: other })).json().items.map((/** @type {any} */ f) => f.owner), ['test', 'test'], 'ADMIN_KEYS: every owner');
  assert.deepEqual((await app.inject({ url: '/v1/files?q=hero&owner=nobody', headers: other })).json().items, []);
  const trashed = (await app.inject({ method: 'DELETE', url: `/v1/files/${files.dup.id}`, headers: auth })).statusCode;
  assert.equal(trashed, 204);
  assert.deepEqual(await ids('q=hero'), [files.hero.id], 'a deleted file leaves the live search');
  assert.deepEqual(await ids('q=hero&deleted=true'), [files.dup.id], 'and is found in the trash with the same filters');
  assert.equal((await app.inject({ method: 'POST', url: `/v1/files/${files.dup.id}/restore`, headers: auth })).statusCode, 200);
});

test('PATCH tags replaces the set; limits and shapes are enforced on upload and patch; a rename keeps the search column in step', async () => {
  let res = await app.inject({ method: 'PATCH', url: `/v1/files/${files.logo.id}`, headers: auth, payload: { tags: ['dark', 'brand'] } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().file.tags, ['brand', 'dark'], 'sorted');
  assert.equal((await app.inject({ method: 'PATCH', url: `/v1/files/${files.logo.id}`, headers: auth, payload: { tags: [' padded'] } })).statusCode, 400, 'the JSON form is strict: no surrounding whitespace');
  assert.deepEqual(await ids('tag=dark'), [files.logo.id]);
  res = await app.inject({ method: 'PATCH', url: `/v1/files/${files.logo.id}`, headers: auth, payload: { tags: [] } });
  assert.deepEqual(res.json().file.tags, [], 'an empty array clears every tag');
  assert.deepEqual(await ids('tag=brand'), []);
  res = await app.inject({ method: 'PATCH', url: `/v1/files/${files.logo.id}`, headers: auth, payload: { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) } });
  assert.equal(res.statusCode, 400, 'more than 20 tags');
  res = await app.inject({ method: 'PATCH', url: `/v1/files/${files.logo.id}`, headers: auth, payload: { tags: ['a,b'] } });
  assert.equal(res.statusCode, 400, 'a comma is the separator of the query form, never part of a tag');
  res = await app.inject({ method: 'PATCH', url: `/v1/files/${files.logo.id}`, headers: auth, payload: { tags: ['x'.repeat(41)] } });
  assert.equal(res.statusCode, 400, 'longer than 40');
  res = await app.inject({ method: 'PUT', url: `/v1/files?tags=${encodeURIComponent('ok, ,ok')}`, headers: auth, payload: '%PDF-1.4 tagged' });
  assert.deepEqual([res.statusCode, res.json().file.tags], [201, ['ok']], 'the csv form trims and drops empties and duplicates');
  res = await app.inject({ method: 'PATCH', url: `/v1/files/${files.hero.id}`, headers: auth, payload: { name: 'Startseite' } });
  assert.equal(res.json().file.name, 'Startseite.png');
  assert.deepEqual(await ids('q=startseite'), [files.hero.id]);
  assert.deepEqual(await ids('q=hero%20banner'), []);
  assert.deepEqual(Tags.normalize(['b', 'a', 'b', ' a ']), ['a', 'b'], 'trimmed and deduplicated');
  assert.deepEqual(Tags.fromCsv(undefined), undefined);
  assert.throws(() => Tags.normalize(['tab\there']), /control/);
});

test('q= finds Turkish names in any case and spelling, after the upload and after a rename', async () => {
  const put = await app.inject({ method: 'PUT', url: `/v1/files?name=${encodeURIComponent('IĞDIR İLANI')}`, headers: auth, payload: '%PDF-1.4 ilan' });
  const { id } = put.json().file;
  for (const q of ['ığdır', 'IĞDIR', 'igdir', 'ilanı', 'İLANI', 'ı\u011fd'.normalize('NFD')]) assert.deepEqual(await ids(`q=${encodeURIComponent(q)}`), [id], `uploaded: ${q}`);
  await app.inject({ method: 'PATCH', url: `/v1/files/${id}`, headers: auth, payload: { name: 'Çağrı ŞİŞLİ' } });
  for (const q of ['çağrı', 'ÇAĞRI', 'şişli', 'ŞİŞLİ', 'sisli']) assert.deepEqual(await ids(`q=${encodeURIComponent(q)}`), [id], `renamed: ${q}`);
  assert.deepEqual(await ids('q=igdir'), [], 'the old name is gone');
  await app.inject({ method: 'DELETE', url: `/v1/files/${id}`, headers: auth });
});
