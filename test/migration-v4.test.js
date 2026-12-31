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
  assert.equal(fresh.schemaVersion, 9);
  const columns = (/** @type {string} */ table) => /** @type {{ name: string }[]} */ (fresh.prepare(`PRAGMA table_info(${table})`).all()).map((c) => c.name);
  assert.ok(columns('files').includes('name_norm'));
  assert.deepEqual(columns('upload_tickets').slice(-4), ['total_bytes', 'chunk_size', 'tags', 'end_user_id']);
  assert.deepEqual(columns('upload_chunks'), ['token_hash', 'idx', 'size', 'sha256', 'created_at']);
  assert.deepEqual(columns('file_tags'), ['file_id', 'tag']);
  assert.deepEqual(columns('outbox'), ['seq', 'type', 'data', 'created_at', 'next_at', 'attempts', 'sent_at', 'last_error', 'dead_at', 'event_id']);
  const indexes = /** @type {{ name: string }[]} */ (fresh.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()).map((i) => i.name);
  for (const name of ['files_name_norm', 'files_mime', 'file_tags_tag', 'outbox_due', 'outbox_dead', 'outbox_sent', 'upload_tickets_owner']) assert.ok(indexes.includes(name), name);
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
    assert.equal(db.schemaVersion, 9);
    assert.equal(/** @type {any} */ (db.prepare("SELECT name_norm FROM files WHERE id = 'fil_000001aaaaaaaaaaaaaaaa'").get()).name_norm, 'hero banner.png');
    const files = new FileStore(db);
    assert.deepEqual(files.list({ apiKeyId: 'k', limit: 10, q: 'BANNER' }).map((f) => [f.id, JSON.parse(f.tags_json)]), [['fil_000001aaaaaaaaaaaaaaaa', []]]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migration 5: events that had used up their attempts before it are marked dead, others are untouched; migration 8 keeps their keys', () => {
  class V4Database extends Database {
    static MIGRATIONS = Database.MIGRATIONS.slice(0, 4);
  }
  const dir = mkdtempSync(join(tmpdir(), 'media-mig-'));
  try {
    const v4 = new V4Database(`${dir}/media.db`);
    const add = v4.prepare("INSERT INTO outbox (type, data, created_at, next_at, attempts, sent_at) VALUES ('file.created', '{}', 1, ?, ?, ?)");
    add.run(500, 20, null);
    add.run(600, 3, null);
    add.run(700, 20, 650);
    v4.close();
    const db = new Database(`${dir}/media.db`);
    assert.deepEqual(db.prepare('SELECT dead_at, event_id FROM outbox ORDER BY seq').all().map((r) => [r.dead_at, r.event_id]), [[500, '1'], [null, '2'], [null, '3']]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migration 6: rows from before it keep their key and have no end user; every file gets the type of its bytes', () => {
  class V5Database extends Database {
    static MIGRATIONS = Database.MIGRATIONS.slice(0, 5);
  }
  const dir = mkdtempSync(join(tmpdir(), 'media-mig-'));
  try {
    const v5 = new V5Database(`${dir}/media.db`);
    const id = 'fil_000001aaaaaaaaaaaaaaaa';
    v5.prepare("INSERT INTO blobs (sha256, size, mime, created_at) VALUES (?, 10, 'image/png', 1)").run('a'.repeat(64));
    v5.prepare("INSERT INTO files (id, api_key_id, blob_sha256, name, name_norm, visibility, created_at) VALUES (?, 'gw', ?, 'a.png', 'a.png', 'private', 1)").run(id, 'a'.repeat(64));
    v5.prepare("INSERT INTO upload_tickets (token_hash, api_key_id, visibility, max_bytes, expires_at, created_at) VALUES ('h', 'gw', 'private', 1, 9, 1)").run();
    v5.prepare("INSERT INTO quarantine (id, api_key_id, name, size, sha256, signature, created_at) VALUES ('q', 'gw', 'a', 1, 'x', 's', 1)").run();
    v5.close();
    const db = new Database(`${dir}/media.db`);
    const files = new FileStore(db);
    const f = files.byId(id);
    assert.deepEqual([f?.api_key_id, f?.end_user_id, f?.mime], ['gw', null, 'image/png']);
    for (const table of ['upload_tickets', 'quarantine']) assert.equal(/** @type {any} */ (db.prepare(`SELECT end_user_id FROM ${table}`).get()).end_user_id, null);
    assert.deepEqual(files.list({ apiKeyId: 'gw', endUserId: null, limit: 5 }).map((x) => x.id), [id]);
    assert.deepEqual(files.list({ apiKeyId: 'gw', endUserId: 'usr_a', limit: 5 }), []);
    // The lists every request runs are read from an index, newest first, without sorting.
    const plan = (/** @type {string} */ where) => db.prepare(`EXPLAIN QUERY PLAN ${FileStore.SELECT} WHERE f.deleted_at IS NULL AND ${where} ORDER BY f.created_at DESC, f.id DESC LIMIT 5`).all('gw').map((r) => r.detail).join('\n');
    for (const [where, index] of [["f.api_key_id = ? AND f.end_user_id = 'u'", 'files_owner_user'], ['f.api_key_id = ? AND f.end_user_id IS NULL', 'files_owner_user'], ['f.api_key_id = ?', 'files_owner'], ['f.end_user_id = ?', 'files_end_user']]) {
      const text = plan(where);
      assert.match(text, new RegExp(`USING INDEX ${index} `), text);
      assert.doesNotMatch(text, /TEMP B-TREE FOR (LAST|ORDER)/, text);
    }
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migration 7: files named before it are found by any spelling of their Turkish name, renamed ones included', () => {
  class V6Database extends Database {
    static MIGRATIONS = Database.MIGRATIONS.slice(0, 6);
  }
  const dir = mkdtempSync(join(tmpdir(), 'media-mig-'));
  try {
    const v6 = new V6Database(`${dir}/media.db`);
    v6.prepare("INSERT INTO blobs (sha256, size, mime, created_at) VALUES (?, 10, 'image/png', 1)").run('a'.repeat(64));
    // One stored on upload (JavaScript lower case), one after a rename (SQL lower(), ASCII only), one plain.
    for (const [n, name, norm] of [[1, 'ŞİRKET.png', 'şi̇rket.png'], [2, 'ŞIK ÇATI.png', 'ŞIk ÇatI.png'], [3, 'Plain.png', 'plain.png']]) {
      v6.prepare("INSERT INTO files (id, api_key_id, blob_sha256, name, name_norm, visibility, created_at) VALUES (?, 'k', ?, ?, ?, 'public', ?)").run(`fil_00000${n}aaaaaaaaaaaaaaaa`, 'a'.repeat(64), name, norm, Number(n));
    }
    v6.close();
    const db = new Database(`${dir}/media.db`);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM files WHERE name_norm IS NULL').get()?.n, 2, 'only the names SQL cannot fold are redone');
    const files = new FileStore(db);
    const found = (/** @type {string} */ q) => files.list({ apiKeyId: 'k', limit: 10, q }).map((f) => f.name);
    for (const q of ['şirket', 'ŞİRKET', 'sirket']) assert.deepEqual(found(q), ['ŞİRKET.png'], q);
    for (const q of ['şık', 'çatı', 'ŞIK ÇATI', 'cati']) assert.deepEqual(found(q), ['ŞIK ÇATI.png'], q);
    assert.deepEqual(found('PLAIN'), ['Plain.png']);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
