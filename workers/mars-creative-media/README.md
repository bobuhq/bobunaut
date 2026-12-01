# BOBU V3-D2 local media encoder

This prototype encodes static JPEG, PNG, and WebP files on a trusted local workstation. It has no BOBU application integration. The validation machine ran arm64 macOS, Node.js 26.12.0, FFmpeg 9.0.2, and libwebp 1.6.0 (libsharpyuv 0.4.2). The encoder uses existing `ffmpeg`, `cwebp`, and `dwebp` executables on a trusted `PATH`. The focused tests also use `img2webp` to generate an animated fixture. Use Node.js with the built-in `node:zlib` CRC-32 API, available beginning in Node.js 22.2.0.

## Run locally

Use a pre-existing local input and a private output directory on a filesystem that supports hard links. This example assumes a shell variable named `local_image` containing a local JPEG, PNG, or WebP path.

```sh
output_dir="$(mktemp -d /private/tmp/bobu-d2-output.XXXXXXXX)"
node workers/mars-creative-media/encode.mjs "$local_image" "$output_dir"
node --test workers/mars-creative-media/encode.test.mjs
node workers/mars-creative-media/benchmark.mjs
```

The CLI prints JSON and exits nonzero on errors. Code can import the synchronous `encodeLocal(inputPath, outputDirectory, { timeoutMs })` API. The result contains source format, stored and oriented dimensions, orientation, byte length, and SHA-256. Each profile reports dimensions, quality, candidate byte length and SHA-256, source bytes divided by candidate bytes, fractional reduction, and publication outcome. The result also identifies the encoder version and policy version.

## Encoding policy

Policy `bobu-v3-d2-1` accepts regular local files up to 5 MiB, 16,000,000 pixels, 8192 pixels per axis, and four decoded channels. Before calling image decoders, the prototype checks container signatures, structure, and dimensions. It rejects APNG and animated WebP. The PNG check verifies chunk CRCs and inflates the raster with a bounded expected length. JPEG marker validation and FFmpeg's strict decode checks, and WebP container validation and libwebp decoding, check for malformed or truncated content.

FFmpeg applies EXIF orientation and Lanczos resizing. `cwebp` generates the 256-pixel candidate at quality 55 and the 512-pixel candidate at quality 75, with lossless alpha encoding. The candidate fits within its square box with proportional dimensions rounded to integer pixels and clamped to at least one pixel per axis. Output metadata is stripped. Each generated candidate is inspected and decoded before publication.

An optimized candidate is strictly smaller than the source and is published as `creative-256.webp` or `creative-512.webp`. Equal or larger candidates report `use_source` with reason `candidate_not_smaller` and a null path. The reported size and hash still describe the evaluated candidate. The fallback points the caller back to its original source, including the original format, metadata, and orientation. Invalid input and tool failures produce explicit errors.

The encoder reads a bounded snapshot and passes fixed private filenames to subprocesses using argument arrays. FFmpeg is restricted to the file protocol and explicitly selected image demuxers. The prototype fails if either target name exists. It publishes each file with a hard link from staging so concurrent creation of that name cannot overwrite an existing path. Publication is atomic per file. With concurrent writers, a later link failure can leave an earlier optimized file in place. The calling code should give each job a dedicated output directory.

## Benchmark

One local run used synthetic fixtures and measured elapsed wall-clock time around `encodeLocal`, including validation, process startup, both candidates, and cleanup. Fixture generation was outside the timer. The script stages fixtures and a JSON report in a private directory under `/private/tmp`, prints the JSON, and removes the directory. The byte counts below are candidate sizes. Ratios divide source bytes by candidate bytes. A dagger marks a fallback.

| Fixture | Elapsed ms | Source bytes | 256 candidate bytes / ratio | 512 candidate bytes / ratio |
| --- | ---: | ---: | ---: | ---: |
| Fine text and logo | 258.052 | 31,079 | 9,952 / 3.12× | 33,606 / 0.92× † |
| Photographic gradient | 191.064 | 70,070 | 806 / 86.94× | 2,092 / 33.49× |
| Transparent | 258.959 | 35,705 | 4,802 / 7.44× | 12,590 / 2.84× |
| Wide | 160.512 | 20,621 | 418 / 49.33× | 914 / 22.56× |
| Tall | 152.117 | 61,755 | 354 / 174.45× | 788 / 78.37× |
| Small | 128.766 | 74 | 80 / 0.93× † | 80 / 0.93× † |
| Large valid, 4000 × 4000 | 645.483 | 783,399 | 9,494 / 82.52× | 84,396 / 9.28× |
| Invalid signature | 0.240 | 23 | Rejected | |
| Oversized bytes | 0.088 | 5,242,881 | Rejected | |
| Oversized axis | 0.062 | 183 | Rejected | |

The measurements are fixture-specific. The highly compressible synthetic gradients and size differences between the source and candidates can produce unusually high ratios. The text fixture measures bytes and elapsed time. Readability and color fidelity require visual assessment. CPU utilization and peak process-tree memory were unmeasured.

## Runtime and security limitations

- The default and maximum subprocess deadline is 20 seconds shared across the job. A timed-out direct child receives SIGKILL, and subprocess output is capped at 32 KiB per stream. Synchronous filesystem operations and in-process PNG validation are outside hard cancellation. Child-process descendants and the full process tree have no OS-enforced lifetime limit.
- The pixel, channel, and raster limits reduce exposure to decompression bombs. Header validation alone is insufficient. There is no OS-enforced memory, CPU, or scratch-disk quota. A 16-bit, four-channel image can require around 128 MB for the decompressed PNG raster alone, with additional allocation for validation, codec buffers, and intermediate images.
- The prototype relies on native codecs and trusts the installed binaries, their environment, parent directories, and the local filesystem. A local pathname could resolve to a remotely mounted filesystem. There is no OS network sandbox, and the parser and native codecs have limited synthetic validation.
- Snapshot hashing identifies the exact bytes the prototype read. It does not establish object immutability or bind production approval to the inspected bytes.

Before production use, pin and maintain the codec builds, isolate each job with OS-level resource and network controls, test malformed and adversarial media across codecs, and validate readability and color and transparency fidelity with representative approved assets. Define transactional publication and resolve approval-byte binding, mutable source objects, restore ambiguity, and stale public advertisement references before integrating with production workflows.
