# Dead events

A file event for atc-webhook-out that failed 20 times (about two hours) is *dead*: it is not retried by itself and holds nothing up. `media_outbox{state="dead"}` on `/metrics` counts them, and the service logs an error for each. All calls here need an `admin` key, because the events name the files of every key.

## See them

```bash
curl -s -H "Authorization: Bearer $ADMIN_KEY" "$MEDIA/v1/outbox/dead?limit=50"
```

```json
{ "items": [ { "seq": 17, "type": "file.created", "data": { "id": "fil_…", "name": "hero.jpg", "…": "…" }, "attempts": 20,
  "lastError": "atc-webhook-out responded 503", "createdAt": "2026-10-16T09:00:00.000Z", "deadAt": "2026-10-16T11:10:00.000Z" } ], "nextCursor": null }
```

Newest first; pass `nextCursor` as `cursor` for the next page.

## Send them again

Fix the cause first (`lastError`), then:

```bash
curl -s -X POST -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  $MEDIA/v1/outbox/dead/requeue -d '{"seqs":[17,18]}'   # { "requeued": 2 }
curl -s -X POST -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  $MEDIA/v1/outbox/dead/requeue -d '{"all":true}'       # { "requeued": 5 }
```

Each gets a new set of attempts and goes out with the next pass, in `seq` order. A `seq` that is not dead is skipped, so repeating the call is harmless. The call is audited as `atc-media.outbox.requeue`.

## Pitfalls

- Send either `seqs` (at most 500) or `all: true`; anything else is `400 VALIDATION_FAILED`.
- The idempotency key towards atc-webhook-out stays the same (`atc-media:<event id>`), so an event it had accepted after all is not fanned out twice.
- Later events of the same file may have been delivered while this one was dead: a consumer can now see `file.created` after `file.deleted`. Read the file (`GET /v1/files/:id`) when the order matters.
- Dead events are deleted 7 days after their last attempt.
