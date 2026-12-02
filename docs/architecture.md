# Architecture

Omni Reader separates document positions, speech generation, and audio playback. A loaded model does not imply that chapter audio is ready; a fully prepared unit can play without loading the model again. This document describes the implementation. [Requirements](../REQUIREMENTS.md) preserve the requested behavior, and [Testing](testing.md) records acceptance gaps and evidence.

## Components and dependencies

| Component              | Responsibility                                                                                                                  | Implementation                                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Reader                 | Import documents, index source words, present the cursor, and manage navigation and model selection                             | [Reader UI](../apps/web/app/page.tsx), [document importer](../apps/web/lib/reader/documents.ts)                       |
| Browser voice worker   | Load one selected browser model and generate timed audio away from the UI thread                                                | [Worker](../apps/web/lib/reader/browser-voice.worker.ts), [lifecycle client](../apps/web/lib/reader/browser-voice.ts) |
| Playback coordinator   | Request passages, prioritize playback over queued preparation, reject stale results, and connect audio time to source positions | [Playback](../apps/web/lib/reader/playback.ts)                                                                        |
| Audio output           | Schedule buffers and track the audible source clock, including speed-processing delay                                           | [Buffered audio](../apps/web/lib/reader/buffered-audio.ts)                                                            |
| Prepared-audio storage | Store completed passages and their source/model identity; validate completeness before replay                                   | [Prepared audio](../apps/web/lib/reader/prepared-audio.ts)                                                            |
| Python companion       | Install native dependencies and weights, own process lifetime, and expose model lifecycle operations                            | [Companion README](../apps/companion/README.md)                                                                       |
| Node voice service     | Provide optional Kokoro inference behind the web server's configured hosted route                                               | [Voice service README](../apps/voice-server/README.md)                                                                |

The Node voice service has a direct build dependency on the web reader's pronunciation code. Its [frontend build](../apps/voice-server/scripts/build-frontend.mjs) bundles `preparePhonemes`, `timingsFromDurations`, and `decoderDurationFrames` from `apps/web/lib/reader` and records source hashes. Changes to those utilities affect both consumers even though they are not a separate workspace package.

## Documents and source coordinates

The [importer](../apps/web/lib/reader/documents.ts) accepts unencrypted EPUB, PDF with extractable text, text, Markdown, HTML, and pasted text; its file-size limit is 60 MiB. The [article route](../apps/web/app/api/article/route.ts) fetches public URLs and extracts readable content. Pages requiring login, blocking automated requests, or depending on unsupported rendering can fail. Import warnings identify missing text.

Imported sections and blocks are indexed into source words. Navigation, bookmarks, preparation ranges, and highlighting share those positions. The reader reflows extracted content; display pages do not define listening units. It does not currently control Apple Books or Preview, reproduce PDF page layouts, or perform OCR.

Pronunciation frontends can normalize numbers and punctuation for a model, but retain mappings to the submitted source text. Audio responses carry source character offsets and timing. Missing or inconsistent mappings are errors; replacement source text or guessed neural timestamps must not conceal them.

Browser Kokoro maps model duration output through its phoneme frontend. Kitten uses decoder durations with its source mapping. Native Qwen uses a separately loaded forced aligner. System speech relies on browser boundary events. Each path has different error sources; runtime readiness does not establish alignment or arbitrary-text pronunciation quality.

Qwen alignment input exposes punctuation-separated lexemes to the aligner's whitespace tokenizer while retaining the original TTS source and UTF-16 mapping. The strict mapper checks all source coverage and other invalid intervals before treating a word interval as collapsed. Bounded same-PCM re-alignment may restore real word timestamps; it never interpolates them.

When all retries still collapse, independent unprompted English ASR agreement can permit `verified-passage` audio. Its empty word-timing list, full source range and exact source/WAV hashes form a separate transport/storage contract. The original clip is retained intact, with no inferred sentence boundaries. The reader labels **Passage audio · no word timing**, holds a source anchor, and suppresses spoken-word highlights. Actual decoded audio time remains seekable. Selecting an interior source word requests fresh speech from that exact source into a bounded session overlay, preserving the saved passage; replay from its start needs no inference. A verified passage cannot be cropped or joined under its original verification claim. Word-synchronized playback resumes when a subsequent clip has valid word timings.

Time-based navigation uses available audio timing and becomes approximate outside that range. The book progress slider represents source position, not an exact duration estimate. Following the spoken cursor and browsing display pages are separate states, allowing manual browsing without losing the playback position.

## Speech runtimes and lifecycle

| Mode             | Available integration                         | Passage processing                                    |
| ---------------- | --------------------------------------------- | ----------------------------------------------------- |
| Browser          | Kokoro Q8, Kokoro Q8/F16, Kitten Pico English | ONNX Runtime Web in a WASM worker in the reader tab   |
| Native companion | Native Kokoro, Qwen3-TTS 0.6B and 1.7B        | Configured local Python service                       |
| Hosted           | Server-configured Kokoro or ElevenLabs        | Web backend and its configured speech service         |
| System           | Browser/operating-system voices               | Browser speech service; behavior depends on the voice |

There is no browser Qwen runtime in this version. Hosted choices appear only when the backend is configured; their presence does not establish a successful live request. Native Kokoro uses a different runtime artifact from the browser versions. Model family, precision, size, voice, and runtime remain explicit selections; resource management does not silently substitute them.

The model lifecycle distinguishes **Install** (download and verify required assets, then initialize), **Load** (initialize installed files), **Unload** (release the runtime, retain files), **Remove** (delete that model's installation), and **Cancel** where the operation supports it. **Installed** means files are available but the runtime is unloaded; **Ready** means the runtime is loaded, not that any listening unit is prepared.

Browser installation happens within the app. Native Kokoro and Qwen use the same reader lifecycle controls after the companion has been bootstrapped separately; an entirely in-app native bootstrap is not implemented. The browser worker unloads after inactivity. The companion holds one selected TTS pipeline and uses explicit unloading; Qwen alignment can require an additional process. Native storage paths, shared dependencies retained after removal, and process limits are documented in the [companion README](../apps/companion/README.md).

Native installers, download workers, inference workers and the opt-in Mac benchmark
share an [owned-process layer](../apps/companion/owned_process.py). A native operation
requires process observation and a harmless session/signal/reaping check before
heavy work. The owner retains its original child until live group cleanup is
observed, then consumes its exit status; a recorded numeric group ID alone cannot
authorize a later signal. Unavailable observation is an error, never an empty group.
The model manager retains unresolved ownership and its directory lock, reports
non-ready state, and confirms cancellation only after cleanup. Explicit retries
finish that cleanup before new work. Hardware identity fallback in the benchmark
does not relax its separate measurement and process-control gates.

## Playback and preparation

[Listening units](../apps/web/lib/reader/outline.ts) derive from EPUB navigation, PDF bookmarks, or semantic headings. Without suitable structure, the document is one unit. Leaf destinations define the smallest useful ranges, with parent introductory text retained when it contains content. Display pages are never preparation jobs.

Direct playback generates short source passages and requests successors while audio plays. Outline preparation queues the same kind of passages in advance, either for one unit or the book's remaining units. Completed audio is reusable by both paths, so a prepared unit can play while another is being generated. Work is serialized and prioritized: background preparation must not create an unbounded inference queue or load another selected model alongside the current one.

Cancellation invalidates a job's future effects. A source jump, model change, or voice change must not let an old result move the new cursor or populate an incompatible cache. A worker may still finish a non-interruptible inference, so a rejected browser promise alone does not establish that inference stopped or runtime ownership was released.

If generation is slower than consumption, any finite partial buffer eventually empties. The current progressive path exposes **Buffering** while waiting for more audio; generation, timing, storage, and connection failures instead produce errors. Full-unit preparation removes inference from that unit's replay. Neither mechanism establishes uninterrupted fresh-generation playback; the measured limits remain in [Testing](testing.md).

## Cache identity and storage

Prepared audio is keyed by document/range, exact source text, and synthesis identity. Browser identity includes asset hashes and frontend/runtime information. Remote runtimes can advertise an identity; unversioned sessions are conservatively isolated. Model, voice, instruction, or runtime changes must not reuse incompatible audio.

A unit is complete only when stored passages cover its entire source range. Audio payloads and timings are validated again on retrieval. A partially generated unit cannot be labeled complete merely because its latest request succeeded.

Durable prepared audio uses IndexedDB. When browser policy or quota prevents durable storage, a bounded session buffer is available and identified separately from saved audio. Session-only audio does not survive closing the tab, and its capacity can prevent completing a large unit. Playback ranges are protected from eviction for unrelated preparation.

Documents, reading positions, and bookmarks are local to the browser and site; there is no account or cross-device synchronization. Browser model assets and generated audio have separate stores and lifecycles. Clearing saved audio removes this book's prepared audio; removing a book removes its audio too. Model removal targets its installation, while clearing browser site data removes the site's stored books, model files, and audio. Native model storage remains outside browser storage.

## Network and deployment

Local file parsing happens in the browser. Browser speech does not send passages to a speech server. Model installation downloads assets from the reader's host; developers prepare those assets using explicit, pinned upstream downloads. Serving weights from the same origin does not make the web server the inference runtime.

Native and hosted narration send the selected passage to the configured service, not the original book file. Hosted narration can involve a third-party provider; credentials remain server-side. Companion requests follow an exact configured origin policy. The optional Node service can run beside the web app on a host that supports its process; the repository does not provision that infrastructure. Runtime-specific setup belongs in the app READMEs and [Contributing](../CONTRIBUTING.md).

The serve-only Vite companion plugin declares the availability of `/bridge`; fresh native settings use that capability without inspecting the page's port. Production defaults to the standalone loopback companion. A separately persisted native address preserves saved and edited endpoints through hosted-mode switches. A process-observation refusal remains non-ready and directs the user to a normal supported local session; the reader does not relax process ownership or cleanup checks.

Article import sends the requested URL to the web server and uses a DNS service for public-address checks. Preserve its URL, redirect, network, and size validation when changing the route. See [Security](../SECURITY.md) for service exposure and data boundaries. Development evidence can include document titles, source text, and generated audio; capture and review procedures are in [Testing](testing.md#capture-evidence).
