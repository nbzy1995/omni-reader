# Optional voice server

This Node service runs the pinned Kokoro Q8 ONNX model on the CPU and returns WAV
audio with model-derived word timings. It is an optional server-side alternative
to browser inference and the Python companion. It does not provide Qwen.

## Setup

Install the repository's npm workspaces, then explicitly download the model:

```sh
npm ci
npm run setup:models --workspace=@omni-reader/voice-server
```

The downloader checks the pinned model, voice-pack, and tokenizer byte lengths and
SHA-256 hashes. Downloads stay under `assets/` and are ignored by Git. The build
bundles pronunciation code from `apps/web/lib/reader`; it does not fetch weights.

Copy `.env.example` to `.env` in this directory and replace the example token with
a random server-only token of at least 32 characters. Start from this directory:

```sh
cd apps/voice-server
npm run build
node --env-file=.env server.mjs
```

Alternatively, set environment variables in the process manager and use
`npm run start --workspace=@omni-reader/voice-server` from the root. The service binds
to `127.0.0.1:8766` by default. Set `PORT` or `CADENCE_BIND_HOST` explicitly if needed.

## Connect the reader

Expose the service through an HTTPS reverse proxy. Configure these **server-side**
variables for the web app:

```dotenv
CADENCE_HOSTED_TTS_URL=https://voice.example.com
CADENCE_HOSTED_TTS_TOKEN=the-same-secret-token-as-the-voice-service
```

The web app's configured native-voice URL requires HTTPS. The token remains in the
web server; it is not sent to the browser. This service does not require a
particular hosting provider. No host or reverse proxy is provisioned by these
commands.

`CADENCE_ALLOWED_ORIGINS` on the voice service can contain comma-separated exact
origins for direct browser clients. Server-to-server requests without an Origin
header do not require an entry. Never put the service token in public client code.

## API and limits

| Endpoint      | Method | Purpose                                |
| ------------- | ------ | -------------------------------------- |
| `/health`     | GET    | Configuration and model load state.    |
| `/v1/voices`  | GET    | The supported Kokoro model and voices. |
| `/v1/warmup`  | POST   | Load and prime the selected voice.     |
| `/v1/narrate` | POST   | Generate one exact source passage.     |

POST requests use `Authorization: Bearer …` and `Content-Type: application/json`.
A narration body contains `model: "kokoro"`, a listed `voice`, and `text`.

The handler permits one active synthesis operation per process. Limits are 1,200
UTF-16 source characters, a 16 KiB request body, 50 seconds of generated audio, and
a 55-second response deadline. A deadline response does not release the inference
slot until the native operation actually finishes. The engine uses one CPU thread
by default and disables ONNX Runtime's process telemetry. Timings come from the
model's predicted durations; they are not independent forced alignment.

This is a single-process prototype service. It has no tenant accounts, distributed
queue, or automatic scaling. Continuous fresh playback still depends on inference
being fast enough to keep the reader's buffer supplied.

## Tests and measurements

```sh
npm run test --workspace=@omni-reader/voice-server
npm run benchmark --workspace=@omni-reader/voice-server
```

Handler tests use a fake engine and do not need model weights. The benchmark runs
fresh inference on public-domain Alice text after the explicit model download; it
reports latency, audio duration, real-time factor, and process memory. It does not
measure browser playback continuity or network latency. Set `CADENCE_BENCH_THREADS`
(1–4), `CADENCE_BENCH_WORDS`, and `CADENCE_BENCH_SEQUENTIAL=1` to vary the measurement.
An optional metrics output path follows `--` in the benchmark command; keep local
measurements outside the source tree.

Model and bundled-code notices are in [licenses/](licenses/). See
[model provenance](licenses/MODEL-PROVENANCE.md) for the exact pinned snapshot.
