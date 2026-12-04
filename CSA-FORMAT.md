# CSA v1 format specification

CSA means **Chunked Soundbook Audio**. It is the logical media-chunk layer
between a complete audio object and a physical transport such as PCT1-over-QR.
CSA pages carry byte ranges; they are not QR symbols. A CSA stream can be
transported by PCT1 or by another carrier without changing its audio bytes.

See [PCT1-FORMAT.md](./PCT1-FORMAT.md) for transport framing and
[SBAC-FORMAT.md](./SBAC-FORMAT.md) for the current SBAC payload profile.

CSA v1 currently wraps SBAC containers. The format is designed so later
versions can identify other media types and codecs, including existing audio
files and new model-generated streams. A format identifier does not imply that
the current reader has a decoder for it.

## Wire layout

Integers are unsigned and big-endian. A CSA v1 page consists of a 121-byte
header followed by exactly `chunkCapacity` bytes. The last chunk is zero-padded;
only its declared `chunkLength` bytes belong to the media object.

| Offset | Size | Field | v1 meaning |
|---:|---:|---|---|
| 0 | 8 | Magic | ASCII `CSA1` followed by four zero bytes |
| 8 | 16 | Book ID | Opaque transfer grouping identifier |
| 24 | 4 | Page index | Zero-based chunk index |
| 28 | 4 | Page count | Number of chunks in the object |
| 32 | 8 | Object length | Exact concatenated media-object length |
| 40 | 4 | Chunk length | Unpadded bytes in this page |
| 44 | 4 | Chunk capacity | Padded chunk size |
| 48 | 8 | Duration | Audio duration in microseconds |
| 56 | 1 | Media type ID | `2` means an SBAC container in v1 |
| 57 | 32 | Chunk SHA-256 | Hash of the unpadded chunk bytes |
| 89 | 32 | Object SHA-256 | Hash of the complete, unchunked object |
| 121 | Variable | Chunk data | `chunkCapacity` bytes, zero-padded |

`pageCount` is `ceil(objectLength / chunkCapacity)`. The byte offset is
`pageIndex * chunkCapacity`. All pages for a book must agree on the book ID,
page count, object length, chunk capacity, duration, media type, and object
digest. A reader rejects out-of-range indices, inconsistent lengths, invalid
hashes, and non-zero chunk padding.

Media type ID zero is reserved. ID 2 identifies the current SBAC payload. Other
non-zero IDs are structurally preservable, but a reader must not guess their
meaning or attempt playback without a registered profile. Unrecognized payloads
can still be reconstructed and downloaded byte-for-byte when all chunks arrive
and the complete object hash verifies.

## Full-object and incremental operation

The canonical downloadable object is the concatenation of the unpadded chunks
in page-index order. This reconstructs the original SBAC bytes exactly; future
media profiles must likewise define whether their canonical object is an
original file or an explicitly identified encoded representation. CSA does not
silently transcode or normalize file bytes.

Incremental operation is optional and profile-dependent:

- A reader may consume only a contiguous, hash-verified prefix of page chunks.
  Later pages beyond a gap are retained but must not be presented as a
  continuous stream.
- SBAC v1 can expose complete token-frame ranges after its variable-length
  header is available. The current DAC profile supports incremental decoding.
  Playback capabilities are declared by the inner SBAC profile metadata; the
  CSA v1 page header and PCT1 transport framing do not claim codec capabilities.
  The generated CSA manifest reports the SBAC capabilities for reader tooling.
- Other codecs may require the entire file, initialization data, packet
  boundaries, future context, or a seek index. Their profile must state which
  conditions apply. If the decoder cannot safely stream, the reader buffers the
  complete verified object, then performs full decode/playback or offers a
  download.
- A media type that cannot be decoded by the current application remains
  available for exact download after full verification; it must not be reported
  as playable merely because its CSA envelope is valid.

## Extensibility and versioning

CSA v1 is fixed-layout. Do not assign new meanings to its fields or change the
meaning of media type ID 2. New media types may use newly registered non-zero
IDs when they fit the v1 byte-range and duration semantics. Unknown IDs remain
opaque data.

A future CSA version should use a new magic/version and a length-delimited
manifest/extension area. It should provide a namespaced media type and codec
profile identifier, optional original filename and MIME type, explicit chunk
mode (`byte-range` or codec access unit), timestamps/timebase, initialization
data references, dependency/keyframe flags, and per-chunk plus whole-object
integrity hashes. Optional fields must be safely skippable; unknown required
fields prevent playback but not byte-preserving download. Existing versions
remain immutable and readable according to their registered profiles.

Adding a CSA profile requires defining both full-object reconstruction and
playback behavior. Incremental playback is a capability of the media profile
and decoder, not a promise made by the CSA envelope itself.

## Current implementation

The implementation creates CSA v1 pages for SBAC containers and can preserve
unrecognized non-zero media type IDs for verified full-object download. The
Soundbook reader decodes only the pinned SBAC/DAC profile. Legacy Soundbook
page envelopes are not accepted; audio must use a registered CSA media profile
and its specified SBAC/container path before Soundbook will play it.
