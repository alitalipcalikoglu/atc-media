# File events

Set both variables to publish every file change to atc-webhook-out; leave both empty for none:

```
WEBHOOK_OUT_URL=https://hooks.example.com
WEBHOOK_OUT_API_KEY=<a publish key of atc-webhook-out>
WEBHOOK_OUT_TIMEOUT_MS=10000
```

Subscribers register with atc-webhook-out for the event types they want (`POST /v1/subscriptions` there); media never calls them directly.

## Events

| Type | When |
|---|---|
| `file.created` | A file was stored (direct `PUT`, ticket, or a completed chunked session) |
| `file.updated` | Visibility, name, tags or the owner changed |
| `file.deleted` | Soft delete: the file is in the trash |
| `file.restored` | Brought back from the trash |
| `file.purged` | The row is gone for good: `DELETE …?permanent=true`, or the grace-period purge of the hourly maintenance |

```json
{ "type": "file.deleted",
  "data": { "id": "fil_…", "name": "hero.jpg", "mime": "image/jpeg", "size": 48213, "width": 1600, "height": 900,
            "sha256": "9f86d08…", "visibility": "private", "owner": "shop-backend", "endUser": null, "tags": ["hero"],
            "createdAt": "2026-09-16T04:08:28.000Z", "deletedAt": "2026-09-17T09:00:00.000Z" } }
```

`owner` is the key id, `endUser` the user it acted for (null for a key's own files). `data` is the file view without `urls`: a signed URL in an event would outlive its purpose, so a subscriber that needs the bytes asks `POST /v1/files/:id/urls` with its own key.

## Guarantees

- Without `WEBHOOK_OUT_URL` no event is written. Switching it off later keeps undelivered events 7 days, then drops them.
- The event row is written in the same database transaction as the change (`FileStore` does both), so there is never a change without its event or an event without its change.
- Delivery is at least once, roughly in order: a background pass every 2 seconds sends due events oldest first with `Idempotency-Key: atc-media:<event id>` (a random id stored with the event, so a restored database never repeats a key), so atc-webhook-out fans out a retried event once. A failed event backs off (1 s doubling, capped at 10 minutes) and gives up after 20 attempts; it delays later events only until the next pass.
- `media_outbox{state="pending"}` and `media_outbox{state="dead"}` on `/metrics` show the backlog and the given-up events. Delivered and dead rows are kept 7 days; [dead-events.md](dead-events.md) shows how to see and resend the dead ones.
- Shutdown waits for the pass in flight (`WEBHOOK_OUT_TIMEOUT_MS` is part of the force-exit budget).
