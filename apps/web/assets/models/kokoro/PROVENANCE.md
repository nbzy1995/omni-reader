# Browser voice model assets

These files are neural model weights, tokenizer vocabulary, and voice style
embeddings. They are not recordings of the sample book or user documents.
The reader runs inference locally in a browser Web Worker.

Source: https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX-timestamped

Pinned revision: `dd4401a9add81ac692d20e240d22ec9dda82cc29`.

Upstream model: https://huggingface.co/hexgrad/Kokoro-82M (Apache-2.0).

`kokoro-q8-*.bin` contains `onnx/model_quantized.onnx`, split into 16 MiB
pieces. `kokoro-q8f16-*.bin` contains `onnx/model_q8f16.onnx`. Concatenating a
model's parts in manifest order exactly reproduces the original ONNX file.
`manifest.json` records original and per-part byte lengths and SHA-256 hashes.
Installation verifies each downloaded part before storing it.

The graph exposes `waveform` and `durations`. Durations are the model's own
predicted phoneme durations, not independently measured forced alignment.
Source-word phoneme mapping and timing conversion are in
`lib/reader/browser-phonemes.ts`.

Reproduce these assets from the pinned source with
`python3 scripts/fetch-browser-voices.py` after `npm ci`.
