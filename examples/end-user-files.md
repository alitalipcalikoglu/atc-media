# Files of end users

Scenario: signed-in users of a shop upload and manage their own files through atc-gateway. The gateway verifies the access token and calls media with one key for everybody, so the key alone cannot say whose file it is. The user can: the gateway puts the verified id into `X-User-Id`.

## Configure

```bash
MEDIA_API_KEYS=atc-gateway:<64 hex>:readwrite:enduser,shop-backend:<64 hex>,ops:<64 hex>:admin
KEY_QUOTA_BYTES=atc-gateway:209715200      # 200 MiB for each user
MIN_FREE_BYTES=2147483648
```

The 4th field `enduser` marks a key that acts for end users. Startup refuses it with the `admin` role (or in `ADMIN_KEYS`) and without a quota.

In the gateway's `routes.json` the route has `"auth": "user"` and `"injectApiKey": "MEDIA_API_KEY"`; nothing else is needed, it always sends `X-User-Id` on such a route and drops what a client sent.

## What a user gets

```bash
curl -X PUT "$MEDIA/v1/files?name=cv.pdf" -H "Authorization: Bearer $GATEWAY_KEY" -H "X-User-Id: usr_ana" --data-binary @cv.pdf
```

`201` with `{ "file": { "id": "fil_…", "owner": "atc-gateway", "endUser": "usr_ana", … } }`.

| Request with the same key and `X-User-Id: usr_ben` | Answer |
|---|---|
| `GET /v1/files` | Only Ben's files; `owner`, `endUser` and `unassigned` are ignored |
| `GET`, `PATCH`, `DELETE /v1/files/<Ana's id>`, `POST …/restore`, `POST …/urls` | `404 NOT_FOUND`, the same as for an id that does not exist |
| Any request on Ana's upload ticket or chunked session | `401 INVALID_TICKET`, the same as for an unknown token |
| `GET /v1/usage` | Ben's bytes and Ben's quota |
| `GET /metrics` | `403 FORBIDDEN` |

`RATE_LIMIT_MAX` also counts per user. Public files (`/files/<id>/original`) and signed URLs need neither key nor user, and an upload ticket sent straight from a browser needs only its token.

## The header

| Key | `X-User-Id` | Answer |
|---|---|---|
| with `enduser` | missing | `400 END_USER_REQUIRED` |
| with `enduser` | empty, sent twice, or not 1..128 of `A-Z a-z 0-9 . _ : @ \| -` | `400 END_USER_INVALID` |
| any other | present | `403 END_USER_NOT_ALLOWED` |

The last line is on purpose. A gateway whose key lost its flag would otherwise keep working and store every user's files under one shared owner; this way the first request fails and names the reason.

## Files from before

Files stored through the key before it had the flag have no end user. Only admin keys see them:

```bash
curl "$MEDIA/v1/files?owner=atc-gateway&unassigned=true&limit=100" -H "Authorization: Bearer $ADMIN_KEY"
```

Look the user up in your application (it knows which record holds which file id), then assign the file:

```bash
curl -X PUT "$MEDIA/v1/files/$ID/owner" -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' -d '{ "endUser": "usr_ana" }'
# { "file": { …, "owner": "atc-gateway", "endUser": "usr_ana" }, "previous": { "owner": "atc-gateway", "endUser": null } }
```

Add `"owner": "<key id>"` to move it to another key too, or send `"endUser": null` to take it back from the user. `400 INVALID_ARGUMENT` means the key does not exist or does not act for end users, `507 QUOTA_EXCEEDED` that the file does not fit that user's quota. The change is audited (`atc-media.file.assign`) and sent as `file.updated`.

## Pitfalls

- Give the flagged key to the gateway only. Whoever holds it can name any user.
- The user id is compared exactly, letter case included.
- Every user has the whole quota; the sum is not limited here. Keep `MIN_FREE_BYTES` set and limit registrations.
- An end user's trash and quarantined uploads may hold one more quota. Uploading and deleting in a loop ends in `507 QUOTA_EXCEEDED` until `DELETE_GRACE_DAYS` has passed.
- Removing the flag later hides the users' files from the key again: they stay with their users and admin keys.
