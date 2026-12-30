# media examples

Scenario-driven walkthroughs of every feature. Requests to `/v1/*` need `Authorization: Bearer <secret>` from `MEDIA_API_KEYS`; delivery under `/files/…` and ticket uploads and chunked sessions under `/v1/uploads/:token` need no key. Base URL below is `http://localhost:3003`.

| Example | Shows |
|---|---|
| [Upload a file](upload.md) | Raw-body `PUT`, naming, visibility, what gets rejected |
| [Download, variants and caching](download-and-variants.md) | Public URLs, preset variants, ETag, Range, HEAD, headers |
| [Private files and signed URLs](private-files-and-signed-urls.md) | Time-limited signatures, refreshing them, switching visibility |
| [Direct browser uploads with tickets](browser-upload-tickets.md) | Backend issues a ticket, the page uploads without proxying, CORS |
| [Manage files](manage-files.md) | List, get, rename, soft delete, trash, restore, permanent delete |
| [Files of end users](end-user-files.md) | A gateway key with the `enduser` flag, `X-User-Id`, per-user quota, assigning older files |
| [Search and tags](search-and-tags.md) | `q=`, `mime=`, `sha256=`, `tag=` filters; tags on upload and PATCH |
| [Chunked (resumable) uploads](chunked-uploads.md) | Sessions with `totalBytes`, parallel chunks, resume, complete, abort, expiry |
| [Image normalisation and limits](image-normalisation.md) | EXIF stripping, orientation, pixel bombs, dedupe |
| [Storage quotas](quotas.md) | Per-key quotas, the free-space guard, reading usage |
| [Virus scan and quarantine](virus-scan.md) | ClamAV scan on upload, `INFECTED`, admin keys, listing and deleting quarantined uploads |
| [Operations](operations.md) | Health, readiness, metrics, environment, PM2, Docker, backups |
| [Audit events](audit-events.md) | Which write actions are forwarded to the audit service, event shape, configuration |
| [File events](file-events.md) | `file.created|updated|deleted|restored|purged` to atc-webhook-out, delivery guarantees |
| [Dead events](dead-events.md) | Listing and requeuing file events that used up their delivery attempts |

Set up once:

```bash
export MEDIA=http://localhost:3003
export KEY=<your secret from MEDIA_API_KEYS>
```
