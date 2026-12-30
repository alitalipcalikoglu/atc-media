# Chunked (resumable) uploads

Scenario: a 600 MB video export, a 1 GB database backup, or any upload on a connection that drops. One `PUT` would have to start over after every hiccup; a chunked session uploads the file in pieces, in parallel, and resumes where it stopped.

## 1. Open a session

The backend (or the console) creates a ticket with `totalBytes`; the size is fixed up front so the key's upload limit (`MAX_UPLOAD_BYTES` / `KEY_MAX_UPLOAD_BYTES`) and storage quota are checked before a single byte travels:

```bash
curl -s -X POST $MEDIA/v1/uploads -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{ "totalBytes": 629145600, "chunkSize": 8388608, "visibility": "private", "name": "export-2026-03.mp4", "tags": ["export", "2026-03"] }'
```

```json
{ "token": "q8Fz…43 chars", "uploadUrl": "https://media.example.com/v1/uploads/q8Fz…", "method": "PUT",
  "expiresAt": "2026-09-16T05:08:28.000Z", "maxBytes": 629145600, "allowedTypes": ["image/jpeg", "…"],
  "chunked": { "totalBytes": 629145600, "chunkSize": 8388608, "chunkCount": 75 } }
```

- `chunkSize` is `1..MAX_CHUNK_BYTES` (default 8 MiB) and defaults to the maximum; a file smaller than one chunk is one chunk. At most 10 000 chunks per session.
- `400 INVALID_ARGUMENT` when `totalBytes` is above the key's limit; `507 QUOTA_EXCEEDED` when it would not fit the quota.
- The session stays open for `UPLOAD_TTL_MINUTES` (default 60), not the 15 minutes of a plain ticket.

## 2. Send the chunks

Every chunk but the last is exactly `chunkSize` bytes; the last is the remainder. Any order, in parallel, with the ticket as the only credential (CORS applies as for plain tickets; `X-Chunk-Sha256` and the `DELETE` that aborts a session pass the preflight too):

```js
const { uploadUrl, chunked } = ticket;
const jobs = [];
for (let i = 0; i < chunked.chunkCount; i++) {
  const blob = file.slice(i * chunked.chunkSize, (i + 1) * chunked.chunkSize);
  jobs.push(fetch(`${uploadUrl}/chunks/${i}`, { method: 'PUT', body: blob }));   // retry on a network error: re-sending an index replaces it
}
await Promise.all(jobs);
```

Optionally send `X-Chunk-Sha256: <hex>`; the chunk is refused with `400 CHUNK_CHECKSUM_MISMATCH` when the bytes that arrived hash differently. Size and checksum are verified before the chunk is stored, so a refused or interrupted re-send leaves the chunk that was there. Chunks of open sessions count against the key's quota: `507 QUOTA_EXCEEDED` (or `STORAGE_FULL`) on a chunk stores nothing. Every chunk answer carries the session, including the ascending `received` list:

```json
{ "upload": { "totalBytes": 629145600, "chunkSize": 8388608, "chunkCount": 75, "received": [0, 1, 2, 7], "complete": false,
              "expiresAt": "…", "visibility": "private", "name": "export-2026-03.mp4", "tags": ["2026-03", "export"] } }
```

## 3. Resume after a drop

```bash
curl -s $MEDIA/v1/uploads/$TOKEN      # { "upload": { "received": [0, 1, 2, 7], "complete": false, … } }
```

Send what is missing (`0..chunkCount-1` minus `received`) and nothing else. A page reload loses nothing as long as the token is kept (for instance in `sessionStorage`).

## 4. Complete

```bash
curl -s -X POST "$MEDIA/v1/uploads/$TOKEN/complete?name=export-2026-03"      # 201 { "file": { … } }
```

The chunks are streamed in order through the same pipeline as a direct upload: type sniffing (the client's `Content-Type` is never trusted), the ticket's `allowedTypes`, virus scan, image normalisation, quota. On success the session is consumed and its chunks removed; `Location` points at the new file.

| Status | Meaning | What to do |
|---|---|---|
| 409 `UPLOAD_INCOMPLETE` | `details.missing` lists indexes (up to 100): never sent, or found damaged or lost on disk while assembling (every chunk is checked against its recorded checksum) | Send them, complete again |
| 415 / 413 / 422 | Type, size or image problem with the assembled file | The ticket is released and the chunks kept; fix the input or abort |
| 503 `SCAN_UNAVAILABLE` | clamd unreachable | Retry `complete` later; nothing has to be re-sent |
| 401 `INVALID_TICKET` | Completed, aborted or expired | Open a new session |

## 5. Abort

```bash
curl -s -X DELETE $MEDIA/v1/uploads/$TOKEN     # 204
```

Removes the chunks now. Without it the hourly maintenance removes the chunks of every expired session (`uploads` in its result).

## Rules in one place

- Wrong chunk length: `400 CHUNK_SIZE_MISMATCH` with `details.expectedBytes`. A chunk longer than planned is drained up to 1 MiB past the limit and refused, beyond that the stream is cut.
- A service that crashes during `complete` releases the session at its next start: complete again, nothing has to be re-sent. A file that was stored has always used its session up.
- Index past the plan: `400 INVALID_ARGUMENT`.
- A plain ticket on the session routes: `400 NOT_CHUNKED`; a session on the plain `PUT /v1/uploads/:token`: `400 INVALID_ARGUMENT`.
- Chunks live under `DATA_DIR/uploads/<sha256 of the token>/<index>`; the token itself is never written to disk.
- The console uploader switches to a session for any file larger than one chunk, so large files never tie up one request.
