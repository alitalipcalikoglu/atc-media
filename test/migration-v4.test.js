import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Database } from '../src/db.js';
import { FileStore } from '../src/store/file-store.js';

/** A database at schema version 3 with the rows a v1.36 install would have. */
class V3Database extends Database {
  static MIGRATIONS = Database.MIGRATIONS.slice(0, 3);
}

test('migration 4: the search column, tags, chunk and outbox tables and their indexes exist on a fresh database', () => {
  const v3 = new V3Database(':memory:');
  assert.equal(v3.schemaVersion, 3);
  v3.close();

  const fresh = new Database(':memory:');
  assert.equal(fresh.schemaVersion, 4);
  const columns = (/** @type {string} */ table) => /** @type {{ name: string }[]} */ (fresh.prepare(`PRAGMA table_info(${table})`).all()).map((c) => c.name);
  assert.ok(columns('files').includes('name_norm'));
  assert.deepEqual(columns('upload_tickets').slice(-3), ['total_bytes', 'chunk_size', 'tags']);
  assert.deepEqual(columns('upload_chunks'), ['token_hash', 'idx', 'size', 'sha256', 'created_at']);
  assert.deepEqual(columns('file_tags'), ['file_id', 'tag']);
  assert.deepEqual(columns('outbox'), ['seq', 'type', 'data', 'created_at', 'next_at', 'attempts', 'sent_at', 'last_error']);
  const indexes = /** @type {{ name: string }[]} */ (fresh.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()).map((i) => i.name);
  for (const name of ['files_name_norm', 'blobs_mime', 'file_tags_tag', 'outbox_due']) assert.ok(indexes.includes(name), name);
  fresh.close();
});

test('migration 4 on a populated v3 database: name_norm is the lower-cased name and search finds the old rows', () => {
  // Build v3 content in a file-backed database so a second open can migrate it forward.
  const dir = mkdtempSync(join(tmpdir(), 'media-mig-'));
  try {
    const path = `${dir}/media.db`;
    const v3 = new V3Database(path);
    v3.prepare("INSERT INTO blobs (sha256, size, mime, created_at) VALUES (?, 10, 'image/png', 1)").run('a'.repeat(64));
    v3.prepare("INSERT INTO files (id, api_key_id, blob_sha256, name, visibility, created_at) VALUES ('fil_000001aaaaaaaaaaaaaaaa', 'k', ?, 'Hero Banner.png', 'public', 1)").run('a'.repeat(64));
    v3.close();
    const db = new Database(path);
    assert.equal(db.schemaVersion, 4);
    assert.equal(/** @type {any} */ (db.prepare("SELECT name_norm FROM files WHERE id = 'fil_000001aaaaaaaaaaaaaaaa'").get()).name_norm, 'hero banner.png');
    const files = new FileStore(db);
    assert.deepEqual(files.list({ apiKeyId: 'k', limit: 10, q: 'BANNER' }).map((f) => [f.id, JSON.parse(f.tags_json)]), [['fil_000001aaaaaaaaaaaaaaaa', []]]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
