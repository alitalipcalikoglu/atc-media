import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import sharp from 'sharp';
import { MediaError } from '../src/domain/errors.js';
import { MediaService } from '../src/domain/media-service.js';
import { streamOf, testImage, testMediaService } from './helpers.js';

/** @param {Promise<unknown>} p @param {string} code */
const rejectsWith = (p, code) => assert.rejects(p, (e) => e instanceof MediaError && e.code === code ? true : (console.error(e), false));

test('upload sniffs type, normalises images, dedupes blobs and exposes urls', async () => {
  const t = await testMediaService();
  try {
    const src = await sharp(await testImage({ width: 400, height: 300, withExif: true })).withMetadata({ orientation: 6 }).toBuffer();
    const f = await t.service.upload(streamOf(src), { apiKeyId: 'k', name: 'holiday.exe', visibility: 'public' });
    assert.equal(f.mime, 'image/jpeg');
    assert.equal(f.name, 'holiday.jpg');
    assert.deepEqual([f.width, f.height], [300, 400], 'orientation applied');
    assert.notEqual(f.size, src.length, 're-encoded');
    const stored = readFileSync(/** @type {string} */ (await t.storage.localPath({ kind: 'object', sha256: f.sha256 })));
    assert.equal((await sharp(stored).metadata()).exif, undefined, 'EXIF stripped from stored original');

    const dup = await t.service.upload(streamOf(src), { apiKeyId: 'k', visibility: 'private' });
    assert.equal(dup.sha256, f.sha256, 'same bytes → same blob');
    assert.notEqual(dup.id, f.id);
    assert.equal(t.files.stats().blobs, 1);

    const urls = t.service.urls(f);
    assert.equal(urls.original.url, `https://media.test.local/files/${f.id}/original`);
    assert.equal(urls.thumb.url, `https://media.test.local/files/${f.id}/thumb`);
    assert.equal(urls.original.expiresAt, null);
    const priv = t.service.urls(dup);
    assert.match(priv.original.url, new RegExp(`^https://media.test.local/files/${dup.id}/original\\?exp=\\d+&sig=`));
    assert.ok(priv.original.expiresAt);
    const q = Object.fromEntries(new URL(priv.medium.url).searchParams);
    assert.equal(t.service.authorize(dup, 'medium', q), true);
    assert.equal(t.service.authorize(dup, 'thumb', q), false, 'signature bound to variant');
    assert.equal(t.service.authorize(f, 'thumb', {}), true, 'public needs no signature');
    t.clock.now += 901_000;
    assert.equal(t.service.authorize(dup, 'medium', q), false, 'expired');

    const pdf = await t.service.upload(streamOf('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF'), { apiKeyId: 'k', name: 'doc' });
    assert.equal(pdf.mime, 'application/pdf');
    assert.equal(pdf.name, 'doc.pdf');
    assert.equal(pdf.width, null);
    assert.deepEqual(Object.keys(t.service.urls(pdf)), ['original'], 'no variants for documents');
  } finally {
    t.cleanup();
  }
});

test('upload rejects unknown types, disallowed types, oversized and broken images, leaving no files', async () => {
  const t = await testMediaService({ ALLOWED_TYPES: 'image/png,application/pdf', MAX_UPLOAD_BYTES: '5000', MAX_IMAGE_PIXELS: '100000' });
  try {
    await rejectsWith(t.service.upload(streamOf('<html>'), { apiKeyId: 'k' }), 'UNSUPPORTED_TYPE');
    await rejectsWith(t.service.upload(streamOf(await testImage({ width: 32, height: 32, format: 'jpeg' })), { apiKeyId: 'k' }), 'UNSUPPORTED_TYPE');
    await rejectsWith(t.service.upload(streamOf(Buffer.alloc(6000, 1)), { apiKeyId: 'k' }), 'TOO_LARGE');
    await rejectsWith(t.service.upload(streamOf(''), { apiKeyId: 'k' }), 'EMPTY');
    const bomb = await testImage({ width: 400, height: 400, format: 'png' });
    assert.ok(bomb.length < 5000);
    await rejectsWith(t.service.upload(streamOf(bomb), { apiKeyId: 'k' }), 'INVALID_IMAGE');
    const truncated = (await testImage({ width: 64, height: 64, format: 'png' })).subarray(0, 40);
    await rejectsWith(t.service.upload(streamOf(truncated), { apiKeyId: 'k' }), 'INVALID_IMAGE');
    assert.equal(t.files.stats().files, 0);
    assert.equal((await import('node:fs')).readdirSync(`${t.dir}/tmp`).length, 0, 'no temp leftovers');
    assert.equal((await import('node:fs')).readdirSync(`${t.dir}/objects`).length, 0, 'no objects stored');
  } finally {
    t.cleanup();
  }
});

test('text data types: csv/ndjson only when allowed, declared by extension and actually text', async () => {
  const t = await testMediaService({ ALLOWED_TYPES: 'image/png,text/csv,application/x-ndjson' });
  try {
    const csv = await t.service.upload(streamOf('id,name\n1,"Ada, L."\n'), { apiKeyId: 'k', name: 'users.csv' });
    assert.deepEqual([csv.mime, csv.name], ['text/csv', 'users.csv']);
    const nd = await t.service.upload(streamOf('{"a":1}\n{"a":2}\n'), { apiKeyId: 'k', name: 'x.NDJSON' });
    assert.equal(nd.mime, 'application/x-ndjson');
    await rejectsWith(t.service.upload(streamOf('id,name\n'), { apiKeyId: 'k', name: 'users.txt' }), 'UNSUPPORTED_TYPE');
    await rejectsWith(t.service.upload(streamOf('not json\n'), { apiKeyId: 'k', name: 'x.ndjson' }), 'UNSUPPORTED_TYPE');
    await rejectsWith(t.service.upload(streamOf(Buffer.from([0x61, 0x00, 0x62])), { apiKeyId: 'k', name: 'x.csv' }), 'UNSUPPORTED_TYPE');
    await rejectsWith(t.service.upload(streamOf(Buffer.from([0x61, 0xff, 0xfe, 0x62])), { apiKeyId: 'k', name: 'x.csv' }), 'UNSUPPORTED_TYPE');
    const png = await testImage({ width: 8, height: 8, format: 'png' });
    assert.equal((await t.service.upload(streamOf(png), { apiKeyId: 'k', name: 'evil.csv' })).mime, 'image/png', 'magic bytes still win');
  } finally {
    t.cleanup();
  }
  const strict = await testMediaService({ ALLOWED_TYPES: 'image/png' });
  try {
    await rejectsWith(strict.service.upload(streamOf('id\n1\n'), { apiKeyId: 'k', name: 'a.csv' }), 'UNSUPPORTED_TYPE');
  } finally {
    strict.cleanup();
  }
});

test('tickets: constrained single-use upload with release on failure', async () => {
  const t = await testMediaService();
  try {
    assert.throws(() => t.service.createTicket({ apiKeyId: 'k', maxBytes: 999_999_999 }), (e) => e instanceof MediaError && e.code === 'INVALID_ARGUMENT');
    assert.throws(() => t.service.createTicket({ apiKeyId: 'k', allowedTypes: ['text/html'] }), (e) => e instanceof MediaError && e.code === 'INVALID_ARGUMENT');
    const ticket = t.service.createTicket({ apiKeyId: 'k', visibility: 'public', maxBytes: 100_000, allowedTypes: ['image/png'], name: 'avatar' });
    assert.equal(ticket.uploadUrl, `https://media.test.local/v1/uploads/${ticket.token}`);
    assert.deepEqual(ticket.allowedTypes, ['image/png']);

    await rejectsWith(t.service.uploadWithTicket(ticket.token, streamOf(await testImage({ format: 'jpeg' }))), 'UNSUPPORTED_TYPE');
    const f = await t.service.uploadWithTicket(ticket.token, streamOf(await testImage({ format: 'png', width: 50, height: 50 })), {});
    assert.equal(f.api_key_id, 'k');
    assert.equal(f.visibility, 'public');
    assert.equal(f.name, 'avatar.png');
    await rejectsWith(t.service.uploadWithTicket(ticket.token, streamOf(await testImage({ format: 'png' }))), 'INVALID_TICKET');
    await rejectsWith(t.service.uploadWithTicket('nope', streamOf('x')), 'INVALID_TICKET');
    const expiring = t.service.createTicket({ apiKeyId: 'k' });
    t.clock.now += 901_000;
    await rejectsWith(t.service.uploadWithTicket(expiring.token, streamOf('x')), 'INVALID_TICKET');
  } finally {
    t.cleanup();
  }
});

test('variants are generated once and cached; delete, restore and purge remove bytes after grace', async () => {
  const t = await testMediaService({ DELETE_GRACE_DAYS: '1' });
  try {
    const f = await t.service.upload(streamOf(await testImage({ width: 800, height: 600 })), { apiKeyId: 'k', visibility: 'public' });
    const [a, b] = await Promise.all([t.service.resolve(f, 'thumb'), t.service.resolve(f, 'thumb')]);
    assert.deepEqual(a.key, b.key);
    assert.equal(a.mime, 'image/webp');
    const meta = await sharp(/** @type {string} */ (await t.storage.localPath(a.key))).metadata();
    assert.deepEqual([meta.width, meta.height], [200, 200]);
    const orig = await t.service.resolve(f, 'original');
    assert.equal(orig.mime, 'image/jpeg');
    assert.equal(orig.size, f.size);
    await rejectsWith(t.service.resolve(f, 'giant'), 'UNKNOWN_VARIANT');
    const pdf = await t.service.upload(streamOf('%PDF-1.4 x'), { apiKeyId: 'k' });
    await rejectsWith(t.service.resolve(pdf, 'thumb'), 'NOT_AN_IMAGE');

    assert.equal(t.service.list({ apiKeyId: 'k' }, { limit: 10 }).length, 2);
    assert.equal(t.service.update(f.id, { apiKeyId: 'k' }, { visibility: 'private', name: 'renamed.txt' }).name, 'renamed.jpg');
    assert.throws(() => t.service.get(f.id, { apiKeyId: 'other' }), (e) => e instanceof MediaError && e.code === 'NOT_FOUND');
    t.service.delete(f.id, { apiKeyId: 'k' });
    assert.throws(() => t.service.get(f.id), (e) => e instanceof MediaError && e.code === 'NOT_FOUND');
    assert.equal(t.service.restore(f.id, { apiKeyId: 'k' }).id, f.id);
    t.service.delete(f.id, { apiKeyId: 'k' });
    assert.deepEqual(await t.service.purge(), { files: 0, blobs: 0, tickets: 0, uploads: 0, trashReconciled: 0, trashSkipped: 0, trashErrors: 0, quarantine: 0 }, 'inside grace period');
    assert.equal(await t.storage.exists({ kind: 'object', sha256: f.sha256 }), true);
    t.clock.now += 86_400_001;
    assert.deepEqual(await t.service.purge(), { files: 1, blobs: 1, tickets: 0, uploads: 0, trashReconciled: 0, trashSkipped: 0, trashErrors: 0, quarantine: 0 });
    assert.equal(await t.storage.exists({ kind: 'object', sha256: f.sha256 }), false);
    assert.equal(await t.storage.stat(a.key), null, 'variants removed with the blob');
    assert.equal(await t.storage.exists({ kind: 'object', sha256: pdf.sha256 }), true, 'live file untouched');
  } finally {
    t.cleanup();
  }
});

test('sqlite database files: recognised by header, only when allowed, stored with a .sqlite name', async () => {
  const bytes = Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(4080)]);
  const t = await testMediaService({ ALLOWED_TYPES: 'image/png,application/vnd.sqlite3' });
  try {
    const f = await t.service.upload(streamOf(bytes), { apiKeyId: 'k', name: 'queue-2026.db' });
    assert.deepEqual([f.mime, f.name], ['application/vnd.sqlite3', 'queue-2026.sqlite']);
  } finally {
    t.cleanup();
  }
  const strict = await testMediaService({ ALLOWED_TYPES: 'image/png' });
  try {
    await rejectsWith(strict.service.upload(streamOf(bytes), { apiKeyId: 'k', name: 'x.db' }), 'UNSUPPORTED_TYPE');
  } finally {
    strict.cleanup();
  }
});

test('XLSX packages: recognised by the first OOXML entry of the ZIP, only when allowed, served as attachments', async () => {
  const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const name = '[Content_Types].xml';
  const header = Buffer.alloc(30 + name.length); header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(name.length, 26); header.write(name, 30, 'latin1');
  const xlsx = Buffer.concat([header, Buffer.alloc(200)]);
  const t = await testMediaService({ ALLOWED_TYPES: `image/png,${XLSX}` });
  try {
    const f = await t.service.upload(streamOf(xlsx), { apiKeyId: 'k', name: 'report.bin' });
    assert.deepEqual([f.mime, f.name], [XLSX, 'report.xlsx']);
  } finally {
    t.cleanup();
  }
  const strict = await testMediaService({ ALLOWED_TYPES: 'image/png' });
  try {
    await rejectsWith(strict.service.upload(streamOf(xlsx), { apiKeyId: 'k', name: 'report.xlsx' }), 'UNSUPPORTED_TYPE');
  } finally {
    strict.cleanup();
  }
});

test('archive and encrypted backup files: recognised by their leading bytes, only when allowed', async () => {
  const gz = Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08, 0x00]), Buffer.alloc(100)]);
  const enc = Buffer.concat([Buffer.from('ATCBK1\n', 'latin1'), Buffer.alloc(100)]);
  const t = await testMediaService({ ALLOWED_TYPES: 'image/png,application/gzip,application/vnd.atc-backup' });
  try {
    const a = await t.service.upload(streamOf(gz), { apiKeyId: 'k', name: 'keys.tar.gz' });
    const b = await t.service.upload(streamOf(enc), { apiKeyId: 'k', name: 'app.db.enc' });
    assert.deepEqual([a.mime, a.name, b.mime, b.name], ['application/gzip', 'keys.tar.gz', 'application/vnd.atc-backup', 'app.db.atcbk']);
  } finally {
    t.cleanup();
  }
  const strict = await testMediaService({ ALLOWED_TYPES: 'image/png' });
  try {
    await rejectsWith(strict.service.upload(streamOf(gz), { apiKeyId: 'k', name: 'x.gz' }), 'UNSUPPORTED_TYPE');
    await rejectsWith(strict.service.upload(streamOf(enc), { apiKeyId: 'k', name: 'x.enc' }), 'UNSUPPORTED_TYPE');
  } finally {
    strict.cleanup();
  }
});

test('per-key upload limits: a key may have its own limit above or below MAX_UPLOAD_BYTES', async () => {
  const t = await testMediaService({ MAX_UPLOAD_BYTES: '2048' });
  try {
    t.service.options.keyMaxUploadBytes = { big: 8192, small: 1500 };
    assert.equal(t.service.limitFor('big'), 8192);
    assert.equal(t.service.limitFor('other'), 2048);
    await rejectsWith(t.service.upload(streamOf(Buffer.alloc(4000)), { apiKeyId: 'other', name: 'a.bin' }), 'TOO_LARGE');
    await rejectsWith(t.service.upload(streamOf(Buffer.alloc(2000)), { apiKeyId: 'small', name: 'a.bin' }), 'TOO_LARGE');
    assert.throws(() => t.service.createTicket({ apiKeyId: 'small', maxBytes: 1600 }), /maxBytes must be 1\.\.1500/);
    assert.equal(t.service.createTicket({ apiKeyId: 'big', maxBytes: 8000 }).maxBytes, 8000);
  } finally {
    t.cleanup();
  }
});

test('storage quota: a key may own at most its quota; the upload that would cross it is refused, other keys are unaffected; deleting frees room', async () => {
  const t = await testMediaService({ ALLOWED_TYPES: 'text/csv', KEY_QUOTA_BYTES: 'test:4096' });
  try {
    const csv = (/** @type {number} */ n) => Buffer.from(`a,b\n${'x'.repeat(n)}\n`);
    const one = await t.service.upload(streamOf(csv(2_000)), { apiKeyId: 'test', name: 'one.csv' });
    assert.deepEqual([t.service.usage({ apiKeyId: 'test' }).usedBytes, t.service.usage({ apiKeyId: 'test' }).quotaBytes], [one.size, 4096]);
    await rejectsWith(t.service.upload(streamOf(csv(3_000)), { apiKeyId: 'test', name: 'two.csv' }), 'QUOTA_EXCEEDED');
    await t.service.upload(streamOf(csv(1_000)), { apiKeyId: 'test', name: 'two.csv' });
    await rejectsWith(t.service.upload(streamOf(csv(1_100)), { apiKeyId: 'test', name: 'three.csv' }), 'QUOTA_EXCEEDED');
    assert.equal(t.service.usage({ apiKeyId: 'other' }).quotaBytes, null, 'a key without a quota is unlimited');
    await t.service.upload(streamOf(csv(3_000)), { apiKeyId: 'other', name: 'other.csv' });
    t.service.delete(one.id, { apiKeyId: 'test' });
    await t.service.upload(streamOf(csv(1_100)), { apiKeyId: 'test', name: 'three.csv' });
    assert.equal(t.service.createTicket({ apiKeyId: 'test' }).maxBytes > 0, true, 'room left: a ticket is issued');
    await t.service.upload(streamOf(csv(4096 - t.service.usage({ apiKeyId: 'test' }).usedBytes - 5)), { apiKeyId: 'test', name: 'fill.csv' }); // exactly up to the quota (csv(n) is n + 5 bytes)
    assert.equal(t.service.usage({ apiKeyId: 'test' }).usedBytes, 4096);
    assert.throws(() => t.service.createTicket({ apiKeyId: 'test' }), (e) => e instanceof MediaError && e.code === 'QUOTA_EXCEEDED', 'quota used up: no ticket, so the browser does not upload into a 507');
  } finally {
    t.cleanup();
  }
  const dflt = await testMediaService({ ALLOWED_TYPES: 'text/csv', DEFAULT_QUOTA_BYTES: '1024' });
  try {
    assert.equal(dflt.service.quotaFor('anyone'), 1024);
    await rejectsWith(dflt.service.upload(streamOf(Buffer.from(`a,b\n${'x'.repeat(2_000)}\n`)), { apiKeyId: 'test', name: 'big.csv' }), 'QUOTA_EXCEEDED');
  } finally {
    dflt.cleanup();
  }
});

test('free space guard: uploads are refused while the volume has less than MIN_FREE_BYTES', async () => {
  const t = await testMediaService({ ALLOWED_TYPES: 'text/csv', MIN_FREE_BYTES: '1099511627776000' }); // an exabyte-scale threshold no disk meets
  try {
    await rejectsWith(t.service.upload(streamOf(Buffer.from('a,b\n1,2\n')), { apiKeyId: 'test', name: 'x.csv' }), 'STORAGE_FULL');
    assert.equal(typeof (await t.storage.freeBytes()), 'number');
  } finally {
    t.cleanup();
  }
});

test('a changed preset or quality: the image is made again, the old version is removed and the ETag differs', async () => {
  const t = await testMediaService();
  try {
    const f = await t.service.upload(streamOf(await testImage()), { apiKeyId: 'test' });
    const before = await t.service.resolve(f, 'thumb');
    t.service.variants.set('thumb', { name: 'thumb', width: 64, height: 64, fit: 'cover' });
    const after = await t.service.resolve(f, 'thumb');
    assert.notDeepEqual(after.key, before.key);
    assert.equal((await t.service.images.inspect(/** @type {string} */ (await t.storage.localPath(after.key)))).width, 64);
    assert.equal(await t.storage.stat(before.key), null, 'the old version is gone');
    await t.service.resolve(f, 'small');
    assert.ok(await t.storage.stat(after.key), 'another preset is left alone');
    t.service.images.quality = 40;
    assert.notDeepEqual((await t.service.resolve(f, 'thumb')).key, after.key);
  } finally { t.cleanup(); }
});

test('the unfiltered admin list is read from an index without sorting', async () => {
  const t = await testMediaService();
  try {
    t.files.list({ limit: 10 });
    const [sql] = [...t.files.listCache.keys()];
    const plan = t.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(1, 1, 'x', 10).map((/** @type {any} */ r) => r.detail).join('\n');
    assert.match(plan, /files_live/);
    assert.doesNotMatch(plan, /TEMP B-TREE/);
  } finally { t.cleanup(); }
});

test('maintenance keeps quarantined uploads for QUARANTINE_DAYS, whoever builds the service from the configuration', async () => {
  const scanner = { scan: async () => ({ clean: false, signature: 'Test' }) };
  const t = await testMediaService({ QUARANTINE_DAYS: '365', ALLOWED_TYPES: 'text/csv' }, { scanner });
  try {
    await assert.rejects(t.service.upload(streamOf('a,b\n1,2\n'), { apiKeyId: 'k', name: 'v.csv', visibility: 'private' }), (/** @type {any} */ e) => e.code === 'INFECTED');
    const fromOutside = new MediaService({ files: t.files, tickets: t.tickets, storage: t.storage, images: t.service.images, signer: t.service.signer, log: t.service.log, options: MediaService.optionsOf(t.config), now: () => t.clock.now });
    t.clock.now += 60 * 86_400_000;
    assert.equal((await fromOutside.purge()).quarantine, 0);
    t.clock.now += 306 * 86_400_000;
    assert.equal((await fromOutside.purge()).quarantine, 1);
  } finally { t.cleanup(); }
});
