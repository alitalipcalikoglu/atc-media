# Search and tags

Scenario: thousands of files, and someone needs "the hero banner from the March campaign" without knowing its id.

## Tags

Attach up to 20 tags per file, each 1..40 characters, no commas or control characters (`invoice`, `2026-03`, `hero`, `Kunde A`). They are stored as given (trimmed) and compared exactly.

```bash
# on upload: comma separated
curl -s -X PUT "$MEDIA/v1/files?name=hero.jpg&tags=hero,campaign-2026-03" -H "Authorization: Bearer $KEY" --data-binary @hero.jpg
# with a ticket
curl -s -X POST $MEDIA/v1/uploads -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -d '{ "tags": ["avatar"] }'
# later: PATCH replaces the whole set, [] clears it
curl -s -X PATCH $MEDIA/v1/files/fil_… -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -d '{ "tags": ["hero", "archived"] }'
```

Every file response carries `tags`, sorted and without duplicates. A bad tag is `400` (`VALIDATION_FAILED` for the shape, `INVALID_ARGUMENT` for more than 20).

## Finding files

All filters are query parameters of `GET /v1/files`, combine freely, and work on the trash too (`deleted=true`):

```bash
curl -s "$MEDIA/v1/files?q=hero"                       -H "Authorization: Bearer $KEY"   # name contains "hero", case and accents ignored
curl -s "$MEDIA/v1/files?tag=campaign-2026-03"         -H "Authorization: Bearer $KEY"   # exact tag
curl -s "$MEDIA/v1/files?mime=application/pdf&q=invoice" -H "Authorization: Bearer $KEY"
curl -s "$MEDIA/v1/files?sha256=9f86d08…"              -H "Authorization: Bearer $KEY"   # every file with these bytes
curl -s "$MEDIA/v1/files?q=hero&deleted=true"          -H "Authorization: Bearer $KEY"   # the trash
```

- `q` matches a substring of the name with case and accents ignored: `sirket`, `ŞİRKET` and `Şirket` find the same files, and `ı`, `I`, `İ` and `i` are one letter. The folded name is stored in `name_norm` and kept in step on rename; `%` and `_` are literal characters.
- `mime` is the sniffed type, never the client's `Content-Type`.
- `sha256` answers "where else is this content": two uploads of identical bytes are two files sharing one blob.
- Paging is unchanged: `limit` (1..100) and `nextCursor`; send the same filters with the cursor.
- Scope is unchanged: a key sees its own files, an admin key every key's (`owner`, `endUser` and `unassigned=true` narrow).

## Dedupe awareness with tags

Tags belong to the file, not the bytes: two files with the same `sha256` can carry different tags, and deleting one leaves the other's tags alone.
