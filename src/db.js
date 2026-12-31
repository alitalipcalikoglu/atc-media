import { Database as CoreDatabase } from '@atc-web/atc-service-core/db';

/** SQLite connection with schema migrations applied on open. */
export class Database extends CoreDatabase {
  static MIGRATIONS = [
    `
    CREATE TABLE blobs (
      sha256     TEXT PRIMARY KEY,
      size       INTEGER NOT NULL,
      mime       TEXT NOT NULL,
      width      INTEGER,
      height     INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE files (
      id          TEXT PRIMARY KEY,
      api_key_id  TEXT NOT NULL,
      blob_sha256 TEXT NOT NULL REFERENCES blobs(sha256),
      name        TEXT NOT NULL,
      visibility  TEXT NOT NULL CHECK (visibility IN ('public', 'private')),
      created_at  INTEGER NOT NULL,
      deleted_at  INTEGER
    );
    CREATE INDEX files_owner ON files (api_key_id, created_at DESC, id DESC);
    CREATE INDEX files_blob ON files (blob_sha256);
    CREATE INDEX files_deleted ON files (deleted_at);

    CREATE TABLE upload_tickets (
      token_hash    TEXT PRIMARY KEY,
      api_key_id    TEXT NOT NULL,
      visibility    TEXT NOT NULL CHECK (visibility IN ('public', 'private')),
      max_bytes     INTEGER NOT NULL,
      allowed_types TEXT,
      name          TEXT,
      expires_at    INTEGER NOT NULL,
      used_at       INTEGER,
      file_id       TEXT,
      created_at    INTEGER NOT NULL
    );
    CREATE INDEX upload_tickets_expiry ON upload_tickets (expires_at);
    `,
    `
    -- Stage 8.1: closes the purge-vs-concurrent-upload-of-the-same-content race. A blob row is
    -- never deleted outright the moment it's found orphaned; it's first marked with a token
    -- (two-phase: mark, then a later/separate finalize re-confirms via compare-and-swap on this
    -- same token before the row — and only then the bytes — are actually removed). Any upload
    -- that references this sha256 again before finalize runs clears the token back to NULL
    -- (FileStore#createFile's blob upsert), which finalize's CAS then detects as "reclaimed,"
    -- skipping deletion. See docs/READINESS.md "Purge/upload race" for the full protocol.
    ALTER TABLE blobs ADD COLUMN delete_token TEXT;
    CREATE INDEX blobs_delete_token ON blobs (delete_token) WHERE delete_token IS NOT NULL;
    `,
    `
    -- Uploads a virus scan found infected: kept apart (DATA_DIR/quarantine/<id>), never served.
    CREATE TABLE quarantine (
      id          TEXT PRIMARY KEY,
      api_key_id  TEXT NOT NULL,
      name        TEXT NOT NULL,
      mime        TEXT,
      size        INTEGER NOT NULL,
      sha256      TEXT NOT NULL,
      signature   TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX quarantine_created ON quarantine (created_at DESC);
    `,
    `
    -- Search, tags, chunked uploads and file events.
    -- name_norm: the lower-cased name, filled for every existing row and kept in step by FileStore (folded since migration 7);
    -- GET /v1/files?q= matches against it so the search is case-insensitive.
    ALTER TABLE files ADD COLUMN name_norm TEXT;
    UPDATE files SET name_norm = lower(name);
    CREATE INDEX files_name_norm ON files (name_norm);
    CREATE INDEX blobs_mime ON blobs (mime);

    CREATE TABLE file_tags (
      file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      tag     TEXT NOT NULL,
      PRIMARY KEY (file_id, tag)
    );
    CREATE INDEX file_tags_tag ON file_tags (tag, file_id);

    -- A ticket with total_bytes is a chunked, resumable upload session: the browser PUTs
    -- chunk_size pieces to /v1/uploads/:token/chunks/:index and completes it in one call.
    ALTER TABLE upload_tickets ADD COLUMN total_bytes INTEGER;
    ALTER TABLE upload_tickets ADD COLUMN chunk_size INTEGER;
    ALTER TABLE upload_tickets ADD COLUMN tags TEXT;
    CREATE TABLE upload_chunks (
      token_hash TEXT NOT NULL REFERENCES upload_tickets(token_hash) ON DELETE CASCADE,
      idx        INTEGER NOT NULL,
      size       INTEGER NOT NULL,
      sha256     TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (token_hash, idx)
    );

    -- File events for atc-webhook-out, written in the same transaction as the change they report.
    CREATE TABLE outbox (
      seq        INTEGER PRIMARY KEY AUTOINCREMENT,
      type       TEXT NOT NULL,
      data       TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      next_at    INTEGER NOT NULL,
      attempts   INTEGER NOT NULL DEFAULT 0,
      sent_at    INTEGER,
      last_error TEXT
    );
    CREATE INDEX outbox_due ON outbox (sent_at, next_at);
    `,
    // 5: v1.45. Events that used up their attempts are marked, so they can be listed, requeued and
    // pruned; the staged chunks of one key are summed for its quota through its tickets.
    `
    ALTER TABLE outbox ADD COLUMN dead_at INTEGER;
    UPDATE outbox SET dead_at = next_at WHERE sent_at IS NULL AND attempts >= 20;
    DROP INDEX outbox_due;
    CREATE INDEX outbox_due ON outbox (next_at) WHERE sent_at IS NULL AND dead_at IS NULL;
    CREATE INDEX outbox_dead ON outbox (dead_at) WHERE dead_at IS NOT NULL;
    CREATE INDEX outbox_sent ON outbox (sent_at) WHERE sent_at IS NOT NULL;
    CREATE INDEX upload_tickets_key ON upload_tickets (api_key_id);
    `,
    // 6: v1.46. The owner is the key plus the end user it acted for. Earlier rows keep NULL: a file
    // uploaded through a key that acts for end users has no known user, so only admin keys see it.
    // files.mime: the type of each upload, so storing bytes someone else has does not show their type.
    `
    ALTER TABLE files ADD COLUMN end_user_id TEXT;
    ALTER TABLE files ADD COLUMN mime TEXT;
    UPDATE files SET mime = (SELECT b.mime FROM blobs b WHERE b.sha256 = files.blob_sha256);
    CREATE INDEX files_owner_user ON files (api_key_id, end_user_id, created_at DESC, id DESC);
    CREATE INDEX files_end_user ON files (end_user_id, created_at DESC, id DESC) WHERE end_user_id IS NOT NULL;
    DROP INDEX blobs_mime;
    CREATE INDEX files_mime ON files (mime);

    ALTER TABLE upload_tickets ADD COLUMN end_user_id TEXT;
    DROP INDEX upload_tickets_key;
    CREATE INDEX upload_tickets_owner ON upload_tickets (api_key_id, end_user_id);

    ALTER TABLE quarantine ADD COLUMN end_user_id TEXT;
    CREATE INDEX quarantine_owner ON quarantine (api_key_id, end_user_id);
    `,
    // 7: v1.49. name_norm is now the folded name (FileName.fold). SQL's lower() knows ASCII only, so
    // names with other characters are cleared here and folded by FileStore on the same start.
    `
    UPDATE files SET name_norm = NULL WHERE name GLOB '*[^ -~]*';
    `,
    // 8: v1.50. The idempotency key at atc-webhook-out is a random id, not the seq: a restored database
    // hands the same seqs out again. Existing rows keep the key they may already have been sent with.
    `
    ALTER TABLE outbox ADD COLUMN event_id TEXT NOT NULL DEFAULT '';
    UPDATE outbox SET event_id = CAST(seq AS TEXT);
    `,
    // 9: v1.51. The unfiltered admin list sorted the whole table. files_deleted covers the trash only:
    // with the live rows in it, the planner prefers it for `deleted_at IS NULL` and sorts them all.
    `
    DROP INDEX files_deleted;
    CREATE INDEX files_deleted ON files (deleted_at) WHERE deleted_at IS NOT NULL;
    CREATE INDEX files_live ON files (created_at DESC, id DESC) WHERE deleted_at IS NULL;
    `,
  ];
}
