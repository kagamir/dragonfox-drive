# Encrypted storage layout

## Choosing a policy

Select **Local storage** in web Settings or Android Account to configure
the physical layout of new uploads. Each external library has separate
controls in its connection editor. Logical folder names and mount locations
never appear in object paths.

| Field | Allowed values | Effect on new files |
| --- | --- | --- |
| `flat` | optional boolean, defaults to false | Set to true to place all objects directly in the storage root. Otherwise use up to 256 buckets. |
| `shape` | boolean | Choose a target for each physical piece and pad unused capacity with random bytes. |
| `minKiB` | optional integer 64–4096 | Inclusive minimum object size when shaping. Defaults to 64. |
| `maxKiB` | optional integer 64–4096 | Inclusive maximum object size when shaping. Defaults to 4096. |
| `meanKiB` | integer 64–4096 | Mean of the normal distribution before truncation. Defaults to 1024. |
| `stdKiB` | integer 0–2048 | Standard deviation before truncation. Defaults to 256. Zero gives a fixed budget. |
| `carrier` | `raw`, `png`, `bmp`, `avi`, `pdf` | Raw bytes or ciphertext embedded in a generated raster. |
| `dense` | optional boolean, defaults to false | Use all 8 bits of each color sample. Only valid for media when true. |

Choose `minKiB ≤ meanKiB ≤ maxKiB`. The graph shows relative probability
density within these limits. The writer samples a byte budget from the
truncated normal distribution. Equal limits or zero deviation give a fixed
target. Truncation can shift the observed mean and spread near either limit.

Limits apply to the final size of each shaped object, including headers,
indexes and padding. Media sizes round down to complete scanlines. If this
would go below the minimum, the writer uses the smallest size the format
can produce within the range. If none fits, widen the range or select
another format before saving. For example, a fixed 1024 KiB target with
the default limits gives the following sizes on disk.

| Format | Object bytes | Standard capacity (bytes) | Dense capacity (bytes) |
| --- | ---: | ---: | ---: |
| Raw | 1,048,576 | 1,048,576 | — |
| PNG | 1,048,553 | 523,908 | 1,047,816 |
| BMP | 1,047,870 | 523,908 | 1,047,816 |
| AVI | 1,043,752 | 521,664 | 1,043,328 |
| PDF | 1,047,332 | 523,026 | 1,046,052 |

Each format button shows its full ciphertext capacity divided by the final
object size, including all format overhead. The estimate uses the configured
mean when shaping is enabled and 1024 KiB otherwise. Padding reduces actual
utilization. Choosing Raw clears the dense setting. Changes apply to new
uploads, so old and new objects can coexist.

Each logical 4 MiB chunk includes its 16-byte GCM tag. Slice it independently
and fill the last piece before starting the next chunk. This preserves
independent reads and retries. Empty files still have one authenticated
chunk. Padding can be substantial for small files and when a tag spills over
a fixed boundary. With shaping off, raw storage keeps the original bytes.
Without shaping, media uses a budget of two bytes per remaining ciphertext
byte in standard mode or one in dense mode, plus 16 KiB in both cases.
This budget stays between 64 and 4096 KiB regardless of any saved limits.

## Local lifecycle

The authenticated [policy API](api.md#local-storage-decoration) updates the
account default. Creating a file snapshots it before the first PUT. Existing
files keep their original encoding after a setting changes. All writes use
fresh immutable generations.
Each physical name is derived from the file UUID, chunk index, generation
UUID and part number. A versioned map in SQLite records the generation,
policy and piece sizes, with the original ciphertext length in the chunk row.

For new local objects, the first two hex digits of the SHA-256 object
name select the bucket under `blobs/`. Flat objects live directly under
`blobs/`. The server records this choice in version 2 of each chunk's map.
It always treats version 1 maps as flat. Chunks without a map use their
legacy sharded paths. Switching policies does not move existing data.

Run one server per data directory. Before accepting uploads, the server
marks interrupted writes for cleanup. A background task reclaims retired
objects, including work left by an interrupted migration from an earlier
release. Shared bucket directories may remain empty after deletion.

Pending writes are recorded before touching the disk. The database commits a
new mapping and retires the old one atomically. Deletion also retires mappings,
including cascaded folder deletes. Interrupted cleanup is retried on startup.
The download and public share endpoints return the original encrypted chunk.
Back up the database and blobs from the same point in time.

## Mounted libraries and catalog versions

Each connected library appears as a folder named after the connection. Its encrypted
`config.mountParentId` is the lowercase UUID of a local folder. Omit it for
the root. A missing parent also resolves to the root. A mount is outside the
local key hierarchy and never participates in recursive local deletion.
Reparenting the mount changes only the encrypted catalog. Within a mount,
the library's own folder IDs determine parentage. The optional `viewMode`
on the config or a folder selects `normal` or `photos`. Omit it for automatic
classification.

Disconnecting hides the mount and suspends backups to it. The account
retains the encrypted catalog, including the original mount location,
per-file layouts, keys and pending deletion markers. Reconnecting reuses
the same library ID. The server stores the connection state separately
and increments the revision on each change to reject stale writes.
Disconnected catalogs still count toward account limits.

Deleting a library permanently retires its ID and clears its catalog.
Neither changing the connection state nor deleting the library sends a
request to the provider. Without the original index and keys, the
remaining objects cannot be recovered by adding the same endpoint again.

### Moving between storage locations

A move within one location preserves the ciphertext and layout. For a
cross-library move, the client decrypts one authenticated chunk at a time,
uses new keys and content IDs, and writes with the target policy. It
preserves the logical hierarchy, folder display modes, names, MIME types
and source file timestamps. The optional encrypted file field `capturedAt`
holds the original photo timestamp, corresponding to `captured_at` in a
local manifest.

Before removing any originals, the client verifies the new contents by
reading them back. The server checks both the source and destination
versions in one transaction when deleting local rows or marking external
files for deletion. A changed snapshot prevents source removal. A failed
move can leave copies at the destination. An interrupted external cleanup
keeps its deletion markers for retry. Update both the server and client
before using this operation.

Android automatic backups use the same destination policy and folder IDs.
The sync target stores the library ID and optional in-library folder ID
on the device. Changing the local mount point preserves that selection.

### Catalog versions

The clients read versions 1–5. All new writes use version 5. Upgrade all
clients before editing settings or files. An older client cannot safely
preserve the placement of new objects. The authenticated catalog envelope,
AAD and revision checks are unchanged.

- Version 1 supports plain files.
- Version 2 adds folders, decoration settings and decorated files.
- Version 3 adds dense packing.
- Version 4 adds custom size limits.
- Version 5 adds mount locations, folder view modes and physical buckets.

### Catalog entries

- `config.decoration` stores the optional policy for future uploads.
- `folders` contains objects with `id`, `name` and optional `parentId`. Each
  ID is 32 lowercase hex digits. File entries can also have a `parentId`.
  Omitting the parent puts an item at the library root. Before deleting
  a subtree, clients mark affected files for deletion in the encrypted
  catalog. Interrupted deletions can be retried.
- A file's `bucketed` flag determines its path. For true, prepend `dfx-xx/`
  to the object name, where `xx` is the first byte of the uniformly random
  file ID in lowercase hex. All pieces of that file share the bucket.
  Missing or false means flat, including every pre-v5 entry. The current
  upload policy never changes how an existing entry is read or removed.
- A file's optional `layout` contains `carrier`, an optional `dense` flag
  (absent means false), and `targets`, an ordered list of byte budgets.
  Object numbering starts at zero and continues across
  encrypted chunks. For every chunk, consume successive piece capacities
  until the original ciphertext length is reached. Check that all targets
  were used. An absent layout means the original one-object-per-chunk format.
- Object names follow `dfx-<file ID>-<physical index>[.png|.bmp|.avi|.pdf]`.
  The file's recorded layout drives downloads, retries and deletion even
  after the library changes format. The encrypted catalog has a 4 MiB limit.
  Smaller targets mean more requests and more entries in the target list.

## Carrier layout

In standard mode the writer generates a landscape. Each byte occupies the low
four bits of two successive color samples, high nibble first, in file order.
The upper four bits draw the cover. In dense mode each byte occupies all
eight bits of a single color sample in file order. The image, video frames
or PDF page look like colored noise. Headers, frame indexes, filter bytes
and checksums stay in their usual positions. In both modes, unused payload
space contains random bytes. No ciphertext goes into metadata, PDF attachments, unreferenced
streams or a trailing payload.

| Carrier | Frames | Fixed overhead | Sample positions |
| --- | ---: | ---: | --- |
| PNG | 1 | 63 bytes plus scanline and block overhead | Top-down RGB8, one unfiltered image stream, first pixel at offset 49 |
| BMP | 1 | 54 bytes | 24-bit BGR from offset 54 |
| AVI | 8 | 424 bytes | 24-bit BGR DIB frames at 4 fps. The first frame starts at offset 232. Each frame has an 8-byte `00db` header. An `idx1` index closes the file. |
| PDF | 1 | 1280 bytes | The page paints an unfiltered DeviceRGB image. Samples start at offset 1024. The closing stream, cross-reference table and trailer occupy 256 bytes. |

For PNG, use a signature, IHDR, one IDAT and IEND. Each RGB scanline starts
with a zero filter byte. The zlib stream contains stored DEFLATE blocks of
65,535 bytes except for the last block. For `n = (3 * width + 1) * height`
the object length is `63 + n + 5 * ceil(n / 65535)`. Choose the largest
multiple-of-four width whose square fits the budget, then the greatest
height that fits this width. Validate structure, block lengths, Adler-32 and
PNG chunk checksums when reading.

For BMP, AVI and PDF let `A = (target - overhead) / (3 * frames)`. Use
`width = 4 * floor(sqrt(A) / 4)` and `height = floor(A / width)`.
Four-pixel alignment removes row padding. Ciphertext capacity is
`width * height * 3 * frames / 2` in standard mode and twice that in dense
mode. Decoders derive bounds from the stored map
without executing or rendering media from the provider.

Keep every object byte-for-byte intact. Recompression, optimization or
editing can destroy the payload. This scheme is detectable. The provider can
observe object counts, sizes, grouping and timing. DragonFox's local database
still contains the original sizes. Only the existing client-side AES-GCM
authentication covers the recovered ciphertext. Cover colors and unused
padding can change without changing the recovered file.
