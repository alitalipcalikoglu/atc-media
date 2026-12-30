# Audit events

Set both variables to forward events to the audit service (repository `atc-audit`); leave both empty to keep the service silent:

```
AUDIT_URL=http://10.0.0.5:3005
AUDIT_API_KEY=<the media key from AUDIT_API_KEYS, role write>
```

The key id becomes the event `source` on the audit side. Events are buffered in memory (up to 5 000), flushed every 2 seconds in batches of 200, retried with backoff and idempotent ids, and kept while the audit service refuses the key or cannot be reached; only events it finds invalid are dropped, with a log line. A request is never slowed down or failed by auditing.

## Actions

One event per completed write request, `outcome: "success"` for 2xx, `outcome: "denied"` when the key's role refused it (403). Failed validations and other errors are not audit events.

| Action | Request |
|---|---|
| `atc-media.file.upload` | `PUT /v1/files` |
| `atc-media.file.update` | `PATCH /v1/files/:id` |
| `atc-media.file.delete` | `DELETE /v1/files/:id` (soft delete) |
| `atc-media.file.purge` | `DELETE /v1/files/:id?permanent=true` (admin; `denied` when another role tries) |
| `atc-media.file.restore` | `POST /v1/files/:id/restore` |
| `atc-media.file.assign` | `PUT /v1/files/:id/owner` (admin; `meta`: `owner`, `endUser`, `previous`) |
| `atc-media.upload.ticket` | `POST /v1/uploads` (`meta.chunked` carries the chunk plan of a session) |
| `atc-media.quarantine.delete` | `DELETE /v1/quarantine/:id` |
| `atc-media.outbox.requeue` | `POST /v1/outbox/dead/requeue` (`meta`: `seqs` or `all`, `requeued`) |

For `atc-media.upload.ticket` the target is `{ type: "ticket", id: <sha256 hex of the token> }`, the same hash the ticket is stored under. The plaintext token is never forwarded. The ticket-credential routes (`PUT /v1/uploads/:token`, the chunk, complete and abort routes) have no API key and therefore no actor; they are not audit events. The file they create is visible through its `file.created` event ([file-events.md](file-events.md)) and the audit trail of the ticket that allowed it.

## Event shape

```json
{
  "id": "0f1a…",
  "at": "2026-09-17T10:00:00.000Z",
  "action": "atc-media.file.upload",
  "outcome": "success",
  "actor": { "type": "apikey", "id": "atc-console" },
  "target": { "type": "…", "id": "…" },
  "ip": "203.0.113.7",
  "userAgent": "…",
  "requestId": "…",
  "meta": { "…": "…" }
}
```

For a key that acts for end users the actor is still the key; `meta.endUser` names the user of a successful request. `meta` carries the request patch or a summary (counts) where useful; secrets never appear in it. Query the audit service by `source=atc-media`, `actionPrefix=atc-media.` or by target to reconstruct what happened to an entity.
