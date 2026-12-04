# SBAC v1 audio container format

SBAC means **Soundbook Audio Codec**. It is the versioned binary container for
compressed audio. Version 1 stores Descript Audio Codec (DAC) tokens; it is not
a WAV file or a copy of the source audio. The `.sbac` file contains the token
payload and the metadata needed to validate and decode it. `encode-dac` creates
this file; `pack-dac` transports its bytes in CSA pages without changing the
container.

SBAC files may be carried unchanged inside [CSA](./CSA-FORMAT.md) pages, which
may in turn be transported using [PCT1](./PCT1-FORMAT.md).

All multibyte integers are unsigned big-endian. The fixed header is 104 bytes.
Optional extension records follow it, and the token payload begins at the
declared `headerLength`.

| Offset | Size | Field | v1 meaning |
|---:|---:|---|---|
| 0 | 5 | Magic | ASCII `SBAC` followed by a zero byte |
| 5 | 1 | Container version | `1` |
| 6 | 2 | Header length | `104` plus aligned extension records |
| 8 | 4 | Sample rate | `44100` Hz in the current DAC profile |
| 12 | 4 | Frame rate | `86` nominal frames/second in the current profile |
| 16 | 4 | Frame count | Number of token frames |
| 20 | 1 | Codebook count | `9` in the current profile |
| 21 | 1 | Bits per token | `10` in the current profile |
| 22 | 1 | Packing version | `1`: frame-major, most-significant bit first |
| 23 | 1 | Reserved flags | Must be `0` |
| 24 | 8 | Source duration | Microseconds |
| 32 | 32 | Model SHA-256 | Digest of the pinned DAC model artifact |
| 64 | 8 | Payload length | Packed payload size in bytes |
| 72 | 32 | Payload SHA-256 | Digest of the packed token payload |
| 104 | Variable | Header extensions | Zero or more aligned TLV records |
| `headerLength` | Variable | Token payload | Packed tokens |

`headerLength` must be at least 104, no greater than the file length, and
four-byte aligned. Each extension is a big-endian unsigned 16-bit type, a
big-endian unsigned 16-bit value length, the value bytes, then zero padding to
the next four-byte boundary. Type `1` is the UTF-8 codec profile identifier.
Type `2` is the exact unsigned 32-bit sample count per codec frame. Type `3` is
an unsigned one-byte playback capability bitmask: bit 0 means full-object
decoding is supported, and bit 1 means incremental decoding is supported.
Unknown bits and a zero value are invalid. The current profile identifier is
`descript-dac-hf-c1bc521-44khz-9cb`; its type-2 value is `512`, and new
encodings set both type-3 bits. The integer frame-rate field is the floor of
`sampleRate / samplesPerFrame` for profiles whose exact rate is fractional.
Duplicate types, invalid UTF-8, truncated records, and non-zero padding are
invalid. Types with bit 15
set are critical for decoding: a reader that does not understand one must not
decode the payload, but can still preserve or download the complete SBAC file.
Unknown non-critical extensions must be preserved when rewriting a file.

## Token packing

Tokens are ordered frame-major: all codebooks for frame 0, followed by all
codebooks for frame 1, and so on. Each token is an unsigned codebook index
packed most-significant bit first, with no byte alignment between tokens or
frames. In the current profile, a frame has 9 ten-bit tokens (90 bits); frame
boundaries are not byte-aligned. Incremental readers must extract frame ranges
by bit offset rather than requiring each frame to begin on a byte boundary.
Unused low bits in the final payload byte must be zero.

The payload length is exactly
`ceil(frameCount * codebookCount * bitsPerToken / 8)`. Token indices must fit
the declared bit width. The pinned model has codebook cardinality 1024,
so its ten-bit token indices range from 0 to 1023.

## Validation requirements

A reader must reject:

- Unknown container or packing versions, non-zero reserved flags, or an
  unsupported header length.
- Zero or invalid dimensions, dimensions that overflow safe length arithmetic,
  or a payload length inconsistent with the token dimensions.
- A file whose length is not exactly the header plus the declared payload.
- A payload with a mismatching SHA-256 or non-zero trailing padding bits.
- An unsupported model/profile for the requested decode path.

SBAC v1 defines frame-major quantizer-token payloads. The profile identifier
and model digest identify how those tokens are to be decoded; they do not embed
model weights or executable code. A decoder must have the matching, separately
distributed model artifact available. Other AI models may use v1 when they use
this token layout and provide a distinct profile ID and model digest. A codec
with a different payload layout requires a new SBAC version/profile definition;
it must not reinterpret v1 fields. Existing media files such as Ogg Opus, WAV,
or MP3 are not SBAC payloads. To use one as a Soundbook media object, a CSA
profile must explicitly identify it and define reconstruction and playback
behavior; PCT1 alone can transport its bytes but does not make it playable.

The payload digest protects the packed token bytes, not the header metadata.
An enclosing CSA page envelope additionally protects each
transport chunk and the complete container.

## Current v1 profile

The current profile uses the Hugging Face `descript/dac_44khz` model at pinned
repository revision `c1bc521685adf9cfe247bc39a5ca58917eda1ac4`:

- 44.1 kHz mono decoded audio
- 512 decoded samples per token frame; exact frame rate is `44100 / 512`
  (approximately 86.13 frames/second; the header stores nominal integer `86`)
- 9 residual vector-quantization codebooks
- 1024 entries per codebook, represented by 10-bit indices
- Hugging Face `model.safetensors` SHA-256:
  `6128ebff483a41422b0164d079a3773b0d8d82e64c4293d775994cbf8baf913a`

The reference encoder normalizes source audio to -16 dB before tokenization.
SBAC v1 does not store the original source loudness, so decoded output uses the
codec's normalized level. The source duration in the header is used to trim
padding introduced to complete the final DAC frame.

## Decoding and playback capability

The complete SBAC file is the durable, downloadable representation. Full
decoding requires a decoder for the declared profile and its matching model.
Incremental decoding is available for this profile because token frames have a
fixed size and known timebase: a reader can decode complete frame ranges as
they arrive, including ranges that cross packed-byte boundaries. A profile
whose frames depend on future context or cannot be independently decoded must
declare that capability in its profile
definition and use full-buffer decoding unless its decoder can safely stream.
The format does not promise that every model supports incremental playback.
New files declare these capabilities using extension type 3. If incremental
decoding is absent but full decoding is declared, a player requesting
incremental operation must fall back to full decoding. Older files without
type 3 use their registered profile definition; the current DAC profile
supports both modes.

## Versioning and extensibility

V1 extension records add optional profile metadata without changing the token
layout. Never change the meaning of an existing type or field. New token
profiles may use new profile IDs and model digests when the v1 payload rules
still apply. A different payload organization or incompatible decoding
contract requires a new container version with an explicit codec/profile ID,
decoder configuration, and access-unit framing. Readers must distinguish
"valid and preservable" from "supported for decoding": an unknown profile may
be downloaded intact even when playback is unavailable.

The current JavaScript implementation of the header and token packing is in
[`src/sbac-format.js`](./src/sbac-format.js). This document
defines the v1 byte format; implementation-specific restrictions, such as a
decoder's supported profile, must not be interpreted as changes to the format.
