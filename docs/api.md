# HTTP API

Base URL: same-origin in production, `http://127.0.0.1:8080` in development
(Vite proxies `/api` → backend).

All requests/responses are JSON unless noted. Errors use the envelope
`{ "error": "<message>" }` with an appropriate HTTP status.

## Authentication

### `POST /api/auth/register`

Request:
```json
{
  "username": "alice",
  "auth_verifier": "<hex>",
  "kdf_salt": "<hex>",
  "server_salt": "<hex>",
  "encrypted_master_key": "<base64 AES-GCM ciphertext>",
  "encrypted_master_key_nonce": "<base64 12-byte IV>"
}
```

Response `200`:
```json
{
  "user_id": "uuid",
  "username": "alice",
  "device_id": "uuid",
  "encrypted_master_key": "<base64>",
  "encrypted_master_key_nonce": "<base64>",
  "kdf_salt": "<hex>",
  "tokens": {
    "access_token": "<jwt>",
    "refresh_token": "<refresh credential>",
    "expires_in": 28800,
    "session_expires_at": 1800000000
  }
}
```

Returns `403` when `[security] allow_registration = false` in `config.toml`
(the instance is locked down; login still works for existing users).

### `POST /api/auth/login`

```json
{ "username": "alice", "auth_verifier": "<hex>", "device_name": "laptop" }
```

Same response shape as register.

### `POST /api/auth/prelogin`

```json
{ "username": "alice" }
```

Response `200`:
```json
{ "kdf_salt": "<hex>", "server_salt": "<hex>" }
```

Returns `404` if the username is unknown. The client uses `server_salt` to
derive `auth_verifier` before calling `/login`.

### `POST /api/auth/refresh`

```json
{
  "refresh_token": "<refresh credential>",
  "rotation_id": "<32 lowercase hex digits>"
}
```

Returns a new `TokenPair` with the same fields as login. Store the replacement
refresh token before issuing another refresh. Each successful exchange consumes
the previous token. Clients should serialize refreshes for a device session.

To recover a lost response, generate a random 16-byte `rotation_id` and save it
with the current refresh token before sending the request. Retrying the same
pair returns the same successor refresh token while it is still unused and the
session remains valid. Use a fresh rotation ID for the successor. Older clients
may omit `rotation_id` and exchange each refresh token once.

A password login or registration starts a device session with a fixed deadline
of **30 days** by default. An access token is valid for up to **8 hours**.
Refreshing issues a new access token and rotates the refresh token, both with
the original session deadline as their upper bound. For example, refreshing
two hours before that deadline gives the device two hours of access.
`expires_in` is the access token's remaining lifetime in seconds.
`session_expires_at` is the device session's absolute deadline in Unix seconds.

At the deadline both authenticated requests and refresh attempts return `401`,
even for a device that has stayed active. On upgrade, existing sessions keep
their original sign-in date, so a device last signed in more than 30 days ago
may immediately require a password. Signing in starts a new 30-day period. Restarting the server invalidates its access tokens. A
refresh credential can restore the session until its original deadline.

### `POST /api/auth/logout`

Hard-deletes the device row associated with the request's access token
(`DELETE FROM devices`), cascading to that device's `refresh_tokens` via the
`refresh_tokens.device_id` foreign key (`ON DELETE CASCADE`). The client
discards both tokens locally. Subsequent
authenticated requests fail the device check, including requests made with an
unexpired access token. The current device disappears from
`GET /api/devices` immediately; a new login creates a new device row. No audit
record is retained.

### Per-request device revocation check

Every authenticated endpoint (`/api/files*`, `/api/folders*`, `/api/shares*`
auth scopes, `/api/devices*`, `/api/storage-decoration`, `/api/auth/logout`) verifies the JWT signature
**and** that the `dev` claim references a `devices` row that still exists and
is owned by the `sub` user. A deleted device receives `401` on its next
authenticated request or refresh.

## Public configuration

### `GET /api/config`

No auth required. Surfaces non-secret runtime flags so the browser can adapt
its pre-auth UI (e.g. hide the registration form on a locked-down instance).

Response `200`:
```json
{ "allow_registration": true }
```

`allow_registration` mirrors `[security] allow_registration` in `config.toml`
(defaults to `true`).

## Devices

All `/api/devices*` endpoints require `Authorization: Bearer <access_token>`.

### `GET /api/devices`

Lists the caller's active device sessions in descending order of creation time.
A session disappears from the list when it expires or the device is revoked. The client
identifies the "current" device by comparing `id` to the `device_id` returned
from its last login/register (persisted in IndexedDB).

Response:
```json
{
  "devices": [
    {
      "id": "uuid",
      "name": "Chrome 120 · macOS",
      "ip_address": "2001:db8::42",
      "last_seen_at": "2026-06-25T10:00:00Z",
      "created_at": "2026-06-20T08:00:00Z"
    }
  ]
}
```

The server derives `name` from the client's `User-Agent`. The native Android
client reports its installed app version and Android release, for example
`DragonFox Drive 0.1.0-preview.7 · Android 15`. Older clients did not report
an app version. The web device list labels those sessions without guessing one.

`ip_address` is the most recently recorded IPv4 or IPv6 address for that
session. Registration and login record it immediately. Authenticated
requests and successful token refreshes update the address when it changes.
For otherwise unchanged devices, activity timestamps are refreshed at most
once per minute. Older rows with no observation return `null`. Logging out
or revoking a session deletes its row and address.

By default the server records the TCP peer. Behind a reverse proxy such as
Caddy, set `trusted_proxies` under `[server]` to the source addresses or CIDRs
of the proxies connecting to this server. For example, a Caddy instance that
connects over loopback can use this configuration:

```toml
[server]
trusted_proxies = ["127.0.0.1", "::1"]
```

The equivalent Docker environment variable is
`DRAGONFOX__SERVER__TRUSTED_PROXIES=127.0.0.1,::1`.

For requests from a trusted peer the server reads `X-Forwarded-For` from
right to left, skipping trusted proxies. With containers, use the proxy's
address as seen by the backend. Clients connecting directly keep their TCP
peer address.

### `DELETE /api/devices/:id`

**Hard-deletes** a device: `DELETE FROM devices` and cascades to all of that
device's `refresh_tokens` via the foreign key (`ON DELETE CASCADE`). The device
disappears from `GET /api/devices` immediately. No audit record is retained.
Returns `400` if `:id` is the caller's current device (`use
POST /api/auth/logout` instead). Returns `404` if the device does not exist or
is not owned by the caller.

Response: `{ "ok": true }`.

## Local storage decoration

### `GET /api/storage-decoration` and `PUT /api/storage-decoration`

Both routes require a device bearer token. GET returns the account's policy.
PUT accepts the complete policy and returns the saved value. Defaults are

```json
{ "shape": false, "meanKiB": 1024, "stdKiB": 256, "carrier": "raw" }
```

- `shape` enables independent sampling from a truncated normal distribution. Use integer `stdKiB` from 0 to 2048. Zero requests a fixed target at `meanKiB`.
- Optional integers `minKiB` and `maxKiB` default to 64 and 4096 respectively. Responses omit each bound at its default. All policies must satisfy `64 ≤ minKiB ≤ meanKiB ≤ maxKiB ≤ 4096`. With shaping enabled, the inclusive limits apply to each final object including headers and padding. The server rejects a range that cannot fit a complete object in the selected format. Disabling shaping leaves the limits inactive.
- `carrier` accepts `raw`, `png`, `bmp`, `avi` or `pdf`. Media carriers embed ciphertext and any random padding in pixel samples. Store objects byte for byte. Image optimization and video transcoding can destroy data.
- `dense` is an optional boolean. Omission means false, including for old policies. Set it to true to use 8 bits per color sample for media. The server rejects true with `raw` and omits the field when false.

- `flat` is an optional boolean, omitted when false. By default the first two hex digits of each local object name select a directory below `<data_dir>/blobs/`. Set `flat` to true to write directly into `blobs/`.

Encrypted folders and logical moves never affect physical paths. Existing
flat objects and legacy shards remain readable at their recorded locations.
No migration is required when switching this option.

File creation snapshots the policy. A later change affects future files only,
including uploads from Android. Resume and in-place edits use the original
policy. Storage settings, mapping and lengths are visible to the server.
Back up the database and blob directory together. The server reconstructs the
same AES-GCM ciphertext for normal downloads and public shares. External
libraries use their own client-side settings in their encrypted catalogs.

## Files

All `/api/files*` endpoints require `Authorization: Bearer <access_token>`.

> **Note:** `/api/stream/:id` is a **virtual** URL handled entirely by the
> browser's Service Worker; it never reaches the backend. The SW serves the
> browser's Range requests by fetching and decrypting
> `GET /api/files/:id/chunks/:idx`. See [docs/streaming.md](streaming.md).

### `GET /api/files`

Response:
```json
{ "files": [ { "id": "...", "status": "ready", ... } ], "snapshot": "17" }
```

Only opaque metadata; the manifest itself is encrypted.

### `POST /api/files`

```json
{
  "total_size": 12345678,
  "chunk_count": 1,
  "encrypted_file_key": "<base64>",
  "encrypted_file_key_nonce": "<base64>"
}
```

For a zero-byte file, send `total_size: 0` and `chunk_count: 1`.
Upload its authenticated empty ciphertext to chunk 0 before finalizing.

Response:
```json
{ "id": "uuid", "upload_url": "/api/files/uuid/chunks/{idx}" }
```

`total_size` must be `<= limits.max_file_bytes` (default 10 GiB) or the server
responds `413`.

The file and folder listing responses include an opaque `snapshot` of that list’s IDs and revisions. A client creating or moving a file or folder can pass the folder listing’s token as `expected_folder_snapshot`. A recursive folder deletion can pass both `expected_folder_snapshot` and `expected_file_snapshot` from the listings used to compute its deletion set. If either list has changed, the server returns `409` before applying the operation. Older clients may omit these fields.

### `PUT /api/files/:id/manifest`

For a rename, clients can send the file’s `updated_at` as `expected_updated_at`. The same guard is supported by `PATCH /api/files/:id` for a move. A stale revision returns `409`, allowing the client to reload the file before retrying.


```json
{
  "encrypted_manifest": "<base64>",
  "encrypted_manifest_nonce": "<base64>"
}
```

Overwrites the stored manifest blob. The server treats it as opaque; clients
also use this endpoint to rename a file (the filename lives encrypted inside
the manifest, so renaming is a full manifest rewrite).

### `GET /api/files/:id/manifest`

Returns the stored (still-encrypted) manifest blob + nonce.

### `GET /api/files/:id/chunks`

Returns the indices of chunks already stored on the server, plus the file's
declared `chunk_count` and current `status`. Used by clients to reconcile
resumable uploads (skip already-uploaded chunks).

Response:
```json
{ "indices": [0, 1, 3], "chunk_count": 10, "status": "pending" }
```

Returns `404` for an unknown id or a non-owner.

### `PUT /api/files/:id/chunks/:idx`

`Content-Type: application/octet-stream`. The request body is the raw
encrypted chunk bytes. The server writes one or more immutable objects
with opaque names directly under `<data_dir>/blobs/` and
publishes their ordered mapping in SQLite. The index must be within the
pending file's declared chunk count. A finalized file rejects further PUTs.
Responds `413` if the body exceeds `limits.max_chunk_bytes` (default 8 MiB).

### `GET /api/files/:id/chunks/:idx`

Returns the full encrypted chunk after reassembly. The client can request
individual chunks by index to satisfy a range read.

### `POST /api/files/:id/finalize`

Marks the file as `ready` after all chunks have been uploaded. Server verifies
the expected chunk count.

### `PUT /api/files/:id/content`

Atomically replace a **ready, single-chunk** file's content in place (used by
the web client's text editor). The client re-encrypts with a fresh iv_base
and content_id under the file's existing file_key, and submits everything in
one request, so the file id **and existing share links** survive the edit.

Request body (JSON):

```json
{
  "total_size": 1234,
  "encrypted_file_key": "base64",
  "encrypted_file_key_nonce": "base64",
  "encrypted_manifest": "base64",
  "encrypted_manifest_nonce": "base64",
  "chunk": "base64 ciphertext of the single chunk",
  "expected_updated_at": "RFC-3339 stamp the client last saw"
}
```

Response: `{ "ok": true, "updated_at": "<new RFC-3339 stamp>" }`.

Errors: `404` unknown/non-owned id; `400` file not ready, not single-chunk,
`total_size` 0, or invalid base64; `409` `expected_updated_at` no longer
matches (edited elsewhere — reload and retry); `413` `total_size` over the
2 MiB replace cap or ciphertext over `max_chunk_bytes`.

The server writes the new immutable objects first. Their mapping
and the new encrypted manifest are committed in one transaction. The server
then removes retired objects and retries interrupted cleanup at startup.

### `DELETE /api/files/:id`

**Hard** delete: removes the file's metadata row and all of its chunks on
disk. (Aligned with the folder cascade delete in `DELETE /api/folders/:id` —
there is no soft-delete / trash.) Returns `404` if the id is unknown or not
owned by the caller.

### `POST /api/files/delete-selection`

Use this endpoint to complete a move from local storage to an external
library. First copy the selection and verify the destination contents.
Supply the two local listing snapshots used to plan the copy and the
external catalog revision containing the verified copies.

```json
{
  "folder_ids": [],
  "file_ids": ["62f68c61-33dc-481f-91bb-165f524a1596"],
  "expected_folder_snapshot": "4",
  "expected_file_snapshot": "17",
  "destination": {
    "library_id": "f3ee3e9f-7249-49e9-969c-2bf99a0ef71a",
    "revision": 3
  }
}
```

All fields are required. Include every descendant ID for a folder move.
At least one array must contain an ID. The server checks both snapshots
and the active destination revision for the same account in one write
transaction. A stale snapshot, changed revision or missing library returns
`409`. A missing, duplicate or unowned source ID or a file that is not ready
returns `404`. These failures preserve the entire source selection.

Successful deletion removes the listed rows and their public shares
together, then reclaims the stored objects. The response includes the counts, for example
`{"ok":true,"deleted_folders":0,"deleted_files":1}`. To recover from a lost
response, reload both listings and the destination catalog before retrying.

## Folders

All `/api/folders*` endpoints require `Authorization: Bearer <access_token>`.
Folders are zero-knowledge: the server stores only opaque encrypted blobs and
never sees names or structure. The client downloads every folder row and
builds the tree locally (see [crypto-design.md](crypto-design.md#folder-tree-p3)).

> All endpoints in this section are owner-scoped: any id the caller does not
> own returns `404`, never `403` (no information leak). A file's
> `encrypted_parent_id`/`encrypted_parent_id_nonce` columns (see
> `GET /api/files`) are `null` for a root file and point at a folder otherwise.

### `GET /api/folders`

Returns **every** folder owned by the caller — the client builds the tree.

Response:
```json
{
  "folders": [
    {
      "id": "uuid",
      "encrypted_parent_id": "<base64 or null>",
      "encrypted_parent_id_nonce": "<base64 or null>",
      "encrypted_folder_key": "<base64>",
      "encrypted_folder_key_nonce": "<base64>",
      "encrypted_name": "<base64>",
      "encrypted_name_nonce": "<base64>",
      "encrypted_type": null,
      "encrypted_type_nonce": null,
      "created_at": "2026-06-22T10:00:00Z",
      "updated_at": "2026-06-22T10:00:00Z"
    }
  ],
  "snapshot": "4"
}
```

`encrypted_parent_id` is `null` for a root folder. It is encrypted with
`master_key` (never the folder's own key); `encrypted_folder_key` is wrapped
by the parent folder's `folder_key` (or `master_key` for a root folder);
`encrypted_name` is encrypted with the folder's own `folder_key`.

Clients infer the view from the ready files directly inside each folder. An
explicit preference overrides inference. For an override, encrypt the six
UTF-8 bytes of `normal` or `photos` using the folder’s own AES-256-GCM key,
a fresh 12-byte nonce and no additional authenticated data. Store the
ciphertext including its authentication tag and the nonce as standard Base64.
Two nulls select automatic mode. A missing pair from an older server also
selects automatic mode. The drive root is virtual and has no preference.

### `POST /api/folders`

```json
{
  "encrypted_folder_key": "<base64>",
  "encrypted_folder_key_nonce": "<base64>",
  "encrypted_name": "<base64>",
  "encrypted_name_nonce": "<base64>",
  "encrypted_parent_id": "<base64>",
  "encrypted_parent_id_nonce": "<base64>"
}
```

For a root folder, omit `encrypted_parent_id` and `encrypted_parent_id_nonce`
(or send them as `null`).

The optional `encrypted_type` and `encrypted_type_nonce` pair can be set at creation.

The response includes the updated folder snapshot, for example
`{ "id": "uuid", "snapshot": "5" }`. Subsequent creates can pass this
value as `expected_folder_snapshot` to guard a nested import.

### `PATCH /api/folders/:id`

Renames or moves a folder, or changes its view preference. The client supplies the already re-encrypted
fields; the server does no crypto. Send only the fields you want to change:

```json
{
  "encrypted_name": "<base64>",
  "encrypted_name_nonce": "<base64>",
  "encrypted_parent_id": "<base64 or null>",
  "encrypted_parent_id_nonce": "<base64 or null>",
  "encrypted_folder_key": "<base64>",
  "encrypted_folder_key_nonce": "<base64>"
}
```

- **Folder type:** send `encrypted_type` and `encrypted_type_nonce` together, or send two nulls to restore automatic mode. A successful type update includes `"folder_type_updated": true` in the response. Omitting both keys preserves the existing preference.
- **Rename:** send `encrypted_name` + `encrypted_name_nonce`.
- **Move:** send the new `encrypted_parent_id`(+`_nonce`). On a move the
  client must re-wrap the folder's key under the new parent (or `master_key`
  for a root move), so send `encrypted_folder_key` +
  `encrypted_folder_key_nonce` too. Move to root by sending
  `encrypted_parent_id` and `encrypted_parent_id_nonce` as `null`.
- At least one field besides the implicit `updated_at` must be present, or
  the server responds `400`.
- Returns `404` if the id is unknown or not owned by the caller.

Response: `{ "ok": true }`.

### `DELETE /api/folders/:id`

Cascade **hard** delete of a folder and its entire descendant set. The server
does not know the tree shape, so the client computes the full descendant set
and lists it in the body:

```json
{
  "folder_ids": ["<root of the subtree>", "<child folder>"],
  "file_ids": ["<descendant file>"]
}
```

- The path `:id` (the deletion target) **must** appear in `folder_ids`.
- Every listed id must be owned by the caller. If any id in `folder_ids` or
  `file_ids` is not owned, the whole operation is rolled back and the server
  responds `404` (the affected row counts won't match).
- Folder rows and file rows are deleted transactionally; chunks for the
  deleted files are removed from disk afterwards.

Response:
```json
{ "ok": true, "deleted_folders": 3, "deleted_files": 5 }
```

### `PATCH /api/files/:id`

Moves a file to a new parent folder (or to root). The client supplies the
already re-wrapped `file_key` (under the new parent's `folder_key`, or
`master_key` for a root file) and the new encrypted parent pointer; the
server does no crypto.

```json
{
  "encrypted_file_key": "<base64>",
  "encrypted_file_key_nonce": "<base64>",
  "encrypted_parent_id": "<base64 or null>",
  "encrypted_parent_id_nonce": "<base64 or null>"
}
```

Move to root by sending `encrypted_parent_id` and `encrypted_parent_id_nonce`
as `null` (or omitting them). Returns `404` if the id is unknown or not owned
by the caller.

Response: `{ "ok": true }`.

## Shares

### `POST /api/shares` (auth required)

```json
{
  "file_id": "uuid",
  "share_salt": "<base64>",
  "encrypted_file_key": "<base64>",
  "encrypted_file_key_nonce": "<base64>",
  "password_hash": "<optional hex SHA-256(share_key)>",
  "expires_at": "RFC-3339 | null",
  "download_limit": <u32 | null>
}
```
Validates the file is owned, `ready`, and has a manifest; `expires_at` must be
future; `download_limit >= 1`. Response: `{ "id": "share_uuid" }`.

### `GET /api/shares` (auth required)

Query: `?file_id=<uuid>` (optional). With `file_id`, lists the caller's shares
for that file (per-file management view). Without it, lists **all** of the
caller's shares across files (settings management page). Items include
`file_id` so the client can resolve the (E2EE) file name locally; ordered by
`created_at` DESC. Metadata only — no ciphertext:

```json
{ "shares": [ { "file_id": "...", "id": "...", "state": "active|expired|exhausted|revoked",
  "requires_password": false, "expires_at": null, "download_limit": null,
  "download_count": 0, "revoked_at": null, "created_at": "..." } ] }
```

### `GET /api/shares/:id` (public)

The "open". Not found → `404`. Non-active → `200 { id, state, requires_password }`
(no key, no manifest, **no count**). Active + no password → `200` with the full
`{ share_salt, encrypted_file_key(+_nonce), encrypted_manifest(+_nonce),
requires_password:false, state:"active" }` **and increments `download_count`**.
Active + password → `200 { id, state:"active", requires_password:true,
share_salt }` (key withheld, **no count**).

### `POST /api/shares/:id/verify` (public)

Body: `{ "password_verifier": "<hex SHA-256(share_key)>" }`. Only for
password-protected shares (`400` otherwise). Non-active → `403`. Wrong verifier
→ `401` (no count). Match → **increments `download_count`** and returns
`{ state:"active", encrypted_file_key(+_nonce), encrypted_manifest(+_nonce) }`.

### `GET /api/shares/:id/chunks/:idx` (public)

Checks the share is **not revoked and not expired** (intentionally NOT
`exhausted`: exhaustion only blocks new opens, not in-flight streams) and the
file is `ready`, then returns raw encrypted bytes (Range supported). Does not
require the password — chunks are opaque ciphertext. Does not increment.

### `DELETE /api/shares/:id` (auth required)

Sets `revoked_at` (soft). `404` if not the owner.

### `DELETE /api/shares/:id/purge` (auth required)

Hard-deletes the share row (distinct from the soft revoke above, which keeps
the row for audit). `404` if not the owner or missing. The link stops working
immediately (public endpoints then 404).

### Counting rule

`download_count` increments exactly once per **file_key disclosure**: on `GET`
(no-password) or on successful `verify` (password). Chunks never count.

## Status codes

| Code | Meaning                                 |
|------|-----------------------------------------|
| 200  | Success                                 |
| 400  | Malformed request body / parameters     |
| 401  | Missing or invalid bearer token         |
| 403  | Authenticated but not the resource owner |
| 404  | Resource not found                      |
| 409  | Conflict (e.g. username already taken)|
| 413  | Chunk exceeds `max_chunk_bytes`         |
| 500  | Internal server error (logged)          |


## External libraries

All routes require a device bearer token and scope records to its account.
Library IDs are client-generated lowercase UUIDv4 strings. Catalog nonces and
ciphertexts use standard padded Base64.

| Method | Path | Request | Response |
| --- | --- | --- | --- |
| GET | `/api/external-libraries` | Optional `?include_disconnected=true` | Array of `{id,revision,nonce,ciphertext,disconnected}` |
| PUT | `/api/external-libraries/:id` | `{expected_revision,nonce,ciphertext}` and optional `destination` | `{revision}` |
| PATCH | `/api/external-libraries/:id` | `{expected_revision,disconnected}` | `{revision,disconnected}` |
| DELETE | `/api/external-libraries/:id?revision=N` | — | 204 |
| GET / PUT / DELETE | `/api/external-libraries/:id/object` | Relay headers, with binary ciphertext on PUT | Binary ciphertext on GET, 204 on successful PUT or DELETE |
| POST | `/api/external-libraries/:id/object` | Relay headers for a generated WebDAV bucket, no body | 204 after ensuring the collection exists |
| GET / PUT / DELETE | `/api/external-libraries/probe/object` | Same relay headers, with temporary test data on PUT | Test data on GET, 204 on successful PUT or DELETE |

Use expected revision 0 to create a library. Each successful write advances
its revision. A stale write or removal returns 409. The server accepts up
to 4 MiB of decoded ciphertext per catalog and 256 saved catalogs totaling
up to 32 MiB of Base64 ciphertext per account. Disconnected libraries still
count toward these limits.

The default listing includes only connected libraries. Settings request
`?include_disconnected=true` to show both states. To disconnect a library
at revision 5, send `{"expected_revision":5,"disconnected":true}` with
PATCH. To reconnect it, send `{"expected_revision":6,"disconnected":false}`.
Each transition advances the revision by one and preserves the entire
encrypted catalog, including file keys and pending deletions. Neither
transition contacts the provider. A stale revision, missing library or
request for the existing state returns 409.

While disconnected, catalog PUT requests and moves targeting that library
return 409. Relay requests return 404 with `library_missing`. Disconnecting
does not revoke provider credentials or cancel provider requests already
in flight.

DELETE at the current revision permanently clears the encrypted index,
file keys and saved configuration for either a connected or a disconnected
library. It retires the library ID without contacting the provider. Remote
objects remain in storage and are unreadable without the corresponding
keys. Only send DELETE after explicit confirmation. Never fall back to
DELETE if an older server rejects PATCH. A revision from before a disconnect
or reconnect returns 409.

For a move from an external library, include `destination` on the source
catalog PUT that first marks files for deletion or removes empty folders.
After verifying the copied data, supply exactly one of the following objects.

| Verified destination | `destination` |
| --- | --- |
| A different external library on this account | `{"library_id":"f3ee3e9f-7249-49e9-969c-2bf99a0ef71a","revision":3}` |
| Local storage | `{"folder_snapshot":"4","file_snapshot":"17"}` |

The server checks the destination and the source `expected_revision` in
the same transaction. A missing or changed destination returns `409` and
leaves the source catalog unchanged. Omit `destination` for regular edits
and subsequent cleanup. An explicit null or incomplete object is invalid.
The client verifies file contents because the server cannot inspect the
encrypted catalogs. Never fall back to an unconditional source deletion
when an older server rejects the request.

The relay takes an HTTPS object URL in `X-DF-Target` and the provider's Basic
or SigV4 header in `X-DF-Authorization`. For S3 it also forwards
`x-amz-date` and `x-amz-content-sha256`. It connects to a validated public
address and rejects redirects. Direct mode sends provider headers straight to
the configured endpoint.

For bucketed WebDAV writes, clients first ensure the collection exists
with `MKCOL`. The relay accepts a POST only for a saved library and a path
ending in `dfx-` followed by two lowercase hex digits. It sends a bodyless
`MKCOL` and accepts a successful response or 405 for an existing collection.
S3 uses the same prefix in the signed object path without creating a directory.

For GET, PUT and DELETE in saved libraries the final URL component must be
`dfx-<id>-<index>` with an optional lowercase `.png`, `.bmp`, `.avi` or
`.pdf` suffix. The ID is 32 lowercase hex digits and the
physical index is a canonical unsigned 32-bit decimal. The relay derives the
upstream PUT content type from the suffix. Download responses to the app
remain `application/octet-stream`. Both transfer modes use the same
[encrypted catalog and object layout](storage-decoration.md). External settings
and logical folder edits use the existing revision-checked catalog PUT.

### Connection tests

The reserved `probe` route requires the same device authentication and
destination checks. It works before a catalog exists and never creates one.
Only `dfx-test-<id>` names with a fresh 32-digit lowercase hexadecimal ID and
the same optional extensions are accepted. Probe and chunk names are mutually
exclusive. Probe uploads and downloads are limited to 64 KiB. The configured
upload limit still applies.

Clients use the selected transport to PUT a random sample, GET and compare
the exact bytes, then DELETE the temporary object. Clients attempt cleanup
even after a failed read or an inconclusive upload. They report the probe name
if deletion cannot be confirmed. A missing object on DELETE is idempotent.

### Relay errors

The relay returns a fixed `error` message and a machine-readable `storage_error`
for the following failures. Upstream response bodies and credentials are omitted.

| Status | `storage_error` | Meaning |
| --- | --- | --- |
| 400 | `target`, `network` | Invalid or disallowed target URL, or an interrupted probe upload |
| 408 | `timeout` | Probe upload timed out |
| 404 | `library_missing` | The saved library is absent or unavailable to this user |
| 404 | `missing` | Upstream GET or DELETE returned 404 |
| 413 | `too_large` | Relay upload limit exceeded |
| 502 | `auth`, `forbidden`, `path` | Storage returned 401, 403, or a path error (409 or PUT 404) |
| 502 | `redirect`, `unsupported`, `locked`, `rate_limited`, `quota`, `too_large` | Storage redirected, rejected the method, locked the object, throttled the client, ran out of space or rejected the size |
| 502 | `target`, `network`, `timeout`, `invalid_data`, `provider` | Blocked DNS result, connection failure, timeout, invalid response size or other provider error |

A 401 from DragonFox concerns the device session. A 409 on a catalog write
concerns its revision. Neither status is used for an upstream storage failure.
