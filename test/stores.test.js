import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FileStore } from '../src/store/file-store.js';
import { TicketStore } from '../src/store/ticket-store.js';
import { testDb } from './helpers.js';

const blob = (/** @type {string} */ sha, size = 10) => ({ sha256: sha, size, mime: 'image/png', width: 1, height: 1 });
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

test('FileStore shares blobs between files, soft-deletes, purges and reports orphans', () => {
  const files = new FileStore(testDb());
  const f1 = files.createFile({ apiKeyId: 'k', blob: blob(SHA_A), name: 'a.png', visibility: 'public' }, 1000);
  const f2 = files.createFile({ apiKeyId: 'k', blob: blob(SHA_A), name: 'copy.png', visibility: 'private' }, 2000);
  const f3 = files.createFile({ apiKeyId: 'other', blob: blob(SHA_B, 20), name: 'b.png', visibility: 'public' }, 3000);
  assert.equal(f1.sha256, SHA_A);
  assert.equal(f1.mime, 'image/png');
  assert.deepEqual({ ...files.stats() }, { files: 3, blobs: 2, bytes: 30 });
  assert.deepEqual(files.list({ apiKeyId: 'k', limit: 10 }).map((f) => f.id), [f2.id, f1.id]);
  assert.deepEqual(files.list({ apiKeyId: 'k', limit: 10, before: { createdAt: f2.created_at, id: f2.id } }).map((f) => f.id), [f1.id]);

  assert.equal(files.update(f1.id, { apiKeyId: 'k' }, { visibility: 'private', name: 'renamed.png' }), true);
  assert.equal(files.byId(f1.id)?.visibility, 'private');
  assert.equal(files.byId(f1.id)?.name, 'renamed.png');
  assert.equal(files.update(f1.id, { apiKeyId: 'other' }, { visibility: 'public' }), false, 'owner scoped');

  assert.equal(files.softDelete(f1.id, { apiKeyId: 'other' }, 5000), false);
  assert.equal(files.softDelete(f1.id, { apiKeyId: 'k' }, 5000), true);
  assert.equal(files.softDelete(f1.id, { apiKeyId: 'k' }, 5000), false);
  assert.equal(files.byId(f1.id)?.deleted_at, 5000);
  assert.equal(files.list({ apiKeyId: 'k', limit: 10 }).length, 1);
  assert.equal(files.restore(f1.id, { apiKeyId: 'k' }), true);
  assert.equal(files.softDelete(f1.id, { apiKeyId: 'k' }, 5000), true);

  assert.equal(files.purgeExpiredFiles(5000), 0, 'not strictly before');
  assert.equal(files.purgeExpiredFiles(5001), 1, 'blob still referenced by f2');
  assert.equal(files.byId(f1.id), undefined);
  files.markOrphanBlobs();
  assert.deepEqual(files.finalizeOrphanBlobs(), [], 'blob still referenced by f2, never marked orphan');
  files.softDelete(f2.id, { apiKeyId: 'k' }, 6000);
  files.softDelete(f3.id, { apiKeyId: 'other' }, 6000);
  assert.equal(files.purgeExpiredFiles(7000), 2);
  files.markOrphanBlobs();
  assert.deepEqual(files.finalizeOrphanBlobs().sort(), [SHA_A, SHA_B]);
  assert.equal(files.blob(SHA_A), undefined);
  assert.deepEqual({ ...files.stats() }, { files: 0, blobs: 0, bytes: 0 });
});

test('FileStore: markOrphanBlobs/finalizeOrphanBlobs — reclaim (a fresh createFile for the same sha) clears the mark, finalize then leaves that row alone', () => {
  const files = new FileStore(testDb());
  const f = files.createFile({ apiKeyId: 'k', blob: blob(SHA_A), name: 'a.png', visibility: 'public' }, 1000);
  files.softDelete(f.id, { apiKeyId: 'k' }, 2000);
  assert.equal(files.purgeExpiredFiles(2001), 1, 'file gone, blob now orphaned');
  files.markOrphanBlobs();
  assert.equal(files.blob(SHA_A)?.delete_token != null, true, 'marked');

  // A concurrent upload references the same content again before finalize runs.
  files.createFile({ apiKeyId: 'k', blob: blob(SHA_A), name: 'again.png', visibility: 'public' }, 3000);
  assert.equal(files.blob(SHA_A)?.delete_token, null, 'reclaimed: the blob upsert cleared the mark');

  assert.deepEqual(files.finalizeOrphanBlobs(), [], 'CAS sees the cleared mark, refuses to delete a live row');
  assert.ok(files.blob(SHA_A), 'row survives');
});

test('FileStore: finalizeOrphanBlobs is idempotent and picks up a mark left by an earlier, crashed pass', () => {
  const files = new FileStore(testDb());
  const f = files.createFile({ apiKeyId: 'k', blob: blob(SHA_A), name: 'a.png', visibility: 'public' }, 1000);
  files.softDelete(f.id, { apiKeyId: 'k' }, 2000);
  files.purgeExpiredFiles(2001);
  files.markOrphanBlobs(); // simulates a pass that marked, then "crashed" before ever finalizing
  assert.deepEqual(files.finalizeOrphanBlobs(), [SHA_A], 'a later pass finalizes the leftover mark');
  assert.deepEqual(files.finalizeOrphanBlobs(), [], 'already gone: calling again is a safe no-op');
});

test('FileStore: tags are stored sorted, replaced as a set, searchable, and removed with the file; name_norm follows renames', () => {
  const files = new FileStore(testDb());
  const f = files.createFile({ apiKeyId: 'k', blob: blob(SHA_A), name: 'Quarterly Report.pdf', visibility: 'private', tags: ['q1', 'finance'] }, 1000);
  assert.deepEqual(JSON.parse(f.tags_json), ['finance', 'q1']);
  assert.deepEqual(files.list({ apiKeyId: 'k', limit: 10, tag: 'q1' }).map((x) => x.id), [f.id]);
  assert.deepEqual(files.list({ apiKeyId: 'k', limit: 10, q: 'report' }).map((x) => x.id), [f.id]);
  assert.deepEqual(files.list({ apiKeyId: 'k', limit: 10, q: 'report', tag: 'nope' }), []);
  assert.deepEqual(files.list({ apiKeyId: null, limit: 10, mime: 'image/png', sha256: SHA_A }).map((x) => x.id), [f.id]);
  assert.equal(files.update(f.id, { apiKeyId: 'k' }, { tags: ['archive'], name: 'Old Report.pdf' }), true);
  assert.deepEqual(JSON.parse(files.byId(f.id)?.tags_json ?? ''), ['archive']);
  assert.deepEqual(files.list({ apiKeyId: 'k', limit: 10, q: 'old rep' }).length, 1);
  assert.deepEqual(files.list({ apiKeyId: 'k', limit: 10, q: 'quarterly' }), []);
  assert.equal(files.update(f.id, { apiKeyId: 'other' }, { tags: ['x'] }), false, 'owner scoped');
  assert.deepEqual(JSON.parse(files.byId(f.id)?.tags_json ?? ''), ['archive']);
  assert.equal(files.hardDelete(f.id, 2000)?.id, f.id);
  assert.equal(files.byId(f.id), undefined);
  assert.equal(files.hardDelete(f.id), undefined);
  assert.equal(Number(/** @type {any} */ (files.db.prepare('SELECT COUNT(*) AS n FROM file_tags').get()).n), 0, 'no orphan tag rows');
  files.markOrphanBlobs(SHA_A);
  assert.deepEqual(files.finalizeOrphanBlobs(SHA_A), [SHA_A], 'the scoped two-phase protocol frees the blob');
});

test('TicketStore: a chunked session stores its plan and chunks, lists expired sessions, and drops chunk rows with the ticket', () => {
  const tickets = new TicketStore(testDb());
  const { token } = tickets.create({ apiKeyId: 'k', visibility: 'private', maxBytes: 300, allowedTypes: null, name: 'big.bin', ttlMs: 1000, totalBytes: 300, chunkSize: 100, tags: ['t'] }, 0);
  const hash = TicketStore.hash(token);
  const live = tickets.live(token, 10);
  assert.deepEqual([live?.total_bytes, live?.chunk_size, live?.tags], [300, 100, '["t"]']);
  assert.equal(tickets.live(token, 1000), undefined, 'expired at boundary');
  tickets.chunkReceived(hash, { idx: 2, size: 100, sha256: 'c'.repeat(64) }, 5);
  tickets.chunkReceived(hash, { idx: 0, size: 100, sha256: 'a'.repeat(64) }, 6);
  tickets.chunkReceived(hash, { idx: 0, size: 100, sha256: 'b'.repeat(64) }, 7);
  assert.deepEqual(tickets.chunks(hash).map((c) => [c.idx, c.sha256[0]]), [[0, 'b'], [2, 'c']], 'ordered by index, a re-sent index replaced');
  assert.equal(tickets.openChunked(10), 1);
  assert.deepEqual(tickets.expiredChunked(999), []);
  assert.deepEqual(tickets.expiredChunked(1001), [hash]);
  assert.equal(tickets.purge(1001), 1);
  assert.deepEqual(tickets.chunks(hash), [], 'chunk rows went with the ticket');
  const again = tickets.create({ apiKeyId: 'k', visibility: 'private', maxBytes: 300, allowedTypes: null, name: null, ttlMs: 1000, totalBytes: 300, chunkSize: 100 }, 0);
  tickets.chunkReceived(TicketStore.hash(again.token), { idx: 0, size: 100, sha256: 'a'.repeat(64) }, 1);
  assert.equal(tickets.remove(TicketStore.hash(again.token)), true, 'abort');
  assert.equal(tickets.live(again.token, 1), undefined);
  assert.equal(tickets.openChunked(1), 0);
});

test('TicketStore claims once, can release on failure and purges expired', () => {
  const tickets = new TicketStore(testDb());
  const { token, expiresAt } = tickets.create({ apiKeyId: 'k', visibility: 'private', maxBytes: 100, allowedTypes: ['image/png'], name: null, ttlMs: 1000 }, 0);
  assert.equal(expiresAt, 1000);
  assert.equal(TicketStore.looksValid(token), true);
  assert.equal(tickets.claim(token, 1000), undefined, 'expired at boundary');
  const t = tickets.claim(token, 10);
  assert.equal(t?.api_key_id, 'k');
  assert.deepEqual(JSON.parse(t?.allowed_types ?? ''), ['image/png']);
  assert.equal(tickets.claim(token, 10), undefined, 'single use');
  tickets.release(token);
  assert.ok(tickets.claim(token, 20), 'usable again after release');
  tickets.complete(token, 'file-1');
  tickets.release(token);
  assert.equal(tickets.claim(token, 30), undefined, 'completed tickets cannot be released');
  assert.equal(tickets.claim('garbage', 0), undefined);
  assert.equal(tickets.purge(999), 0);
  assert.equal(tickets.purge(1001), 1);
});
