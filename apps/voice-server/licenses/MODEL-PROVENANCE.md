# Kokoro Q8 model assets

The server uses neural model weights, tokenizer vocabulary, and voice style
embeddings. These assets are not recordings of sample books or user documents.
They are downloaded explicitly and are not committed to this repository.

Source: <https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX-timestamped>

Pinned revision: `dd4401a9add81ac692d20e240d22ec9dda82cc29`.

Upstream model: <https://huggingface.co/hexgrad/Kokoro-82M> (Apache-2.0).

`kokoro-q8-*.bin` contains `onnx/model_quantized.onnx`, split into 16 MiB pieces.
Concatenating the model's parts in manifest order reproduces the pinned ONNX file.
[`assets/manifest.json`](../assets/manifest.json) records the original and
per-part byte lengths and SHA-256 hashes. The downloader verifies each asset.

The graph exposes `waveform` and `durations`. Durations are the model's predicted
phoneme durations. Source mapping and timing conversion are shared with the reader
in `apps/web/lib/reader/browser-phonemes.ts`, and bundled at build time.

From the repository root, reproduce the assets with:

```sh
npm run setup:models --workspace=@omni-reader/voice-server
```
