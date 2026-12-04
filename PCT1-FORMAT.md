# PCT1 v1 format specification

PCT1 means **Physical Chunked Transfer v1**. It transports arbitrary binary
objects as independently recoverable chunks and coding symbols. PCT1 does not
interpret audio, codec, model, or file-format content; those semantics belong
to SBAC, CSA, or the transferred file itself.

See [CSA-FORMAT.md](./CSA-FORMAT.md) for audio chunking and
[SBAC-FORMAT.md](./SBAC-FORMAT.md) for the current compressed-audio container.

The current physical adapter places one PCT1 text frame in each QR symbol. The
same logical transfer can be carried by another physical channel if that
channel preserves the PCT1 frame bytes and their ordering/identity. QR layout,
camera scanning, and Base45 text representation are carrier concerns, not
audio-format semantics.

## Text frame and binary layout

A printable v1 frame is `PCT1:` followed by Base45 encoding of the binary
frame. Base45 uses the alphabet and byte grouping defined by RFC 9285. After
decoding, the frame is:

| Offset | Size | Field | Meaning |
|---:|---:|---|---|
| 0 | 16 | Transfer ID | Opaque identifier shared by all frames in a transfer |
| 16 | 8 | Object length | Original binary object length |
| 24 | 32 | Object SHA-256 | Digest of the complete original object |
| 56 | 4 | Page index | Zero-based object-chunk index |
| 60 | 4 | Page count | Number of object chunks |
| 64 | 4 | Chunk length | Unpadded bytes in this object chunk |
| 68 | 4 | Chunk capacity | Fixed chunk size for this transfer |
| 72 | 2 | Symbol size | Data bytes in one RaptorQ symbol |
| 74 | 2 | Repair-symbol count | Number of repair symbols per page |
| 76 | 4 + symbol size | RaptorQ packet | Four-byte packet metadata and symbol bytes |
| end - 4 | 4 | CRC-32 | CRC of all preceding decoded frame bytes |

All integers are unsigned big-endian. The binary frame size is
`76 + 4 + symbolSize + 4` bytes. `chunkCapacity` must be a positive multiple of
`symbolSize`; the number of source symbols is their quotient. Every page has
that many source symbols plus the declared repair symbols. Each QR frame
contains one RaptorQ packet from exactly one page.

`pageCount` is `max(1, ceil(objectLength / chunkCapacity))`. A page's chunk
length is `min(chunkCapacity, max(0, objectLength - pageIndex * chunkCapacity))`.
All frames in a transfer must agree on the transfer ID and file metadata.
Invalid ranges, inconsistent metadata, malformed RaptorQ packets, or a CRC
mismatch are rejected.

## Page and full-object semantics

A PCT1 *transport page* is one fixed-size byte range of the original object.
Several PCT1 QR symbols encode that page using RaptorQ; symbols within a page
are not themselves audio chunks. These transport pages are distinct from CSA
audio pages, which define media chunking and playback semantics.

After enough source/repair symbols reconstruct every page, concatenate each
page's unpadded bytes by page index. The result must have the declared object
length and SHA-256. A complete transfer therefore reproduces arbitrary source
bytes exactly and can be offered as a download or passed to a format-specific
decoder.

PCT1 also permits partial page recovery. A consumer can inspect verified page
chunks before the whole object is complete, but PCT1 alone cannot say whether
those bytes are safe for playback. For incremental audio, an upper layer such
as CSA must declare access units, timing, dependencies, and decoder
requirements. If the upper-layer format cannot stream, buffer the complete
verified object for full decode/playback or download.

CRC-32 detects accidental frame corruption. The object SHA-256 detects
reconstruction errors; neither provides sender authentication.

## Carrier separation

The v1 logical frame is carrier-neutral. The current QR adapter serializes it
as Base45 text with the `PCT1:` prefix because QR symbols carry text. A future
NFC, BLE, optical, or network adapter may carry the decoded binary frame
directly or apply its own framing, while preserving the PCT1 transfer ID,
page/symbol data, integrity checks, and version identity.

The binary header does not repeat the printable prefix, so a non-text carrier
must identify the PCT1 version out-of-band or use an adapter envelope that
does.

Carrier adapters must declare their own capacity and ordering behavior. They
must not reinterpret PCT1 file bytes or change audio semantics. A transfer that
uses more than one carrier must still resolve to one PCT1 version and one
consistent set of object metadata.

## Versioning and extensibility

PCT1 v1 has no extension area; its printable version prefix selects the exact
binary layout above. Do not repurpose reserved or existing fields. Changes to
header layout, packet semantics, checksum, or compatibility rules require a
new version identifier (for example, `PCT2:`) with an explicit negotiation and
decoder path. A reader must reject an unknown required version rather than
guessing.

PCT1 remains media-agnostic: new codecs, AI models, and file types do not
require PCT1 changes as long as their bytes fit the transfer limits. New
transport requirements should be added as versioned carrier adapters or a new
PCT version, not hidden in CSA/SBAC fields.

## Current implementation

The implementation supports PCT1 v1 over QR/Base45 and reconstructs arbitrary
files byte-for-byte. It does not currently implement a non-QR carrier adapter.
PCT1 itself performs no media decoding; the current Soundbook application
accepts CSA pages and decodes only the pinned SBAC/DAC profile.
