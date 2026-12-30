# Manage files

All under `/v1/files`, scoped to the API key that uploaded: another key sees `404`.

## List

```bash
curl -s "$MEDIA/v1/files?limit=50" -H "Authorization: Bearer $KEY"
curl -s "$MEDIA/v1/files?limit=50&cursor=<nextCursor>" -H "Authorization: Bearer $KEY"
```

Newest first; soft-deleted files are not listed. `limit` 1..100, default 20. Filters (`q`, `mime`, `sha256`, `tag`): [search-and-tags.md](search-and-tags.md).

## Get

```bash
curl -s $MEDIA/v1/files/fil_mgx1k2ab… -H "Authorization: Bearer $KEY"
```

## Rename / change visibility / tags

```bash
curl -s -X PATCH $MEDIA/v1/files/fil_mgx1k2ab… -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{ "name": "hero-banner", "visibility": "private", "tags": ["hero"] }'
```

The extension is kept consistent with the real type (`hero-banner.jpg`). `tags` replaces the whole set. Empty patch → `400`.

## Delete with a safety net

```bash
curl -s -X DELETE $MEDIA/v1/files/fil_mgx1k2ab… -H "Authorization: Bearer $KEY"     # 204
curl -s $MEDIA/files/fil_mgx1k2ab…/original -o /dev/null -w '%{http_code}\n'          # 404 immediately
```

The bytes stay for `DELETE_GRACE_DAYS` (default 7). Undo within that window:

```bash
curl -s -X POST $MEDIA/v1/files/fil_mgx1k2ab…/restore -H "Authorization: Bearer $KEY"  # 200 {"file":{…}}
```

Files in the trash do not count toward the quota, so a file that no longer fits its owner's quota stays there: `507 QUOTA_EXCEEDED`. Free space first, then restore.

After the grace period the hourly maintenance removes the row and, if no other file shares the same bytes, the object and its variants from disk. Set `DELETE_GRACE_DAYS=0` for removal at the next hourly run.

## Dedupe awareness

Two uploads of identical bytes are two files with one blob (`sha256` equal). Deleting one leaves the other intact; the bytes go only when the last reference is purged.

## Browsing the trash

```bash
curl -s "$MEDIA/v1/files?deleted=true" -H "Authorization: Bearer $KEY"
```

Soft-deleted files that have not been purged yet, newest first, with `deletedAt` set and `urls` null; `POST /v1/files/:id/restore` brings one back. The search filters work here too (`?deleted=true&q=hero`). Admin keys see every key's trash (`owner` and `endUser` narrow). Deleted files are not served and do not count toward the quota.

## Delete for good, now

```bash
curl -s -X DELETE "$MEDIA/v1/files/fil_mgx1k2ab…?permanent=true" -H "Authorization: Bearer $ADMIN_KEY"   # 204
```

Admin keys only (`403 FORBIDDEN` for everyone else). Removes the row and its tags at once and, when no other file shares the bytes, the object and every variant; works on a live file and on one already in the trash. There is no undo. The audit action is `atc-media.file.purge`, and subscribers get `file.purged` ([file-events.md](file-events.md)). A `sha256` shared with another file keeps its bytes: the hard delete runs the same two-phase mark/finalize protocol as the grace-period purge, scoped to that one blob.
