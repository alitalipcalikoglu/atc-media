# atc-media

File storage and delivery for application backends: authenticated uploads, content-addressed storage, image normalisation and on-demand variants, signed URLs for private files, ticketed direct-from-browser uploads, range-capable delivery with cache and security headers.

Runtime dependencies: `fastify`, `@fastify/rate-limit`, `sharp`. Storage is the local file system plus SQLite metadata via `node:sqlite` (built into Node 22.13+). The folder is self-contained: copy it to any host with Node 22 and run.

## Run

```bash
cp .env.example .env        # fill in keys, PUBLIC_BASE_URL, CORS_ORIGINS
npm ci
npm run dev
```

Production with PM2 (reads `./.env` through Node's `--env-file`):

```bash
npm ci --omit=dev
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
```

Production with Docker (mount the data volume; it holds both the database and the objects):

```bash
docker build -t atc-media .
docker run -p 3003:3003 -v atc-media-data:/data --env-file .env atc-media
```

Tests and type check:

```bash
npm test
npm run typecheck
```

## Model

- **Callers are trusted backends** holding an API key from `MEDIA_API_KEYS`. Browsers reach the service only through upload tickets and download URLs, or through a gateway that verifies the user and calls with a key that acts for end users.
- **Owners.** A file belongs to the API key that stored it. A key with the `enduser` flag (`id:secret:readwrite:enduser`) is shared by every user of an application, as the gateway's is: there the owner is the key plus the user named in `X-User-Id`, and every read, change, ticket, chunk, quota and rate limit is that user's alone. Another user's file or ticket answers exactly like a missing one. See [examples/end-user-files.md](examples/end-user-files.md).
- **Upload is a raw body.** `PUT` the bytes with `Content-Type` and optional `X-File-Name` (URL-encoded). No multipart. Browsers can do `fetch(url, { method: 'PUT', body: file })`. Upload bodies of every type are streamed to disk, never held in memory, and not read before the key or ticket is checked; other routes take JSON up to 64 KiB (`413 TOO_LARGE`, `415 UNSUPPORTED_TYPE` for another type).
- **Type is sniffed, never trusted.** The first bytes decide the type; anything not in `ALLOWED_TYPES` is rejected with `415`. The stored name's extension is rewritten to match.
- **Text data files are opt-in.** `text/csv` and `application/x-ndjson` (for data exports) are accepted only when listed in `ALLOWED_TYPES`, the declared name ends in `.csv` / `.ndjson` (bytes cannot tell them apart) and the leading bytes are valid UTF-8 text without control bytes; NDJSON must start with `{` or `[`. Magic bytes still win, and these files are always served as attachments.
- **Spreadsheets are opt-in.** `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` (XLSX exports from atc-export) is accepted only when listed in `ALLOWED_TYPES`; it is recognised as a ZIP whose first entry is an OOXML package part (`[Content_Types].xml`, `_rels/.rels`, `docProps/`, `xl/`), so other OOXML packages are stored under this type too and plain ZIP archives stay refused. Always served as an attachment.
- **Backup files are opt-in.** `application/vnd.sqlite3` (database backups), `application/gzip` (tar.gz backups of directories) and `application/vnd.atc-backup` (encrypted backups, header `ATCBK1`) are accepted only when listed in `ALLOWED_TYPES`; they are recognised by their leading bytes and always served as attachments.
- **Images are re-encoded on upload** (`STRIP_IMAGE_METADATA=true`): EXIF, GPS and XMP are dropped, orientation is applied, the file becomes a clean encoder product. Decoding is capped at `MAX_IMAGE_PIXELS`.
- **Storage is content-addressed.** Identical bytes are stored once; files are named references to a blob. Deleting a file is soft; bytes disappear after `DELETE_GRACE_DAYS`, when no file references the blob any more.
- **Variants** are presets from `VARIANTS` (`thumb:200x200:cover`, `medium:800`, …), generated on first request, cached on disk, served as WebP, never enlarged.
- **Virus scan (optional).** With `CLAMD_HOST` set, every upload (API and ticket) is streamed to a ClamAV daemon before it is stored. Malware is refused with `422 INFECTED` and the bytes move to the quarantine (`DATA_DIR/quarantine/`), never served, listed for admin keys and purged after `QUARANTINE_DAYS`. When clamd cannot be asked the upload is refused with `503 SCAN_UNAVAILABLE`, when clamd refuses the stream for its size with `413 SCAN_SIZE_LIMIT` (raise `StreamMaxLength`), unless `SCAN_FAIL_OPEN=true`. `/ready` pings clamd.
- **Conventions.** File ids are `fil_<time><random>`, quarantine ids `qua_…` (the platform's one id format). Lists answer `{ items, nextCursor }`; the cursor is opaque, and one the list did not issue is `400 INVALID_CURSOR`. No media route honours `Idempotency-Key`: every answer that could be replayed carries credentials (upload tickets, signed URLs, the restored file's `urls`), and restore and delete are safe to repeat anyway.
- **Roles.** `MEDIA_API_KEYS` entries are `id:secret[:role[:enduser]]` with the platform scheme `read` | `write` | `readwrite` (default) | `admin`: `read` lists files, reads metadata and mints URLs; `write` uploads, changes, deletes, restores and issues tickets; `readwrite` does both. A key without the role gets `403 FORBIDDEN` before the body is validated. Key ids in `ADMIN_KEYS` get the `admin` role too. A `read` key listed in `READ_ALL_KEYS` reads every key's files and still changes none; it does not see the quarantine.
- **Admin keys.** `admin` keys see every key's files (`GET /v1/files?owner=` and `endUser=` narrow, `unassigned=true` finds files without an end user), may rename, delete, restore and reassign them, and manage the quarantine. Other keys only ever see their own files; every file view carries its `owner` (key id) and `endUser` (null for a key's own files).
- **Visibility.** `public` files have stable URLs with immutable caching. `private` files need `exp` and `sig` query parameters; signatures are bound to file id, variant and expiry. Turning a served `public` file `private` stops this service from serving it without a signature at once, but a CDN or browser that cached it under the one-year immutable policy keeps its copy until that expires: for content that must disappear, delete the file (its URL changes on re-upload) rather than flipping visibility.

## Boundaries

**Purpose:** content-addressed file storage, ticketed uploads, and signed delivery.

**Responsibilities:** dedup by sha256; ticketed browser uploads and chunked, resumable sessions; public/private visibility; signed, time-limited delivery URLs; variant generation; search and tags; soft delete/restore, immediate purge; file events.

**Non-responsibilities:** media ≠ CDN/object-store implementation — today's `LocalStorage` is disk-only, single-node; the `Storage` interface (a later stage) is a seam for a future backend, not a claim that one exists. It is not a general blob store for other services' internal files — everything goes through this same public, ticketed/signed API, never a shared disk path.

## API

Errors are JSON: `{ "error": { "code", "message", "details?" } }`.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health`, `/ready`, `/v1/info` | none | Liveness; readiness (database and data directory writable, cached 30 s); service identity (version, API version, capabilities, schema version, service-core version). |
| | any `/v1` route with a key | `X-User-Id` | Required once with a key that acts for end users (`400 END_USER_REQUIRED`, `END_USER_INVALID`), refused with any other key (`403 END_USER_NOT_ALLOWED`). |
| PUT | `/v1/files?visibility=&name=&tags=` | API key | Upload raw body. `201` with `file`. Headers: `Content-Type`, `X-File-Name`. `tags` comma separated. |
| GET | `/v1/files?limit=&cursor=&owner=&endUser=&unassigned=&deleted=&q=&mime=&sha256=&tag=` | API key | Own files, newest first; admin keys see every owner's files; `owner` (key id), `endUser` and `unassigned=true` (no end user) narrow, and are ignored for other keys. `deleted=true` lists the trash instead (soft-deleted, not yet purged; `deletedAt` set, `urls` null). `q` is a name substring with case and accents ignored (`sirket` finds `ŞİRKET.pdf`), `mime`/`sha256`/`tag` exact; filters combine. |
| GET / PATCH / DELETE | `/v1/files/:id` | API key | Metadata; change `visibility` / `name` / `tags` (the set is replaced); soft delete (`204`). |
| DELETE | `/v1/files/:id?permanent=true` | admin key | Remove the row, its tags and, unless another file shares the bytes, the object and variants now; live or trashed; no undo. Audited as `atc-media.file.purge`. |
| POST | `/v1/files/:id/restore` | API key | Undo a soft delete within the grace period; `507 QUOTA_EXCEEDED` when the file no longer fits its owner's quota. |
| PUT | `/v1/files/:id/owner` | admin key | `{ endUser: string\|null, owner?: keyId }`: give a live or trashed file to another owner; `endUser` needs a key that acts for end users. Answers `{ file, previous: { owner, endUser } }`; `507 QUOTA_EXCEEDED` when a live file does not fit the new owner's quota. Audited as `atc-media.file.assign`. |
| POST | `/v1/files/:id/urls?ttl=` | API key | Fresh URLs (signed for private files, `ttl` seconds, max 7 days). |
| POST | `/v1/uploads` | API key | Create an upload ticket `{ visibility?, maxBytes?, allowedTypes?, name?, tags? }` → `{ token, uploadUrl, method: "PUT", expiresAt, maxBytes, allowedTypes, chunked: null }`. With `totalBytes` (and optional `chunkSize`) the ticket is a chunked session and `chunked` carries `{ totalBytes, chunkSize, chunkCount }`; limit and quota are checked here. |
| PUT | `/v1/uploads/:token?name=` | ticket | Direct upload from a browser. Single use, constrained by the ticket. `201` with `file`. |
| PUT | `/v1/uploads/:token/chunks/:index` | ticket | One chunk of a session (exactly `chunkSize` bytes except the last; optional `X-Chunk-Sha256`). Any order, re-sendable; a refused chunk leaves the stored one alone. Answers the session with `received`. |
| GET / DELETE | `/v1/uploads/:token` | ticket | Session status (`received`, `complete`) to resume after a drop; abort (chunks removed now). |
| POST | `/v1/uploads/:token/complete?name=` | ticket | Assemble the chunks through the normal upload pipeline. `201` with `file`; `409 UPLOAD_INCOMPLETE` lists missing indexes, a chunk found damaged on disk included. |
| GET / HEAD | `/files/:id/original` | public or `exp`+`sig` | The stored bytes. |
| GET / HEAD | `/files/:id/:variant` | public or `exp`+`sig` | Image variant as WebP. |
| GET | `/v1/quarantine?limit=&cursor=` | admin key | Uploads the virus scan rejected: `{ items: [{ id, owner, endUser, name, mime, size, sha256, signature, createdAt }], nextCursor }`. |
| DELETE | `/v1/quarantine/:id` | admin key | Remove one quarantined upload and its bytes (`204`). |
| GET | `/v1/outbox/dead?limit=&cursor=` | admin key | File events that used up their 20 delivery attempts, newest first. |
| POST | `/v1/outbox/dead/requeue` | admin key | Give dead events new attempts: `{ seqs: [..] }` or `{ all: true }` → `{ requeued }`. |
| GET | `/metrics` | API key, not one that acts for end users | Prometheus text: files, blobs, bytes, uploads, downloads, open chunked sessions, event outbox, audit forwarding (`audit_forward_*`). |

`file` shape: `{ id, name, mime, size, width, height, sha256, visibility, owner, endUser, tags, createdAt, deletedAt, urls: { original, thumb, … } }` where each url is `{ url, expiresAt }` (`expiresAt` null for public files); `tags` is sorted, at most 20 of 1..40 characters each.

Delivery headers: strong `ETag` (304 on `If-None-Match`), `Accept-Ranges: bytes` with single-range `206`/`416`, `Cache-Control: public, max-age=31536000, immutable` for public files and `no-store` for private ones, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`. Images are `inline`; PDFs and everything else are `attachment` with `X-Frame-Options: DENY`.

Error codes: `UNSUPPORTED_TYPE` (415), `TOO_LARGE`, `SCAN_SIZE_LIMIT` (413), `INVALID_IMAGE`, `INFECTED` (422), `SCAN_UNAVAILABLE`, `VARIANT_BUSY` (503), `EMPTY`, `STREAM_ERROR`, `INVALID_ARGUMENT`, `INVALID_CURSOR`, `NOT_AN_IMAGE`, `NOT_CHUNKED`, `CHUNK_SIZE_MISMATCH`, `CHUNK_CHECKSUM_MISMATCH`, `VALIDATION_FAILED`, `END_USER_REQUIRED`, `END_USER_INVALID` (400), `INVALID_TICKET`, `UNAUTHORIZED` (401), `FORBIDDEN`, `END_USER_NOT_ALLOWED` (403), `NOT_FOUND`, `UNKNOWN_VARIANT` (404), `UPLOAD_INCOMPLETE` (409), `RATE_LIMITED` (429), `QUOTA_EXCEEDED`, `STORAGE_FULL` (507: here a quota is storage, so the status is Insufficient Storage, unlike notify's 429 send quota). Full contract: [openapi.yaml](openapi.yaml).

### Typical flows

Backend upload:

```bash
curl -X PUT "https://media.example.com/v1/files?visibility=public" \
  -H "Authorization: Bearer $MEDIA_KEY" -H "Content-Type: image/jpeg" \
  -H "X-File-Name: product.jpg" --data-binary @product.jpg
```

Browser upload without proxying through your backend:

1. Backend: `POST /v1/uploads` with `{ "allowedTypes": ["image/jpeg","image/png"], "maxBytes": 5000000, "visibility": "public" }`, hand `uploadUrl` to the page.
2. Page: `fetch(uploadUrl, { method: 'PUT', body: file, headers: { 'X-File-Name': encodeURIComponent(file.name) } })`. The origin must be in `CORS_ORIGINS`.
3. Page receives `{ file }`, sends `file.id` to the backend.

Private file for a signed-in user: backend calls `POST /v1/files/:id/urls?ttl=300` and embeds `urls.medium.url` in the page.

Large or unreliable upload: `POST /v1/uploads` with `totalBytes`, then `PUT …/chunks/:index` for every chunk (parallel, any order, re-send what failed; a failed re-send never harms the chunk already stored), `GET …` to see what arrived after a drop, `POST …/complete`. See [examples/chunked-uploads.md](examples/chunked-uploads.md).

## Examples

Scenario walkthroughs for every feature live in [examples/](examples/README.md).

## Configuration

All settings come from environment variables and are validated at startup. See [.env.example](.env.example).

`TRUSTED_PROXIES` (default empty) lists the reverse proxies whose `X-Forwarded-*` headers count: addresses and CIDR ranges, IPv4 and IPv6, comma separated, no host names. From a listed peer the client is the first address in `X-Forwarded-For`, from the right, that is not listed; the forwarding headers of any other peer are ignored and its socket address counts, so the service may be reachable directly and through a proxy. Behind atc-gateway list the address the gateway connects from (`127.0.0.1,::1` on one host, the container's fixed address in a Compose network), nothing in front of it, and never a range clients connect from. An unusable entry, or a leftover `TRUST_PROXY` or `TRUST_PROXY_HOPS`, stops the start.

Required: `MEDIA_API_KEYS`, `PUBLIC_BASE_URL`, `SIGNING_SECRET`. `PUBLIC_BASE_URL` is the origin clients use to reach this service; every URL the API returns starts with it.

- `STORAGE_DRIVER` (default `local`) — which `Storage` backend to use. `local` (`LocalStorage`) is the only value that exists today; anything else fails startup immediately with a `ConfigError`, never a silent fallback. See "Code layout" for the `Storage` interface itself.
- `MAX_CONCURRENT_VARIANTS` (default `4`) and `VARIANT_WAIT_TIMEOUT_MS` (default `30000`) — bound CPU-heavy on-demand variant generation; see "Scaling model" below for the exact semantics.
- `CLAMD_HOST`, `CLAMD_PORT` (default `3310`), `CLAMD_TIMEOUT_MS` (default `30000`), `SCAN_FAIL_OPEN` (default `false`), `QUARANTINE_DAYS` (default `30`) — the optional virus scan; see "Model".
- `AUDIT_DRAIN_MS` (default `5000`; `30s` and the other duration forms are accepted) — the shutdown budget for delivering the audit backlog. The force-exit budget is `CLAMD_TIMEOUT_MS` + `VARIANT_WAIT_TIMEOUT_MS` + `WEBHOOK_OUT_TIMEOUT_MS` + `AUDIT_DRAIN_MS` + 5 000 (80 000 ms by default); PM2's `kill_timeout` (90 000) must stay above it, see [docs/READINESS.md](docs/READINESS.md).
- `MAX_CHUNK_BYTES` (default `8388608`, 8 MiB; 64 KiB..1 GiB) and `UPLOAD_TTL_MINUTES` (default `60`; 1..1440) — the largest chunk of a chunked upload session and how long a session stays open; chunks of expired sessions are removed by maintenance.
- `WEBHOOK_OUT_URL`, `WEBHOOK_OUT_API_KEY` (both or neither; https only, `ALLOW_INSECURE_URLS=true` for a local install) and `WEBHOOK_OUT_TIMEOUT_MS` (default `10000`; 500..30000) — publish `file.created|updated|deleted|restored|purged` to atc-webhook-out; see [examples/file-events.md](examples/file-events.md).
- `ADMIN_KEYS` — comma-separated key ids from `MEDIA_API_KEYS` that get the `admin` role (same as `:admin` on the entry) with access to every key's files and the quarantine; an unknown id, or one whose entry says `read`, fails startup.
- `READ_ALL_KEYS` — comma-separated ids of `read` keys that list and read every key's files, for services that only read them (atc-notify's attachments, atc-export's file list). Any other role, or the `enduser` flag, fails startup.
- `MEDIA_API_KEYS` entries with the `enduser` flag need a storage quota (`KEY_QUOTA_BYTES` or `DEFAULT_QUOTA_BYTES`), which each end user then has, and may not have the `admin` role or be listed in `ADMIN_KEYS`; both fail startup.
- `TRASH_GRACE_MS` (default `3600000`, one hour) and `TRASH_MAX_ENTRIES` (default `1000`) — trash reconciliation's age threshold and per-run cap; see "Maintenance" below.

### Rotating `SIGNING_SECRET`

Signed URLs are self-contained (the expiry is part of the signed data) — rotating the secret with
nothing else in place invalidates every outstanding signed URL immediately, which breaks any
client that cached one. `SIGNING_SECRET_PREVIOUS` gives a grace period instead:

1. `K1` is `SIGNING_SECRET` today; nothing else configured.
2. Deploy with `SIGNING_SECRET=K2` (new) and `SIGNING_SECRET_PREVIOUS=K1` (old). From this moment:
   every *new* URL is signed with `K2` only; verification accepts a signature made with either
   `K2` or `K1` — `K1` is never used to sign anything new, only to keep validating URLs already
   handed out.
3. Wait out the grace period: the longest TTL any URL signed under `K1` could still have
   (`SIGNED_URL_TTL_SEC`, or a longer custom `ttl` passed to `POST /v1/files/:id/urls` — 7 days
   max). Any `K1` URL older than that has already expired on its own.
4. Deploy again with `SIGNING_SECRET_PREVIOUS` removed. `K1` URLs now fail verification (fail
   closed, same as an unrecognised secret); `K2` keeps working. `SIGNING_SECRET_PREVIOUS` is not
   meant to be kept indefinitely — it exists for exactly this window.

Neither secret is ever logged or exposed via `/v1/info` or any other endpoint. If a backup or an
old `.env` gets restored with a stale `SIGNING_SECRET`/`SIGNING_SECRET_PREVIOUS` pair, matching
that pair up with whatever URLs were actually issued under it is the operator's own
responsibility — the service has no way to know which secret was live when a given signed URL
still in the wild was generated.

## Security notes

- API keys compared in constant time; per-key rate limit; unknown query fields rejected.
- End users: a key given to a gateway route with `auth: "user"` must carry the `enduser` flag. `X-User-Id` counts only next to such a key, so only the gateway (which strips the header from clients) may hold it. A key without the flag is refused when it sends the header instead of having it ignored: ignoring it would store every user's files under one shared owner without anybody noticing. The upload type of a file is its own, so storing bytes another user already has shows nothing of theirs in an answer; how fast an image variant is first served can still tell that the same image exists.
- Upload tickets: straight from a browser the token alone is the credential. A request that also carries a configured API key, as one through the gateway does, must come from the ticket's owner; otherwise it answers like an unknown ticket.
- Storage quotas: `KEY_QUOTA_BYTES=id:bytes,…` and `DEFAULT_QUOTA_BYTES` cap the bytes of live files a key, or each end user of a key that acts for them, may own (`507 QUOTA_EXCEEDED`; deleting a file frees its quota at once, but an end user's trash and quarantined uploads may hold at most one more quota); concurrent uploads are counted together, and chunks count while their session is open; `MIN_FREE_BYTES` refuses uploads (`507 STORAGE_FULL`) while the data volume is nearly full; `GET /v1/usage` shows a key its own usage. See [examples/quotas.md](examples/quotas.md).
- Stored means durable: content and directory entries are flushed to the device before the file is recorded, and a file, the use of its ticket and its event are one transaction.
- Upload limits: `MAX_UPLOAD_BYTES` enforced while streaming (the connection is cut, nothing is kept), `MAX_IMAGE_PIXELS` before any decode. `KEY_MAX_UPLOAD_BYTES=id:bytes,…` gives one API key its own limit above or below the default (the stack gives the backup service 1 GiB so database copies fit); tickets and uploads of that key are checked against it.
- Only sniffed, allow-listed types are stored. SVG is off by default (scriptable); if enabled it is served as an attachment inside a sandboxed CSP.
- Re-encoding images removes metadata (location, device, author) and neutralises polyglot payloads.
- Names are sanitised (no path separators, control characters or quotes), length-capped, and get the real extension. `Content-Disposition` carries an ASCII fallback plus RFC 6266 `filename*`.
- Signed URLs use HMAC-SHA256 with constant-time verification; expiry is part of the signed data.
- Upload tickets are single use, expire, are stored hashed, and carry their own type and size limits; a failed upload releases the ticket so the client can retry. A chunked session is a ticket with a fixed size: limit and quota are checked when it is created, every chunk is checked against the plan, its checksum, the quota and the free space before it is stored under the token's hash (the token never touches the disk), and the assembled file goes through the full upload pipeline, so a session cannot bypass any check a direct upload faces.
- `DELETE …?permanent=true` is the one irreversible route; it needs the `admin` role and its own audit action, and it is excluded from the platform's MCP tools.
- Temp files live under the data directory with mode 0600 and are wiped on start.
- Container runs as the unprivileged `node` user.

## Code layout

Class-based; dependencies are injected through constructors, `src/application.js` is the composition root.

| Class | File | Role |
|---|---|---|
| `Application` | `src/application.js` | Wiring, startup, graceful shutdown |
| `Config`, `VariantPreset` | `src/config.js` | Validated environment, preset parsing |
| `Database` | `src/db.js` | SQLite connection, migrations, transactions |
| `FileStore`, `TicketStore` | `src/store/` | Blobs, files, tags, search; upload tickets and chunked sessions; `FileStore`'s two-phase mark/finalize purge protocol (Stage 8.1) closes the purge-vs-concurrent-upload race — see `docs/READINESS.md`; every file change writes its event to the outbox in the same transaction |
| `Outbox`, `WebhookOutClient` | `@atc-web/atc-service-core` | File events: durable rows, at-least-once delivery to atc-webhook-out with backoff and idempotency keys; dead events are listed, requeued and pruned |
| `Owner` | `src/domain/owner.js` | Key plus end user: ownership comparison, end-user id format |
| `QuotaReservations` | `src/domain/quota-reservations.js` | Bytes held by running uploads, so concurrent ones cannot pass the quota together |
| `Tags` | `src/domain/tags.js` | Tag shape and normalisation (20 x 40 characters, no commas) |
| `Storage` | `src/storage/storage.js` | The storage contract (Stage 8) — `prepare`/`check`/`tempKey`/`writeTemp`/`commit`/`writeAtomic`/`exists`/`open`/`stat`/`localPath`/`remove`/`discard`, plus `writeChunk`/`assembleChunks`/`discardChunks` for sessions — everything `MediaService` depends on; a filesystem path never crosses it except through the explicit, nullable `localPath` escape hatch |
| `LocalStorage`, `TypeSniffer` | `src/storage/` | The only `Storage` implementation today; content-addressed objects, hashed streaming receive, magic bytes |
| `ImageProcessor` | `src/domain/image-processor.js` | Inspect, normalise, variants (sharp) |
| `MediaService` | `src/domain/media-service.js` | All use-cases; talks to bytes only through `Storage` |
| `Semaphore` | `src/domain/semaphore.js` | Bounded concurrency gate behind `MAX_CONCURRENT_VARIANTS` |
| `FileName`, `MediaError` | `src/domain/` | Safe names, error codes |
| `UrlSigner` | `src/url-signer.js` | HMAC signed URLs |
| `MediaApi`, `FileServer`, `Cors`, `ApiKeyAuth`, `Schemas` | `src/http/` | Routes, delivery, browser access |
| `Maintenance` | `src/maintenance.js` | Purge on three triggers (hourly, startup, manual via `stack maintenance media`), including the chunks of expired upload sessions; see "Maintenance" |

## Out of scope by design

- Object storage backends (S3, GCS): `LocalStorage` is the only `Storage` implementation. A future backend implements the same interface (`src/storage/storage.js`) — see its "Stage 8 report" note on the real semantic gaps a remote backend would still have to close (no atomic rename equivalent, streaming/`localPath` fallback cost, consistency model) before assuming a drop-in replacement is trivial.
- Video and audio: not in `ALLOWED_TYPES`; transcoding is a different service.
- Arbitrary resize parameters in URLs: only configured presets, so nobody can make the server encode 10 000 sizes.
- Multiple processes on one data directory: intended deployment is one instance per data directory.

## Files from before end users

Files stored through a key before it got the `enduser` flag have no known end user. They stay as they are (public files and valid signed URLs keep working), but only admin keys see them on the API. To give them to their users, with an admin key:

1. Add the flag and a quota, then restart: `MEDIA_API_KEYS=atc-gateway:<secret>:readwrite:enduser`, `KEY_QUOTA_BYTES=atc-gateway:<bytes per user>`.
2. List them: `GET /v1/files?owner=atc-gateway&unassigned=true` (page with `cursor`; `&deleted=true` for the trash).
3. Find the user in your application, which stored the file id next to its own record; this service never knew it.
4. Assign: `PUT /v1/files/<id>/owner` with `{ "endUser": "<user id>" }`. A file nobody claims is deleted (`DELETE /v1/files/<id>`) or left to admin keys.

Upload tickets issued before the change still work in the browser; their files arrive without an end user too. Full walkthrough: [examples/end-user-files.md](examples/end-user-files.md).

## Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set, every completed write request is forwarded to the audit service as one event (`success`, or `denied` on 403) with the calling key as actor, the affected entity as target, client IP, user agent and request id. Events are buffered and sent in batches; the audit service being down never fails a request. Actions: see [examples/audit-events.md](examples/audit-events.md).

## File events

With `WEBHOOK_OUT_URL` and `WEBHOOK_OUT_API_KEY` set, every file change (`file.created`, `file.updated`, `file.deleted`, `file.restored`, `file.purged`) is written to an outbox table in the same transaction as the change and delivered to atc-webhook-out at least once, in order, with an idempotency key per event; subscribers register there. Events that fail 20 times are dead: see and resend them with [examples/dead-events.md](examples/dead-events.md). See [examples/file-events.md](examples/file-events.md).

## Scaling model

**B — single-node stateful.** One process owns the SQLite file and the local object-storage directory.
Deferred variant generation de-duplicates concurrent requests for the same variant only within one
process — two instances asked for the same missing variant would both encode it (wasted work, not
corruption). Two *serving* instances sharing one data directory are not supported. The one narrow,
deliberate exception is `stack maintenance media`'s one-shot, non-serving run (see "Maintenance"):
it never binds a port, never generates variants, never calls `LocalStorage#prepare()`, and only ever
calls the same `purge()` whose correctness under concurrent execution (DB compare-and-swap, storage
fencing) was already required to hold against the live server's own timer — this is not a second
kind of "instance", and does not relax the single-serving-instance rule above.

**Variant generation concurrency (Stage 8).** Two layers, always in this order:
1. **Dedupe** — every concurrent request for the exact same `(object, variant)` shares one
   in-flight generation; N callers cost exactly one CPU-bound encode, never N.
2. **`MAX_CONCURRENT_VARIANTS`** (default 4) — only genuinely distinct generations (a different
   object, or a variant nobody is currently making) contend for this many process-wide slots. A
   new one that finds every slot taken waits, bounded by `VARIANT_WAIT_TIMEOUT_MS` (default 30s)
   and by a bounded wait queue (`4×` the slot count) — past either bound it fails with `503
   VARIANT_BUSY` rather than queueing forever. A waiting HTTP request whose client disconnects
   stops waiting immediately (best-effort — see `MediaService#resolve`'s doc for why this can never
   cancel a generation shared with another still-connected caller). A failed generation (thrown
   error, or a storage write failure) always releases its slot and never leaves a cached failure
   behind — the next request retries from scratch, and a partial/corrupt variant is never visible
   under its final key (write is atomic).

## Observability

Accepts an inbound `X-Request-Id` unconditionally and logs it via Fastify's default request
logging. Also parses an inbound `traceparent`, trusted only from one of the `TRUSTED_PROXIES` — the caller's
trace-id is continued with a fresh span-id for this hop, both logged as `traceId`/`spanId` via
`@atc-web/atc-service-core`'s `registerRequestContext`. See
[OBSERVABILITY.md](../atc-stack/docs/OBSERVABILITY.md).

## Maintenance

`Maintenance` (`src/maintenance.js`) purges soft-deleted files past `DELETE_GRACE_DAYS`, finalizes
orphaned blobs, purges expired upload tickets and the chunks of expired chunked sessions, and reconciles `trash/` (see below) — on three
triggers, all running the exact same `MediaService#purge()`: the hourly timer, one eager run at
startup, and an operator-triggered manual run. There is **no HTTP route** for the manual trigger —
maintenance touches the whole data directory and is an operator task, not something an API
caller (even an `ADMIN_KEYS` key, whose reach is files and the quarantine) should start. The manual trigger instead goes through the
`atc-stack` control plane, the same trust boundary `stack backup`/`stack restore` already assume:

```bash
stack maintenance media
```

(or `Stack#maintenance('atc-media')` from code). This constructs the real `Config`/`Database`/
`LocalStorage`/`FileStore`/`TicketStore`/`MediaService`/`Maintenance` graph directly against the
service's own `.env`/data directory — the same classes `Application#start` wires, minus the HTTP
listener — and calls the real `Maintenance#run('manual')`. It never calls `LocalStorage#prepare()`
(that stays exclusively the live server's own startup step, since it destructively wipes `tmp/`),
and it is safe to run while the real media server is already up: two independent runs racing the
same content are made safe by the same DB compare-and-swap and storage fencing that already make
the timer and startup-eager runs safe against each other (see `docs/READINESS.md` "Purge/upload
race"), not by anything specific to being in the same process — proven directly in
`test/maintenance-concurrency.test.js` with two fully independent `MediaService` instances sharing
one real database file and data directory. The result is a bounded, machine-readable, secret- and
path-free summary: `{ files, blobs, tickets, uploads, trashReconciled, trashSkipped, trashErrors, quarantine, errors }` (`uploads` = expired chunked sessions whose chunks were removed, `quarantine` = infected uploads older than `QUARANTINE_DAYS` removed).

**Trash reconciliation** (`LocalStorage#reconcileTrash`) closes the one remaining disk leak in the
purge protocol: `detachForDelete()` quarantines an object's bytes into `trash/<token>.object`(`
/.variants`) before `discardDetached()` permanently removes them; a crash between those two calls
leaves the quarantine copy on disk forever without reconciliation. Every maintenance run — timer,
startup, manual — sweeps `trash/` for quarantine entries older than `TRASH_GRACE_MS`, bounded to
`TRASH_MAX_ENTRIES` per run, in deterministic (sorted) order. **Never touches the canonical
`objects`/`variants` namespaces** — a fresh upload that reused the same sha256 after a crashed
detach lives at a completely independent inode (`detachForDelete` renames, never copies), so
cleaning up an old quarantine entry can never affect a live, re-created canonical object. An entry
this backend doesn't recognise as its own (wrong name shape, a symlink, a file where a directory is
expected or the reverse) is skipped and counted, never deleted, never followed.

## Backup / restore

Back up the database and the `objects`/`variants` directories from the same snapshot — restoring
only one half produces a database row pointing at a missing file, or an orphaned file with no row.
`stack backup`/`stack restore` from the workspace root (see `atc-stack/docs/UPGRADE.md`) captures the
database and both directories together for exactly this reason; a database-only backup is never a
complete backup of this service. `tmp/` (in-flight uploads) is never included — it is safe to lose
and is cleared on the next start anyway. On every start, before applying a pending migration to an
existing database, the service itself also snapshots the database file to
`DB_PATH.pre-v<N>-<timestamp>` (directory overridable with `DB_BACKUP_DIR`) — a manual last resort
that still needs `objects`/`variants` restored alongside it.

**Rollback limitations:** none of the migrations are reversible; to roll back, restore the database
and `objects`/`variants` from the same `stack backup` snapshot (or the pre-migration database copy
plus a same-time file copy) and run the previous version of this service against it.

See [docs/READINESS.md](docs/READINESS.md) for the full contract.

## License

MIT, see [LICENSE](LICENSE).
