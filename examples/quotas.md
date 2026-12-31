# Storage quotas

One key can fill the disk. Two guards stop that.

```bash
KEY_QUOTA_BYTES=atc-export:5368709120,atc-render:1073741824   # 5 GiB and 1 GiB
DEFAULT_QUOTA_BYTES=2147483648                                 # every other key: 2 GiB (0 = unlimited)
MIN_FREE_BYTES=2147483648                                      # refuse uploads below 2 GiB free on the data volume
```

## What counts

The bytes of the live files a key owns. Each file counts its full size, also when its bytes are shared with another file (deduplication saves disk, it does not give anyone extra quota). Soft-deleted files stop counting at once. Chunks of open upload sessions count when the next chunk is checked, until the session is completed, aborted or swept after its expiry; `usedBytes` of `/v1/usage` shows files only. Image variants are not counted (they are derived and regenerable).

## Keys that act for end users

For a key with the `enduser` flag the number is the quota of **each user**, and startup requires one. An end user is not a trusted caller, so their trash and quarantined uploads (`retainedBytes`) may hold at most one more quota; what is above that counts against new uploads until the grace period removes it. The sum over all users is not limited here: set `MIN_FREE_BYTES`, and limit registrations.

## What happens at the limit

An upload that would take the key over its quota is refused (nothing is kept) with `507`, before the first byte when the request has a `Content-Length`, else while it streams. Uploads running at the same time share the quota from their first byte: one that does not fit next to the others is refused, also when one of them fails later. Retry it then:

```json
{ "error": { "code": "QUOTA_EXCEEDED", "message": "this upload would exceed the storage quota of 5368709120 bytes", "details": { "quotaBytes": 5368709120, "usedBytes": 5368000000 } } }
```

Bringing a file back from the trash (`POST /v1/files/:id/restore`) is checked the same way, against the quota of the key that owns it.

`STORAGE_FULL` (also `507`) means the volume itself has less than `MIN_FREE_BYTES` free, or would have once every running upload has written what it announced, after this chunk or after assembling this session (which needs the file's size a second time until its chunks are removed). A plain upload ticket is checked when the browser uploads, not when it is issued; a chunked session when it is opened, on every chunk and on `complete`.

## Reading usage

```bash
curl -s -H "Authorization: Bearer $KEY" $MEDIA/v1/usage
# { "keyId": "atc-export", "endUser": null, "usedBytes": 2310000000, "retainedBytes": 0, "quotaBytes": 5368709120, "maxUploadBytes": 20971520 }
```

`/metrics` has `media_stored_bytes` (all originals) and, with `MIN_FREE_BYTES` set, `media_storage_free_bytes`.

Pitfalls:
- Another service's quota (export files, backups, rendered PDFs) fills up silently: the service records the upload failure (`media_error` on a backup, a failed export job). Watch `usedBytes` against `quotaBytes`.
- A quota is per key id: two services sharing a key share the quota (unless it acts for end users, then each user has one).
