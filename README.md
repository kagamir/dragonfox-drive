# DragonFox Drive

[![Latest stable release](https://img.shields.io/github/v/release/kagamir/dragonfox-drive)](https://github.com/kagamir/dragonfox-drive/releases/latest)
[![Release binaries](https://github.com/kagamir/dragonfox-drive/actions/workflows/release-binaries.yml/badge.svg?event=push)](https://github.com/kagamir/dragonfox-drive/actions/workflows/release-binaries.yml)
[![Container image](https://img.shields.io/badge/GHCR-container%20image-24655b?logo=docker&logoColor=white)](https://github.com/kagamir/dragonfox-drive/pkgs/container/dragonfox-drive)
[![License](https://img.shields.io/github/license/kagamir/dragonfox-drive)](LICENSE)

A self-hosted, end-to-end encrypted cloud drive. Organize files, share links, and stream video in your browser.

## Screenshots

![Desktop file list showing folders, an encrypted PDF, and other sample files alongside search and upload controls](docs/screenshots/drive-list.webp)

<details>
<summary>Mobile grid in dark mode</summary>

<img src="docs/screenshots/drive-mobile.webp" width="340" alt="Dark-mode mobile file grid with folders, documents, and a photo" />

</details>

<details>
<summary>Sign-in page</summary>

![Sign-in page with username and password fields in light mode](docs/screenshots/sign-in.webp)

</details>

## Features and security

- File encryption happens on the client. A **storage provider** with access to
  the blobs and database can see sizes and operational metadata. File contents,
  names, folder relationships and keys remain encrypted. See [docs/crypto-design.md](docs/crypto-design.md) for the
  exact guarantee.
- Trust boundary: because the client code is served by the same server on every
  visit (no SRI / code signing), the guarantee holds against a *passive /
  curious* server and against storage compromise, **not** against an *active*
  server that deliberately serves backdoored JS — the inherent limit of all
  browser-delivered E2EE.
- Stream large videos with seek support via HTTP Range + Media Source Extensions.
- Backend written in Rust; frontend is Vue 3 + TypeScript.

## External libraries

In the web app, open **Settings → External libraries**. On Android, open
**Account → External libraries**. Add an existing HTTPS WebDAV collection or
an S3-compatible endpoint, bucket, region and optional object prefix. S3 uses
path-style addressing and Signature Version 4. Choose a local mount folder,
or leave it at the root. The library appears under its own name in **My files**
on the web and **Home** on Android. The mount follows the local folder when
you move or rename it. If you delete its parent, the library returns to the
root with its contents intact.

Use **Disconnect** to hide a library from the file browser and destination
pickers on all devices. Its settings, encrypted index and keys stay in the
account. Choose **Connect** in the same list to restore the mount and
resume backups. Both actions work even when the provider is offline.

**Delete** permanently removes the saved connection, file index and keys
after confirmation, even if the library contains files or folders. The
encrypted objects remain on WebDAV or S3. Adding the same endpoint again
cannot restore the lost keys.

Use **Move** in the web app or Android to move files and folders between
local storage and a mount, or between two mounts. The client streams the
selection through the device, encrypts it using the destination settings,
then reads it back and verifies it before removing the originals. A name
collision stops the move. If a transfer stops partway through, check both
locations for copies before retrying. Public links work only for local
files and expire when the originals leave local storage.

Moves within a library only update metadata. A mount or a folder containing
a mount can move to another local folder. To change the mount location,
you can also edit the connection settings.

On Android, choose a mount or any of its folders as the destination in
**Sync** for one-way automatic backups from the device. If the destination
is deleted, select a new one. No uploads are redirected to local storage.
Update the server and clients together. Older clients cannot open the v5 index.

| Transfer mode | File data path | Setup |
| --- | --- | --- |
| Client direct | Device ↔ storage provider | For web access, allow the DragonFox web origin in the provider's CORS policy. Respond to OPTIONS preflight requests and allow GET, PUT, DELETE and the request headers Authorization and Content-Type. For S3 also allow x-amz-date and x-amz-content-sha256. |
| Server relay | Device ↔ DragonFox ↔ storage provider | The DragonFox host needs HTTPS access to the public storage endpoint. The relay receives the WebDAV Basic credentials or a per-request S3 signature. |

Use **Test connection** to check the settings before saving. DragonFox writes a
small random file named `dfx-test-<random ID>` with the selected file extension,
reads it back, compares the bytes and deletes it. A failed check identifies the
operation and the likely cause. If cleanup cannot be confirmed, check the
reported filename in storage and remove it if present.

New connections and changes to the destination, credentials, transfer mode or
file format must pass this check before saving. A successful manual test is
reused while editing the same connection. Renaming a library alone needs no
storage access. Upgrade the server with the clients to test relay connections.

For **OpenList**, use an existing writable directory such as
`https://storage.example.com/dav/mount/photos/`. Paths under `/dav/` are
relative to the OpenList user's base path. Grant WebDAV read, manage, upload
and delete permissions. Select **Native proxy** for the mount's WebDAV policy
if downloads redirect. DragonFox does not follow storage redirects. For web
direct mode, explicitly allow the `Authorization` header in the CORS policy.

The storage provider receives encrypted chunks with generated names. DragonFox
keeps an encrypted catalog containing the connection settings, filenames and
file keys. Include the DragonFox database as well as the provider's objects in
backups. Each library lists files uploaded through DragonFox. Existing ordinary
files in the bucket or WebDAV collection stay outside its catalog.

## Encrypted file storage

Open **Settings → Local storage** on the web or **Account → Local storage** on
Android. For WebDAV and S3, edit the connection in **External libraries**.
Each location has its own directory, size and media settings. Changes apply
to new uploads across devices. Existing objects stay at their original paths.

You can configure each setting independently.

- **Flatten directories** is off by default. Local storage and external
  libraries distribute new objects across up to 256 buckets. Enable it to
  use one directory or prefix. Both layouts support nested folders in the
  app. Bucketed WebDAV storage requires `MKCOL` permission. For direct web
  transfers allow that method in the provider's CORS policy too.
- **Shape object sizes** by setting the minimum, maximum, mean and standard
  deviation in KiB. The graph previews the distribution within the selected
  range (default 64–4096 KiB). Keep the mean between the limits. A standard
  deviation of zero fixes the target size.
- **Hide ciphertext in pixels** using generated PNG or BMP images, uncompressed AVI
  videos or the image on a PDF page. With shaping enabled, the size limits
  include the container and padding. Widen the range if no whole number of
  pixel rows fits. The app writes no payload after the end of the file.
  Keep the original bytes, since conversion can destroy the data.

Each format button estimates how much of a full object can hold ciphertext.
Standard pixel storage takes about twice the ciphertext size before padding.
**Dense data format** uses all eight bits of every color channel and doubles
capacity. The image or video will look like colored noise. Even a
tiny file uses a whole object, and the last object of each 4 MiB encrypted
chunk can contain padding. A mean of 1024 KiB and a deviation of 256 KiB
are the initial values when you enable shaping.

Upgrade the server and clients before using external folders or decoration.
Older clients cannot open upgraded external catalogs. Back up the database
and storage together. Decoration can be detected, and the local server still
knows file sizes. See [storage layout and limits](docs/storage-decoration.md).

## Architecture in one paragraph

The user's password is run through Argon2id in the browser to derive a
`password_key`, which is used to (a) derive an `auth_verifier` sent to the
server for login and (b) unwrap the user's `master_key`. The `master_key`
wraps per-file `file_key`s (AES-256-GCM). Files are split into 4 MiB chunks,
each encrypted with its own IV, so any chunk can be fetched and decrypted
independently for HTTP Range-based video streaming.

Detailed design: [docs/crypto-design.md](docs/crypto-design.md),
[docs/api.md](docs/api.md), [docs/streaming.md](docs/streaming.md).

## Repo layout

```
dragonfox-drive/
├── server/          # Rust backend (axum + sqlx + local FS)
│   ├── src/
│   ├── migrations/  # SQL migrations
│   ├── Cargo.toml
│   └── config.toml
├── web/             # Vue 3 + TypeScript frontend (Vite)
│   ├── src/
│   │   ├── crypto/      # KDF, symmetric, key hierarchy
│   │   ├── workers/     # Web Workers (crypto offload)
│   │   ├── api/         # HTTP client + endpoint modules
│   │   ├── stores/      # Pinia state
│   │   ├── views/       # Route-level pages
│   │   └── router/      # vue-router setup
│   ├── vite.config.ts
│   └── package.json
├── docs/            # Design documents
└── docker-compose.yml
```

## Quick start (development)

### Prerequisites
- Rust 1.75+ (https://rustup.rs)
- Node.js 22.22.2+ (22.x), 24.15+ (24.x), or 26+, with npm
- A C compiler (for SQLite's build-time `cc`)

### Run the backend
```bash
cd server
cargo run
# Listening on http://127.0.0.1:8080
```

### Run the frontend (separate terminal)
```bash
cd web
npm install
npm run dev
# Open http://localhost:5173 (proxies /api → :8080)
```

## Production build (single binary)

```bash
# Build the frontend first
cd web && npm install && npm run build && cd ..

# Build the backend - it embeds web/dist via rust-embed
cd server && cargo build --release
# Binary: server/target/release/dragonfox-drive
```

Then run the binary - it serves both the API and the SPA on the same port.

Configure the server in `server/config.toml` or with `DRAGONFOX__*`
environment variables. For example, `DRAGONFOX__JWT__REFRESH_TTL_SECONDS=2592000`
sets a fixed 30-day sign-in period. Devices automatically renew their 8-hour
access tokens within that period and ask for the password again when it ends.
If you deploy with a copy of an older config file, update
`[jwt] access_ttl_seconds` from `900` to `28800` to use the new 8-hour default.

## Deploy with Docker

A prebuilt image is published to the GitHub Container Registry:

```bash
docker pull ghcr.io/kagamir/dragonfox-drive:latest
```

Quick run (API + SPA on port 8080, data persisted to a volume):

```bash
docker run -d \
  --name dragonfox-drive \
  --restart unless-stopped \
  -p 8080:8080 \
  -v dragonfox-data:/app/data \
  -e RUST_LOG=info,dragonfox_drive=debug \
  -e DRAGONFOX__SECURITY__ALLOW_REGISTRATION=true \
  ghcr.io/kagamir/dragonfox-drive:latest
```

Or with `docker-compose.yml` (already in this repo) after swapping the `image:`
line to `ghcr.io/kagamir/dragonfox-drive:latest` and dropping the `build:`
block:

```bash
docker compose up -d
```

Then open `http://<host>:8080`, register the first (operator) account, and flip
`DRAGONFOX__SECURITY__ALLOW_REGISTRATION` to `false` to lock the instance down.

## Status

| Phase | Scope | Status |
|-------|-------|--------|
| P1 | Scaffolding, E2EE auth, single-chunk upload/download | ✅ complete |
| P2 | Chunked upload/download, video streaming | ✅ complete (P2b: streaming via MSE + mp4box.js; the earlier SW-proxy approach was replaced) |
| P3 | Link sharing, encrypted folder tree | ✅ complete |
| P4 | Device management & revocation, polish | ✅ complete |

## License

GNU AFFERO GENERAL PUBLIC LICENSE Version 3
