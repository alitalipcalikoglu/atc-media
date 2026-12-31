import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs, { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { mock, test } from 'node:test';
import { MediaError } from '../src/domain/errors.js';
import { TicketStore } from '../src/store/ticket-store.js';
import { streamOf, testMediaService } from './helpers.js';

const CHUNK = 65_536;
const sha = (/** @type {Buffer} */ b) => createHash('sha256').update(b).digest('hex');
/** A valid upload of exactly `size` bytes, different every time. @param {number} size */
const pdf = (size) => Buffer.concat([Buffer.from('%PDF-1.4 '), randomBytes(size - 9)]);
/** @param {Buffer} bytes */
const split = (bytes) => Array.from({ length: Math.ceil(bytes.length / CHUNK) }, (_, i) => bytes.subarray(i * CHUNK, (i + 1) * CHUNK));
const code = (/** @type {string} */ c) => (/** @type {any} */ e) => e instanceof MediaError && e.code === c;
const outcome = (/** @type {Promise<unknown>} */ p) => p.then(() => 'ok', (e) => e.code);
/** Every file below a folder. @param {string} dir */
const filesIn = (dir) => { try { return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length; } catch { return 0; } };

test('a chunk that arrives damaged or cut short leaves the stored one and the session as they were', async () => {
  const t = await testMediaService({ MAX_CHUNK_BYTES: String(CHUNK) });
  try {
    const bytes = pdf(CHUNK * 2 + 100);
    const parts = split(bytes);
    const { token } = t.service.createTicket({ apiKeyId: 'test', totalBytes: bytes.length, chunkSize: CHUNK });
    for (const [i, p] of parts.entries()) await t.service.putChunk(token, i, streamOf(p), { sha256: sha(p) });
    const bad = Buffer.from(parts[1]);
    bad[5] ^= 0xff;
    await assert.rejects(t.service.putChunk(token, 1, streamOf(bad), { sha256: sha(parts[1]) }), code('CHUNK_CHECKSUM_MISMATCH'));
    await assert.rejects(t.service.putChunk(token, 1, streamOf(parts[1].subarray(0, 10))), code('CHUNK_SIZE_MISMATCH'));
    await assert.rejects(t.service.putChunk(token, 0, streamOf(Buffer.concat([parts[0], Buffer.from('x')]))), code('CHUNK_SIZE_MISMATCH'));
    const cut = Readable.from((async function* () { yield parts[1].subarray(0, 10); throw new Error('connection lost'); })());
    await assert.rejects(t.service.putChunk(token, 1, cut), code('STREAM_ERROR'));
    assert.deepEqual(t.service.uploadStatus(token).received, [0, 1, 2]);
    assert.equal(filesIn(join(t.dir, 'uploads')), 3, 'no partial file stays');
    const record = await t.service.completeUpload(token);
    assert.equal(record.sha256, sha(bytes));
  } finally { t.cleanup(); }
});

test('complete: a chunk damaged or lost on disk is named and can be sent again; nothing wrong is ever stored', async () => {
  const t = await testMediaService({ MAX_CHUNK_BYTES: String(CHUNK) });
  try {
    const bytes = pdf(CHUNK * 2 + 100);
    const parts = split(bytes);
    const { token } = t.service.createTicket({ apiKeyId: 'test', totalBytes: bytes.length, chunkSize: CHUNK });
    for (const [i, p] of parts.entries()) await t.service.putChunk(token, i, streamOf(p));
    const dir = join(t.dir, 'uploads', TicketStore.hash(token));
    for (const damage of [() => writeFileSync(join(dir, '1'), randomBytes(CHUNK)), () => fs.rmSync(join(dir, '1'))]) {
      damage();
      await assert.rejects(t.service.completeUpload(token), (/** @type {any} */ e) => e.code === 'UPLOAD_INCOMPLETE' && assert.deepEqual(e.details.missing, [1]) === undefined);
      assert.deepEqual(t.service.uploadStatus(token).received, [0, 2]);
      assert.equal(t.files.usedBytes({ apiKeyId: 'test' }), 0);
      await t.service.putChunk(token, 1, streamOf(parts[1]));
    }
    assert.equal((await t.service.completeUpload(token)).sha256, sha(bytes));
  } finally { t.cleanup(); }
});

test('quota: of several concurrent uploads only those that fit together are stored, and a refused one leaves no object', async () => {
  const t = await testMediaService({ KEY_QUOTA_BYTES: 'other:200000' });
  try {
    const results = await Promise.all(Array.from({ length: 6 }, () => outcome(t.service.upload(streamOf(pdf(60_000)), { apiKeyId: 'other' }))));
    assert.deepEqual([results.filter((r) => r === 'ok').length, results.filter((r) => r === 'QUOTA_EXCEEDED').length], [3, 3]);
    assert.equal(t.files.usedBytes({ apiKeyId: 'other' }), 180_000);
    assert.equal(filesIn(join(t.dir, 'objects')), 3);
    assert.equal(await outcome(t.service.upload(streamOf(pdf(20_000)), { apiKeyId: 'other' })), 'ok', 'refused uploads hold nothing back');
  } finally { t.cleanup(); }
});

test('quota: staged chunks count, also those arriving at the same time; replacing one needs nothing more, aborting frees them', async () => {
  const t = await testMediaService({ KEY_QUOTA_BYTES: 'other:200000', MAX_CHUNK_BYTES: String(CHUNK) });
  try {
    const sessions = [0, 1, 2].map(() => t.service.createTicket({ apiKeyId: 'other', totalBytes: 150_000, chunkSize: CHUNK }).token);
    const part = randomBytes(CHUNK);
    const results = await Promise.all(sessions.flatMap((s) => [0, 1].map((i) => outcome(t.service.putChunk(s, i, streamOf(part))))));
    assert.deepEqual([results.filter((r) => r === 'ok').length, results.filter((r) => r === 'QUOTA_EXCEEDED').length], [3, 3]);
    assert.equal(filesIn(join(t.dir, 'uploads')), 3);
    assert.equal(await outcome(t.service.putChunk(sessions[0], 0, streamOf(part))), 'ok', 'the same chunk again');
    assert.equal(await outcome(t.service.putChunk(sessions[2], 0, streamOf(part))), 'QUOTA_EXCEEDED');
    await t.service.abortUpload(sessions[0]);
    assert.equal(await outcome(t.service.putChunk(sessions[2], 0, streamOf(part))), 'ok');
  } finally { t.cleanup(); }
});

test('free space: chunks and assembly are refused before they would leave less than MIN_FREE_BYTES', async () => {
  const t = await testMediaService({ MIN_FREE_BYTES: '1000000', MAX_CHUNK_BYTES: String(CHUNK) });
  try {
    const bytes = pdf(CHUNK * 2);
    const { token } = t.service.createTicket({ apiKeyId: 'test', totalBytes: bytes.length, chunkSize: CHUNK });
    let free = 1_000_000 + CHUNK;
    t.storage.freeBytes = async () => free;
    const [a, b] = split(bytes);
    assert.equal(await outcome(t.service.putChunk(token, 0, streamOf(a))), 'ok');
    free -= 1;
    assert.equal(await outcome(t.service.putChunk(token, 1, streamOf(b))), 'STORAGE_FULL');
    free += CHUNK;
    assert.equal(await outcome(t.service.putChunk(token, 1, streamOf(b))), 'ok');
    assert.equal(await outcome(t.service.completeUpload(token)), 'STORAGE_FULL', 'the assembled file needs its whole size again');
    free += CHUNK;
    assert.equal(await outcome(t.service.completeUpload(token)), 'ok');
  } finally { t.cleanup(); }
});

test('durability: content and directory entries are flushed before the file is recorded, for an object that exists already too', async () => {
  const t = await testMediaService();
  const flushed = mock.method(fs, 'fsync');
  try {
    /** @type {string[]} */ let dirs = [];
    const sync = t.storage.syncDir?.bind(t.storage);
    t.storage.syncDir = async (dir) => { assert.equal(t.files.usedBytes({ apiKeyId: 'test' }), used, 'not recorded yet'); dirs.push(dir); await sync(dir); };
    const bytes = pdf(5000);
    let used = 0;
    for (const _ of [1, 2]) {
      dirs = [];
      const before = flushed.mock.callCount();
      const r = await t.service.upload(streamOf(bytes), { apiKeyId: 'test' });
      used = t.files.usedBytes({ apiKeyId: 'test' });
      assert.ok(flushed.mock.callCount() > before, 'the content');
      assert.ok(dirs.some((d) => readdirSync(d).includes(r.sha256)) && dirs.includes(join(t.dir, 'objects')), dirs.join());
    }
  } finally { flushed.mock.restore(); t.cleanup(); }
});

test('a crash during an upload or complete: the ticket works again after the start, and a recorded file has always used its ticket up', async () => {
  const t = await testMediaService({ MAX_CHUNK_BYTES: String(CHUNK) });
  try {
    const bytes = pdf(CHUNK + 5);
    const { token } = t.service.createTicket({ apiKeyId: 'test', totalBytes: bytes.length, chunkSize: CHUNK });
    for (const [i, p] of split(bytes).entries()) await t.service.putChunk(token, i, streamOf(p));
    t.tickets.claim(token, t.clock.now); // the process dies here
    assert.throws(() => t.service.uploadStatus(token), code('INVALID_TICKET'));
    assert.deepEqual(t.service.recover(), { tickets: 1 });
    // The file row and the use of the ticket are one transaction: when marking the ticket fails, there is no file.
    const complete = t.tickets.complete.bind(t.tickets);
    t.tickets.complete = () => { throw new Error('disk I/O error'); };
    await assert.rejects(t.service.completeUpload(token), /disk I\/O error/);
    assert.equal(t.files.usedBytes({ apiKeyId: 'test' }), 0);
    t.tickets.complete = complete;
    // Leftover chunk files do not turn a stored file into an error the client would retry.
    t.storage.discardChunks = async () => { throw new Error('EIO'); };
    assert.equal((await t.service.completeUpload(token)).sha256, sha(bytes));
    assert.equal(t.service.recover().tickets, 0, 'a used ticket stays used');
    await assert.rejects(t.service.completeUpload(token), code('INVALID_TICKET'));
    assert.equal(t.tickets.stagedBytes({ apiKeyId: 'test' }), 0);
  } finally { t.cleanup(); }
});

test('maintenance leaves the session of a running complete alone, even past its expiry', async () => {
  const t = await testMediaService({ MAX_CHUNK_BYTES: String(CHUNK), UPLOAD_TTL_MINUTES: '5' });
  try {
    const bytes = pdf(CHUNK + 5);
    const { token } = t.service.createTicket({ apiKeyId: 'test', totalBytes: bytes.length, chunkSize: CHUNK });
    for (const [i, p] of split(bytes).entries()) await t.service.putChunk(token, i, streamOf(p));
    const assemble = t.storage.assembleChunks.bind(t.storage);
    t.storage.assembleChunks = (/** @type {any[]} */ ...args) => Readable.from((async function* () {
      t.clock.now += 6 * 60_000;
      await t.service.purge();
      yield* /** @type {any} */ (assemble)(...args);
    })());
    assert.equal((await t.service.completeUpload(token)).sha256, sha(bytes));
    t.clock.now += 1;
    assert.equal((await t.service.purge()).tickets, 1, 'removed once it is done');
  } finally { t.cleanup(); }
});

test('a chunk still on its way when its session is aborted or completed leaves no files behind', async () => {
  const t = await testMediaService({ MAX_CHUNK_BYTES: String(CHUNK) });
  try {
    for (const end of ['abort', 'complete']) {
      const bytes = pdf(CHUNK + 5);
      const { token } = t.service.createTicket({ apiKeyId: 'test', totalBytes: bytes.length, chunkSize: CHUNK });
      const [a, b] = split(bytes);
      if (end === 'complete') { await t.service.putChunk(token, 0, streamOf(a)); await t.service.putChunk(token, 1, streamOf(b)); }
      const late = Readable.from((async function* () { yield a.subarray(0, 10); await (end === 'abort' ? t.service.abortUpload(token) : t.service.completeUpload(token)); yield a.subarray(10); })());
      await assert.rejects(t.service.putChunk(token, 0, late), (/** @type {any} */ e) => ['INVALID_TICKET', 'STREAM_ERROR'].includes(e.code));
      assert.equal(filesIn(join(t.dir, 'uploads')), 0, end);
      assert.equal(t.tickets.stagedBytes({ apiKeyId: 'test' }), 0);
    }
  } finally { t.cleanup(); }
});

/** @param {string} dir */
const tmpBytes = (dir) => readdirSync(join(dir, 'tmp')).reduce((sum, n) => sum + statSync(join(dir, 'tmp', n)).size, 0);
const settle = () => new Promise((r) => setTimeout(r, 50));

test('uploads that stay open share the quota: their temporary files together never pass it, and a finished one frees its room', async () => {
  const t = await testMediaService({ DEFAULT_QUOTA_BYTES: '100000', ALLOWED_TYPES: 'text/csv' });
  try {
    const open = Array.from({ length: 20 }, () => new PassThrough());
    const results = open.map((s) => outcome(t.service.upload(s, { apiKeyId: 'test', name: 'x.csv' })));
    for (let round = 0; round < 9; round++) { for (const s of open) if (!s.destroyed) s.write(`${'a'.repeat(9_999)}\n`); await settle(); }
    assert.ok(tmpBytes(t.dir) <= 100_000, `${tmpBytes(t.dir)} bytes`);
    assert.equal(await outcome(t.service.upload(streamOf(Buffer.alloc(100_000, 'b')), { apiKeyId: 'test', name: 'y.csv' })), 'QUOTA_EXCEEDED');
    assert.equal(await outcome(t.service.upload(streamOf(Buffer.alloc(90_000, 'b')), { apiKeyId: 'other', name: 'y.csv' })), 'ok', 'another owner has its own');
    for (const s of open) if (!s.destroyed) s.end();
    const done = await Promise.all(results);
    assert.ok(done.includes('ok') && done.includes('QUOTA_EXCEEDED'), done.join());
    assert.ok(t.files.usedBytes({ apiKeyId: 'test' }) <= 100_000);
    assert.equal(tmpBytes(t.dir), 0);
    assert.deepEqual([t.service.incoming.total, t.service.unwritten.total, t.service.committing.total], [0, 0, 0], 'nothing stays held');
  } finally { t.cleanup(); }
});

test('free space: running uploads count with what they announced, or with what they are about to write', async () => {
  const t = await testMediaService({ MIN_FREE_BYTES: '1000000', ALLOWED_TYPES: 'text/csv', MAX_UPLOAD_BYTES: '10000000' });
  try {
    const free = 1_000_000 + 3 * 1024 * 1024;
    t.storage.freeBytes = async () => free - tmpBytes(t.dir);
    const first = new PassThrough();
    const running = outcome(t.service.upload(first, { apiKeyId: 'test', name: 'x.csv', expectedBytes: 2 * 1024 * 1024 }));
    await settle();
    const csv = (/** @type {number} */ n) => Buffer.alloc(n, 'a');
    assert.equal(await outcome(t.service.upload(streamOf(csv(10)), { apiKeyId: 'other', name: 'y.csv', expectedBytes: 2 * 1024 * 1024 })), 'STORAGE_FULL');
    assert.equal(await outcome(t.service.upload(streamOf(csv(1.5 * 1024 * 1024)), { apiKeyId: 'other', name: 'y.csv' })), 'STORAGE_FULL', 'refused while it streams when no size was announced');
    first.end(csv(2 * 1024 * 1024));
    assert.equal(await running, 'ok');
    assert.equal(await outcome(t.service.upload(streamOf(csv(1024)), { apiKeyId: 'other', name: 'y.csv', expectedBytes: 1024 })), 'ok');
    assert.equal(t.service.unwritten.total, 0);
  } finally { t.cleanup(); }
});
