# Operations

## Probes

```bash
curl -s $MEDIA/health   # {"status":"ok"}
curl -s $MEDIA/ready    # {"status":"ok"} when SQLite answers and the data directory is writable; 503 otherwise (cached 30 s)
```

## Metrics

```bash
curl -s $MEDIA/metrics -H "Authorization: Bearer $KEY"
```

Any key works except one with the `enduser` flag (`403 FORBIDDEN`): the numbers are totals over every owner.

```
media_files 12873
media_blobs 12411
media_stored_bytes 9184373122
media_uploads_total 41
media_downloads_total 90211
media_downloaded_bytes_total 11223344556
media_chunked_uploads 2
media_outbox{state="pending"} 0
media_outbox{state="dead"} 0
media_process_uptime_seconds 86400
```

`media_chunked_uploads` counts open (not completed, not expired) chunked sessions; `media_outbox` appears only with `WEBHOOK_OUT_URL` set. Alert on `media_outbox{state="dead"}` above 0 ([dead-events.md](dead-events.md)). `audit_forward_*` shows whether audit events reach the audit service.

`media_files - media_blobs` is how many uploads were deduplicated.

## Environment

Required: `MEDIA_API_KEYS`, `PUBLIC_BASE_URL`, `SIGNING_SECRET`. Full list: [.env.example](../.env.example).

- `PUBLIC_BASE_URL` must be the origin browsers use (gateway or CDN hostname); it is embedded in every returned URL.
- `CORS_ORIGINS` lists the pages allowed to upload with tickets or fetch cross-origin.
- One `MEDIA_API_KEYS` entry per caller.

## Disk layout

```
DATA_DIR/
  tmp/                   in-flight uploads (wiped on start)
  uploads/<token hash>/  chunks of resumable sessions (kept across restarts, removed on complete, abort or expiry)
  objects/ab/cd/<sha256> originals
  variants/<sha256>/     thumb.<version>.webp, medium.<version>.webp, …
```

Variants can be deleted at any time; they are regenerated on demand. `<version>` is a fingerprint of the preset and `VARIANT_QUALITY`: after a change of either, every image is made again when it is next requested and its old version is removed. The ETag changes with it, but URLs do not, so browsers and CDNs that hold a public variant may keep it for its `max-age` of a year; use a new preset name when they must switch at once. Objects must not be touched by hand.

## Process manager

```bash
pm2 start ecosystem.config.cjs
pm2 reload media
```

`max_memory_restart` is 600 MB because large images are decoded in memory; `kill_timeout` 65 s lets uploads and downloads finish.

## Docker

```bash
docker build -t atc-media .
docker run -d -p 3003:3003 -v atc-media-data:/data --env-file .env atc-media
```

`/data` holds both `media.db` and the files; back it up as a unit.

## Backups

```bash
sqlite3 data/media.db ".backup 'media-$(date +%F).db'"
rsync -a data/files/objects/ backup-host:/backups/media/objects/
```

Objects are immutable, so incremental sync is cheap. Variants need no backup.

## Putting a CDN in front

Public URLs are immutable-cacheable for a year; point a CDN at `/files/` and set `PUBLIC_BASE_URL` to the CDN hostname. Private (signed) URLs are `no-store` and pass through.
