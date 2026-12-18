# Crypto Design

DragonFox Drive is **zero-trust**: the server is treated as a passive storage
and authentication oracle. It can never read user data, file names, or any key
material.

## Key hierarchy

```
                        ┌─────────────┐
                        │  password   │  (user memory, never sent to server)
                        └──────┬──────┘
                               │ Argon2id(m=64MiB, t=3, p=1)
                               │   salt = first 16B of SHA-256(normalised_username)
                               ▼
                        ┌─────────────┐
                        │ password_key│  (32 B, client-only)
                        └──────┬──────┘
                               │
              ┌────────────────┼─────────────────┐
              │ HKDF/Separate  │ Argon2id again  │
              │ KDF            │ with server_salt│
              ▼                ▼                 │
        ┌──────────┐  ┌──────────────────┐       │
        │ (n/a yet)│  │ auth_verifier    │       │
        └──────────┘  │ → sent to server │       │
                      │ → server hashes  │       │
                      │   again & stores │       │
                      └──────────────────┘       │
                                                 │
                  AES-GCM unwrap                 │
                  of master_key  ◄───────────────┘
                               │
                               ▼
                        ┌─────────────┐
                        │ master_key  │  (32 B random, root of trust)
                        └──────┬──────┘
                               │ AES-GCM wrap per file
                               ▼
                        ┌─────────────┐
                        │  file_key   │  (32 B random per file)
                        └──────┬──────┘
                               │ AES-GCM on each 4 MiB chunk
                               ▼
                          encrypted chunks on server
```

## Wrapping variants for `master_key`

`master_key` is stored on the server wrapped by `password_key` (so any device
can unlock with the password). For passwordless re-login, the browser also
keeps a local-only `device_wrap` in IndexedDB.

| Wrap name        | Key used for AES-GCM       | Where it lives        | Purpose                              |
|------------------|----------------------------|-----------------------|--------------------------------------|
| `password_wrap`  | `password_key`             | Server (users row)    | Any-device login with password       |
| `device_wrap`    | `device_key` (per-browser) | Browser IndexedDB     | Passwordless re-login on this device |

- `device_key` is a random 32 B stored only in IndexedDB (localforage); the
  server never sees it and never stores a copy of `device_wrap`.
- A new device logs in with password (which creates a fresh `device_wrap` in
  that browser's IndexedDB and a new row in the server's `devices` table).
- Revoking a device deletes its server-side device and refresh-token records.
  The server rejects the device's next authenticated request or token exchange.
  The device wrap only unlocks local key material. Access to the server also
  requires a valid device session.

## File encryption (per-chunk AES-GCM)

Each file is split into **4 MiB** chunks (`chunk_size = 4 * 1024 * 1024`).

For file with key `K` and `iv_base` (random 96-bit):

- Chunk `i` IV: `iv = iv_base` with the last 4 bytes XOR'd with `i`.
  This is a counter-style construction; chunks remain independently
  decryptable for HTTP Range access (essential for video seeking).
- Chunk ciphertext: `AES-256-GCM(K, iv_i, plaintext_i)`
- Each chunk carries its own 16-byte authentication tag (~0.4% overhead).

This construction lets the client request **any chunk by index** over HTTP
Range, decrypt it independently, and feed it to a `MediaSource` buffer.

## Manifest

Per-file metadata lives in an **encrypted manifest** stored on the server as
an opaque blob. The server cannot read its contents:

```json
{
  "version": 1,
  "name": "holiday.mp4",
  "mime": "video/mp4",
  "size": 12345678,
  "chunk_size": 4194304,
  "iv_base": "<base64(12 bytes)>",
  "plaintext_sha256": "<hex>",
  "created_at": "2026-06-22T10:00:00Z"
}
```

The manifest is encrypted with `file_key` and uploaded alongside the chunks.
Its `created_at` holds the source file’s creation time when available. The web
file picker and drag-and-drop expose only the modification time, which the web
client uses for this field. Android uses the source modification time if it
cannot read the creation time, then the upload time if neither is available.
Older clients recorded the upload time. Renaming, moving and editing a file
preserve the recorded timestamp. The API row’s separate `created_at` marks
when the server created the upload record.

New photo uploads can also include an optional `captured_at` timestamp in the
encrypted manifest. The client reads the original capture time from EXIF,
uses the camera's UTC offset when present and otherwise interprets the time
in the uploader's local time zone. The server receives neither timestamp in
plaintext from the manifest.

Photo folders sort newest first using `captured_at` when available. For a
photo without a recorded capture time, including an older upload, the client
uses the same timestamp as the file creation sort. Choosing the filename sort
orders the folder alphabetically.

## Folder tree (P3)

Folders form a zero-knowledge hierarchy that hides **both** folder names and
the tree structure from the server.

Each folder has a random 32-byte `folder_key`. A child's key (file_key or
subfolder's folder_key) is wrapped by its **parent folder's** `folder_key`;
root-level items are wrapped by `master_key` (so a root file behaves exactly
as in P1/P2). This makes move operations cheap (one re-wrap of the moved
item's key) and a future "share folder" feature elegant (re-wrap one key).

The **parent pointer** is always encrypted with `master_key` — never
`folder_key` — so the client can recover the tree shape before walking the
key-wrap chain (which would otherwise be circular). Consequence: a future
share recipient cannot decrypt structure on their own; folder sharing will
need to re-share the parent pointers of the shared subtree.

The client downloads every folder row, decrypts all parent pointers with
`master_key`, then BFS-walks the key graph from the roots to decrypt names.
Orphaned items (parent not present) are surfaced as root.

## Link sharing

Sharing a file does **not** expose `file_key` directly. Instead, the client
re-wraps it:

1. Generate (or accept) a `share_password`.
2. `share_salt` = random 16 B.
3. `share_key = Argon2id(share_password, share_salt)` (client-side).
4. `encrypted_file_key_for_share = AES-GCM(share_key, file_key)`.
5. POST to `/api/shares`: `{ file_id, share_salt, encrypted_file_key_for_share, ... }`.
6. Resulting URL: `https://drive/#/s/<share_id>?k=<base64(share_password)>`.

The URL fragment is **never** sent to the server. The recipient's browser
fetches `share_salt` + `encrypted_file_key_for_share` from the server, uses
the URL-fragment password to derive `share_key`, decrypts `file_key`, and
plays the file exactly like the owner would.

Optionally, the server stores `argon2(share_key, server_salt)` for
password-protected shares where the link itself does not contain the key.

**Final construction (implemented):** the server-side verifier is
`hex(SHA-256(share_key))` (no extra Argon2id pass — brute-forcing the stored
hash already costs one Argon2id per guess to recompute `share_key`). Two modes:
(1) link carries the key — `?k=<base64(share_password)>` in the URL fragment,
`password_hash` null; (2) password mode — no `?k=`, server stores
`password_hash`, recipient posts `password_verifier = hex(SHA-256(share_key))`
to `/api/shares/:id/verify`. The chunk endpoint is public and password-less
(ciphertext is useless without `file_key`); only `expires_at`/`revoked_at`
hard-block chunks. `download_count` increments once per key disclosure.

## Threat model

Device management stores the device label, last recorded IP address and
activity timestamp in the account's device row. These fields are visible
to the server and to the signed-in account. Logging out or revoking the
session removes its row.

| Adversary                  | What they can learn                          |
|----------------------------|----------------------------------------------|
| Storage provider / DB+disk | Account existence, file sizes, chunk count,  |
| leak (data at rest)        | timestamps, folder/file *counts*. **Never**  |
|                            | file contents, names, or tree structure.     |
| Server operator (passive,  | Same as above + access timestamps/patterns + |
| honest-but-curious online) | Argon2id hashes of auth verifiers (offline   |
|                            | brute force possible against weak passwords).|
| Server operator (active /  | **Can obtain plaintext.** The server ships    |
| compromised — serves code) | the client JS on every load; a malicious or  |
|                            | backdoored bundle can capture the password / |
|                            | `master_key` in the browser. Out of scope.   |
| Network MITM               | Nothing beyond the passive row (TLS).        |
| Compromised browser        | Full plaintext (same as any E2EE scheme).    |

**What the guarantee covers.** Against a **storage provider** and any party
that only sees data at rest or in transit (DB dumps, disk images, backups,
TLS-wire taps), the design is genuinely zero-knowledge: file contents, file
names, folder names, and the folder tree are all opaque ciphertext, and the
only password-derived material the server holds is a triple-Argon2id hash. The
user's password is the sole secret and is never sent.

**What it does NOT cover.** Because the application is delivered *by the same
server* on every visit and there is no out-of-band code integrity (no SRI /
code signing), an **active** operator who controls the served bundle is in a
position to exfiltrate secrets at will. This is the standard limitation of all
browser-delivered E2EE: confidentiality holds against a passive/curious server
and against storage compromise, but not against a server that actively serves
malicious code. Treat "zero-knowledge" as a property of the **stored data and
the protocol**, not an absolute claim about a fully malicious live operator.

## Guarantee toward the storage service provider

The party that *hosts the encrypted blobs and the database* — the storage
service provider, plus anyone with operational access to disks, backups, or a
leaked dump — **cannot read**:

- file contents (per-chunk AES-256-GCM under a random per-file `file_key`);
- file names, MIME types, sizes-in-name, or any manifest field (the manifest
  is an opaque AES-GCM blob under `file_key`, and names are length-padded so
  even the *length* of a name does not leak);
- folder names (AES-GCM under each folder's own `folder_key`);
- the folder tree / parent-child structure (parent pointers are AES-GCM under
  `master_key`).

All key material reaching the server is either wrapped ciphertext
(`encrypted_master_key`, `encrypted_file_key`, `encrypted_folder_key`) or a
one-way hash of a client-derived verifier. No code path on the server performs
symmetric decryption of user data — the server has no key with which to do so.
This holds for the **honest-but-curious provider and for full DB+disk leak**;
see the active-operator caveat in the threat model above for the one case it
does not cover.

> **Transport note:** HSTS is intentionally *not* emitted by the app server
> (it would self-lock plaintext dev). Terminate TLS at a reverse proxy and add
> `Strict-Transport-Security` there in production.

## Crypto libraries

| Operation              | Library                | Reason                            |
|------------------------|------------------------|-----------------------------------|
| Argon2id (KDF)         | libsodium-wrappers-sumo (WASM) | WebCrypto has no Argon2.   |
| AES-256-GCM (chunks)   | WebCrypto (native)     | Fastest, native browser crypto.   |
| HKDF, SHA-256, random  | WebCrypto              | Native.                           |
| X25519 (future device) | libsodium              | Mature.                           |

All CPU-intensive operations run in a Web Worker (`workers/crypto.worker.ts`)
via Comlink so the UI thread never blocks.

## Constants

| Constant                  | Value      |
|---------------------------|------------|
| Argon2 memory cost        | 64 MiB     |
| Argon2 time cost          | 3          |
| Argon2 parallelism        | 1 (WASM)   |
| Chunk size                | 4 MiB      |
| AES key length            | 256 bits   |
| AES-GCM IV length         | 96 bits    |
| AES-GCM tag length        | 128 bits   |

Tuning notes: 64 MiB Argon2id costs ~300-800 ms on a modern desktop browser.
This is paid on register/login; subsequent visits use `device_wrap` and skip
Argon2 entirely.


## Physical decoration of local ciphertext

The server sees the account policy, logical byte counts and the physical map
for each local chunk. It converts only the bytes already encrypted by the
client. Reading a local object reconstructs the original AES-GCM ciphertext.
Pixel embedding is reversible without a secret. It does not hide the use of
DragonFox from someone with the database or provide additional authentication.
Changes to payload bits are detected by the existing client-side GCM check.
Cover colors and unused padding are outside its scope.

## External library encryption

Each library has a random UUID and a revisioned catalog. The web and Android
clients encrypt the UTF-8 JSON catalog with AES-256-GCM under the account
master key, a fresh random 96-bit nonce and the UTF-8 additional authenticated
data `dragonfox.external.v1:<library UUID>`. Version 1 stores the provider
configuration and a list of file records. Each record contains an independent
random 256-bit file key, a random 96-bit IV base, a random 128-bit file ID,
name, MIME type, creation time and byte size. A pending deletion is also
recorded here so another device can resume it.

Clients divide plaintext into 4 MiB chunks. Each uses the existing chunk IV
derivation and additional authenticated data `<lowercase hex file ID>:<decimal index>`.
An empty file still has one authenticated empty chunk. The storage object name
is `dfx-<file ID>-<physical index>` with an optional `.png`, `.bmp`, `.avi` or `.pdf`
suffix. Plain v1 objects have one physical index per encrypted chunk.
Version 2 retains the AAD and key hierarchy and adds encrypted logical folders,
an optional per-library policy and per-file physical layouts. The client
reassembles each chunk from the recorded layout, discards padding and
verifies the expected length and GCM tag before releasing its plaintext.
Version 3 uses the same encryption and records dense packing separately in
the upload policy and each dense file's layout. Full-byte pixel samples look
like noise. Version 4 adds custom minimum and maximum object sizes to the
upload policy. Version 5 adds the local mount parent UUID, display mode and
a per-file bucket flag inside the encrypted catalog. Each bucket uses the
first two hex digits of the random file ID. Older objects keep their flat
paths. Neither the mount nor its local parent wraps the library's file keys.
See [physical storage](storage-decoration.md) for details.
The provider can observe object sizes, counts, timing
and which chunks belong to the same file. The encrypted catalog and account
key material are required to recover names and decrypt the objects.

Direct requests authenticate only to the provider. Relay requests reveal the
target and provider authorization to DragonFox while keeping file plaintext
and encryption keys on the device. With WebDAV Basic authentication the relay
can read the reusable credential. With S3 the client sends a SigV4 signature
bound to the individual request and retains the secret access key. A malicious
provider can still delete or withhold data. Catalog revision checks handle
concurrent clients but do not prove freshness against a malicious DragonFox host.
