# Architecture

Cadence separates the reader's source locations, speech generation, and audio playback. A model can be loaded without any chapter audio being ready; a prepared chapter can play without loading the model again.

## Runtime boundaries

| Component              | Responsibility                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Web reader             | Import and index text, present the reading cursor, manage navigation and model selection                                        |
| Browser voice worker   | Load one selected browser model and generate timed audio away from the UI thread                                                |
| Playback coordinator   | Request passages, prioritize playback over queued preparation, reject stale results, and connect audio time to source positions |
| Audio output           | Schedule buffers and track the audible source clock, including speed-processing delay                                           |
| Prepared-audio storage | Preserve completed passages and their source/model identity; validate completeness before ready replay                          |
| Python companion       | Install native runtimes and selected weights, own process lifetime, and expose the model lifecycle                              |
| Node voice service     | Provide optional Kokoro inference behind the web server's configured hosted route                                               |

The existing implementations are [the reader library](../../apps/web/lib/reader), [the companion](../../apps/companion), and [the voice service](../../apps/voice-server). There is no cross-application package layer until shared code has more than one consumer.

## Source positions are the common coordinate system

Import produces readable sections and blocks, then indexes their source words. Reading, seeking, bookmarks, preparation ranges, and highlighting refer to those indexed positions. The displayed pages are a presentation choice; they must not determine listening-unit boundaries.

Pronunciation frontends may normalize numbers and punctuation for a model, but must retain a mapping back to the submitted source text. Audio responses carry source character offsets and timing. Missing or inconsistent mappings are errors; generated replacement text or guessed neural timestamps must not conceal them.

Kokoro browser timing uses model duration output mapped through its phoneme frontend. Kitten uses decoder durations with its source mapping. Native Qwen depends on a separately loaded forced aligner. These mechanisms have different error sources, so model readiness alone cannot establish alignment quality. System speech depends on browser boundary events.

## Playback and preparation share work

Listening units derive from EPUB navigation, PDF bookmarks, or semantic headings. Without suitable structure, the document is one unit. Leaf destinations define the smallest useful ranges, with parent introductory text retained when it contains content.

Direct playback generates short source passages and requests their successors while audio is playing. Outline preparation queues the same kind of passages in advance. Work is serialized and prioritized so background preparation does not create an unbounded inference queue or load another selected model alongside the current one.

Completed audio is reusable by playback and preparation. Cancellation invalidates a job's future effects; a model switch or source jump must not let an old result move the new reading cursor. A worker may still finish a non-interruptible inference, so cancellation and runtime ownership cannot be inferred from a rejected browser promise alone.

A producer slower than playback will eventually exhaust any finite partial buffer. The current progressive path exposes underflows instead of guaranteeing that it can avoid them. Full-unit preparation removes further inference from that replay; [verification](../operations/verification.md) keeps these two cases separate.

## Cache identity and completeness

Prepared audio is keyed by document/range, exact source text, and synthesis identity. Browser synthesis identity includes asset hashes and frontend/runtime information. Remote runtimes can advertise an identity; unversioned sessions are conservatively isolated. Model, voice, instruction, and runtime changes must not reuse incompatible audio.

A unit is complete only when stored passages cover its entire range. Its audio payload and timing remain validated on retrieval. A partially generated unit must never be labeled complete simply because its last request succeeded.

Durable audio uses IndexedDB. When browser policy or quota prevents durable storage, a bounded session buffer may be used and is identified separately in the UI. Protected playback ranges must not be evicted to make room for unrelated preparation. Model installation and generated audio use separate stores and lifecycles.

## Deployment boundaries

The web app can serve browser weights from the same origin as the reader; that does not make its web server the inference runtime. Native speech still needs the Python companion or the optional Node service. The latter can be colocated with the web app where the deployment supports a native Node process. The repository does not provision infrastructure automatically.

Hosted provider credentials remain server-side. Native companion requests use a configured local origin policy. Article import crosses the server's network boundary and must preserve its URL, redirect, and size checks. See [Security](../../SECURITY.md) before exposing these services publicly.
