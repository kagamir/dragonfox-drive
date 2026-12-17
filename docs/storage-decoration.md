# Encrypted storage layout

## Choosing a policy

All local objects share one directory, `blobs/`. Each external library has one
WebDAV collection or S3 prefix. Logical folders are independent of physical
paths. This layout applies to every account and has no configuration switch.

Select **Local storage** in web Settings or Android Account to change size
shaping and pixel embedding. Each external library has its own controls in
the connection editor.

| Field | Allowed values | Effect on new files |
| --- | --- | --- |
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

Run one server per data directory. Before accepting uploads, the server marks
interrupted writes for cleanup. It then serves requests while a background task
cleans up retired objects and migrates old shards into `blobs/`. Downloads
can read either layout. The worker verifies each new object and commits the
batch to SQLite before removing the old names. It skips chunks that were
replaced or deleted in the meantime.

For long migrations, look for `legacy chunk migration progress` in the log.
It reports the initial total, how many chunks the worker scanned and how many
it migrated. After an interruption, the next startup resumes from the remaining
shards. Check warnings for missing or inaccessible files and restore any missing
data before retrying. Back up the database and blobs together before upgrading.
Older servers expect the original paths.

Pending writes are recorded before touching the disk. The database commits a
new mapping and retires the old one atomically. Deletion also retires mappings,
including cascaded folder deletes. Interrupted cleanup is retried on startup.
The download and public share endpoints return the original encrypted chunk.
Back up the database and blobs from the same point in time.

## External catalog versions

The client performs decoration before either direct or relayed transfers.
The existing authenticated catalog envelope, AAD and revision checks are
unchanged. Upgrade all clients before changing a library's settings. Older
clients cannot open catalogs with an unsupported version. The writer uses
the highest version required by the catalog contents.

- Version 1 supports plain files with no folders or decoration settings.
- Version 2 adds folders, decoration settings and decorated files.
- Version 3 adds dense packing. A dense policy or any dense file, including
  one pending deletion, requires at least this version.
- Version 4 adds custom size limits. Saving either limit at a nondefault
  value requires this version, even with shaping temporarily disabled.
  Restoring both defaults allows the writer to use an earlier version.
  Existing files retain their recorded layouts.

- `config.decoration` stores the optional policy for future uploads.
- `folders` contains objects with `id`, `name` and optional `parentId`. Each
  ID is 32 lowercase hex digits. File entries can also have a `parentId`.
  Omitting the parent puts an item at the root. Only empty folders can be
  removed. A folder name never becomes a component of an object URL.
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
