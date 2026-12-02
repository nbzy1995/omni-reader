# Testing

## Current acceptance status

**Continuous fresh-generation playback remains unmet.** Omni Reader can prepare an outline unit, reuse its audio, and play saved audio while another unit is generated. Fresh generation can still fall behind playback. Neither five-second startup nor uninterrupted listening through a representative full chapter is established for every supported model/device.

[REQUIREMENTS.md](../REQUIREMENTS.md) preserves the requested behavior. A documented feature or passing unit test is not an acceptance result, and the limitations below are not changes to the requirements.

| Area                   | Current limit                                                                                                  |
| ---------------------- | -------------------------------------------------------------------------------------------------------------- |
| Fresh chapter playback | Generation-caused underflows remain possible                                                                   |
| Startup                | Cold download/load, fresh inference, and prepared replay have different costs; no universal five-second result |
| Native installation    | Companion bootstrap is external; fixture tests do not establish a fresh physical-Mac/Qwen installation         |
| Apple Books/Preview    | No native reader integration                                                                                   |
| Browser Qwen           | Not implemented                                                                                                |
| PDF                    | Extractable text only; no OCR or faithful page rendering                                                       |
| Word alignment         | Depends on the runtime's timing path; arbitrary-text pronunciation parity is not established                   |

## Automated checks and recorded results

[Contributing](../CONTRIBUTING.md#checks) documents prerequisites and commands. `npm run check` covers formatting, types, JavaScript tests, companion tests, asset integrity/package checks, and builds. Fixture providers establish scheduler, storage, protocol, and cancellation behavior; they do not establish real inference speed, browser playback, or physical-device installation compatibility. The optional external-book tests use `CADENCE_EPUB_PATH`; a skip means that document was not exercised.

### Repository checks — 2026-11-29

The publication candidate was checked on Linux with Node.js 24.22.3, npm 11.19.1, and Python 3.12.14.

| Check                                  | Recorded result                                                                                                                                              |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Lockfile installation                  | `npm ci` completed                                                                                                                                           |
| Formatting and TypeScript              | Passed; route types generated before typechecking                                                                                                            |
| Web tests                              | 202 passed; one optional external-EPUB test skipped                                                                                                          |
| Voice-server handler tests             | 16 passed                                                                                                                                                    |
| Companion lifecycle and protocol tests | 21 passed                                                                                                                                                    |
| Production builds                      | Web app and voice frontend built successfully                                                                                                                |
| Production HTTP smoke check            | Reader page, client scripts, voice catalog, model manifest, browser worker, runtime module, PDF worker, sample PDF, and companion download returned HTTP 200 |
| Dependency audit                       | `npm audit` reported zero vulnerabilities, including development dependencies                                                                                |
| Source hygiene                         | Generated assets left tracked source unchanged; original requirements were byte-identical                                                                    |

Pronunciation fixtures were checked against their pinned hashes. Cold model downloads and fresh live speech were not part of this packaging check, so these results do not change playback acceptance status. [GitHub Actions](../.github/workflows/ci.yml) runs the contribution gate on pushes and pull requests.

### Mac review baseline — `45c94dd`

Bob reported the following on Yang's arm64 Mac in Chrome, using fresh Kokoro Q8, Heart, and 1× playback of the bundled 274-word excerpt: speech reached about four seconds / word 15, then recorded one underflow with no ready audio while inference was pending. It resumed with 13.5 seconds ready. Cached replay began with 18.4 seconds ready and no new synthesis request at startup. This establishes an underrun in that run; it does not establish the separate report of voiceless source text.

The review fixes retain ONNX Runtime Web 1.24.3 and Node 1.31.1. The browser worker is unchanged, preserving its synthesis identity and existing prepared-audio keys. No model, precision, voice, or playback speed is substituted.

On Linux x86_64 / isolated Python 3.12.14, the pinned Qwen 0.6B model and forced aligner installed successfully and produced an 8.48-second, 24 kHz public-passage WAV with 21 positive-duration word timings. Repeated real generation also produced zero-duration forced-alignment intervals. That review rejected these with `ALIGNMENT_INVALID_INTERVAL` and the source offset; it did not invent timings or serve an invalid synchronized result. Yang's specific Mac installation failure was still unconfirmed at that stage; the next review below records his reproduced failures. The stricter native alignment implementation changes its synthesis identity: installed model files are retained, but older native prepared-audio identities are not automatically migrated.

Source, DOM, scheduler, and storage regressions cover title repetition, full-document repagination, reflow anchors, independent pane persistence, typography/keyboard scope, cached/uncached seek recovery, silent PCM, suspended output, and concurrent repair of damaged audio. A controlled producer at RTF 0.8 underruns on the unchanged baseline and completes the patched scenario without an underrun; this is a scheduler test, not a measured Mac model result. A producer slower than playback still reports buffering.

The integrated review gate passed on Linux with Node 24.22.3 and isolated Python 3.12.14: **242 web tests, 16 voice-server tests, 37 companion tests, and 7 asset/package tests; no skips**. Formatting, TypeScript and production builds passed. The complete original uploaded EPUB (18 sections, 12,370 indexed words) and the bundled 92-page PDF passed exact source reconstruction/word-ID checks at four page sizes. Private book contents are not published. A separate production HTTP smoke checked the page plus 15 routes/assets, including optional fixture availability and the downloadable companion archive.

Real Kokoro Q8/Heart inference through the unchanged Web/WASM worker under Node produced public-prose, paragraph/punctuation, and normalization passages. The before/after WAV hashes and word timings matched. These runs measure inference delivery on Linux, not browser playback, audible fidelity, target-Mac memory pressure, or chapter continuity. A cloud-browser attempt could not reach the local preview, so the review does not claim a successful live browser smoke test.

### Independent M1 Pro reviews — `5c88edf` and `b103688`

Bob reported 302 automated tests, formatting, types and builds passing on Yang's
M1 Pro with 16 GB RAM for `5c88edf`. Real Chrome checks subsequently confirmed no
repeated EPUB/PDF headings within one source boundary, computed font changes from
Aa, keyboard splitter operation, independent pane collapse, and edge clicks in
both directions. Page-turn smoothness remains unproved. Playback exposed separate
preparing/buffer progress but Kokoro still underflowed at 1×. These are independent
Mac observations supplied in the review conversation; their raw Mac logs and
recordings were not attached here.

| Independent Mac inference run     | Median RTF | Scope                                                     |
| --------------------------------- | ---------: | --------------------------------------------------------- |
| Baseline Kokoro Q8 / Heart        |      2.040 | One-thread Node/WASM, three public passages twice         |
| Review Kokoro Q8 / Heart          |      2.047 | Same six WAVs byte-identical to baseline                  |
| Shipped Kokoro Q8/F16 alternative |      2.068 | Reported comparison; no improvement over Q8 review median |

These are throughput measurements, not Chrome model startup or audible playback
timing. Buffer scheduling cannot make a producer with this measured throughput
run at real time. The ONNX dependency, browser worker, model assets and existing
browser synthesis identity remain at the reviewed baseline. No native engine has
been established as a target-Mac winner.

Bob verified the exact `b103688` bundle and source tree
`a71d798a95e57cebc9a1fae72c4df13cd2f0fd65`, with the product repository and live reader
untouched. Its native preflight still failed under the restricted Mac runner:
both architecture sysctls were unavailable, the first controller was x86_64, and
discovery incorrectly required x86_64 even for functional native uv Python
3.12.16. `/usr/bin/arch -arm64 /usr/bin/true` succeeded there. Explicit arm64 Python
passed; the Intel-only explicit override correctly failed. The current bootstrap
adds that bounded executable probe when earlier evidence cannot establish ARM,
while preserving strict actual-interpreter checks and the old Intel environment.
Bob subsequently verified exact `31dabde` / tree
`67def23726dcbff7fb985e6a59c28f7b7cba784e` and all 410 review-artifact hashes.
Normal and explicit Rosetta controllers both found native uv CPython 3.12.16 with
`CADENCE_PYTHON` unset; the explicit Intel override still failed correctly. His
fixed-PCM ARM alignment also reproduced 19 words and the exact punctuation-joined
UTF-16 offsets 73–79 / 80–86 / 87–90. Those are independently reported Mac results,
not new execution on this Linux host.

The original Qwen warmup failed at UTF-16 offsets 6–8 (`to`) in `Ready to read.`
after weights and TTS warmup succeeded. Independent no-prompt whisper.cpp `base.en`
transcripts retained `her` in the original Mac WAV and `to` in the Linux Alice WAV
with collapsed timing at 98–100. A control with the `beginning` audio removed also
omitted that word in its blind transcript. This supports a timing failure on those
samples, not a diagnosis of the separate unidentified silent-text report.

### Restricted-Mac and passage-audio follow-up

The current alignment adapter exposes punctuation-joined lexemes to the pinned
aligner's whitespace tokenizer without changing TTS input or original UTF-16
positions. Tests cover exact `turned—slowly—and`, astral prefixes, apostrophes,
paragraphs and other joined prose punctuation. Numeric punctuation is not expanded
or rewritten to force acceptance. The mapper checks full lexical coverage before
classifying a collapsed interval, and checks positive spans for silent PCM even
when another span has collapsed.

Bounded re-alignment still requires real positive word intervals. Only when all
three retries remain collapsed, with no other source/timing failure, can independent
unprompted ASR agreement permit explicitly labeled `verified-passage` playback.
It has no word or invented sentence timestamps, carries exact source/WAV hashes,
and does not display word highlights. Cached whole-passage replay requires no
inference. An interior word selection regenerates that exact source suffix and
preserves the original saved clip. Failed or unavailable verification retains the
selected source position and returns an error. Install/Load readiness separately
reports its warmup timing mode; cancellation and successful terminal publication
are atomic. The [companion documentation](../apps/companion/README.md#bounded-alignment-recovery)
records verification limits and asset/resource costs.

Focused lifecycle, mapper, transport, storage, controlled audio-clock and ReaderApp
DOM tests cover these contracts. They are not speech or actual Mac input evidence.
Public retained-PCM and fresh model runs are exported as review evidence with
source hashes, original WAVs, raw alignment, verification, progress and failures.
A passing fallback case does not satisfy the word-by-word synchronization
requirement; it is a clearly disclosed degraded mode. The original private EPUB
continues to be checked locally without publishing its contents.

The fixed-source `31dabde` Linux replay kept Qwen 0.6B/Ryan/CPU/bfloat16 selected and all 17
companion Python/requirements hashes unchanged. Install reached Ready in 37.824 s;
after Unload, Load reached Ready in 22.594 s without a lifecycle retry. These times
include QA observation and existing asset verification, not cold download or Mac
performance. Fresh Ready and the punctuation paragraph returned 3 and 19 real word
intervals. Fresh Alice naturally exhausted all three timing retries and returned
7.04 s of verified passage audio, zero word intervals and unchanged TTS WAV bytes.
Independent no-prompt whisper.cpp recognition retained all source lexemes in all
eight complete-source WAVs; the excised-word control alone omitted `beginning`
and was rejected. Exact returned real responses also passed the web provider,
prepared storage and reload validation. That captured-response check is not
browser output or fresh inference.

The `31dabde` local gate passed **260 web, 16 voice-server, 140 companion and 8
asset/package tests (424 total, zero failures or skips)**, plus formatting,
TypeScript and both builds, with the original uploaded EPUB included. A new
isolated Chromium smoke attempt could not launch: the system launcher targeted
a missing Chromium binary, and the Playwright browser download returned HTTP 403. Its failure and replay procedure are retained. No real Chromium output,
physical Mac input or browser audio acceptance is claimed for this follow-up.

Target-Mac SGLang/MLX results remain required. Native first PCM delivery, completed
word alignment, verified-passage readiness and actual first audible speech are
different measurements. Inference-only harnesses leave audible playback metrics
unset; upstream M5/24 GB results do not establish M1 Pro/16 GB behavior. Bob
continues independent Chrome/native QA on an isolated review, with main and the
live reader unchanged.

### Verified Mac process lifecycle — `dc1a4f0`

The rollback and process-control changes canonicalize the bootstrap-owned root,
retain original child ownership until observed group cleanup and reaping, and
separate hardware identity from the measurement permissions needed for inference.
An unavailable process list remains an error; it is never treated as an empty
group or permission to signal an unknown/reused group.

Bob independently verified exact `dc1a4f0`, its bundle, source tree and all 252
artifact hashes on Yang's M1 Pro with 16 GiB. He reported:

- All **46 rollback/launcher tests passed** using the Mac's default aliased
  `TMPDIR`. The `/var` versus `/private/var` rollback regressions are closed for
  that reported environment.
- The restricted companion suite had **172 passes, 20 explicit capability skips,
  zero failures**. Actual Chrome through the isolated `/bridge` on port 5176
  displayed `PROCESS_OBSERVATION_UNAVAILABLE` and performed no model download.
- Restricted benchmark preflight recognized **M1 Pro / 16 GiB** and refused
  unavailable pressure, swap and process observation before inference.
- Under separately approved standard process observation, owner preflight and
  **4/4 real Mac cleanup checks passed**, including zombie/descendant handling and
  preservation of an unrelated process.

These are independent observations supplied in the review conversation; the raw
Mac logs were not attached here. They complement the earlier Linux source gate
(260 web, 16 voice-server, 192 companion and 8 asset/package tests), real symlink
rollback, denied-observation fixtures and owned-process cleanup tests. Capability
skips remain skips and cannot establish native cancellation in a restricted
session. The process guards are retained unchanged in the speed-comparison review.

The restricted error now directs the user to run the local companion in a normal
supported Terminal session, enter its address in Runtime settings, and check the
connection. It does not bypass permissions or automatically start a different
runner. Development builds explicitly advertise their same-origin `/bridge`
capability on any Vite port; fresh native settings use it. Saved endpoints remain
unchanged, including an older saved `8765`, and native address edits survive
switching to hosted speech and reloading. Production retains the standalone
companion default.

### M1 Pro Qwen limit and staged native investigation

Bob's offline production `dc1a4f0` run kept **Qwen 0.6B / Ryan / CPU / bfloat16**
and copied pinned assets selected. Load plus timing-validated warmup took
**141.138 seconds**. The fresh three-word request reached recovery recognition,
but the watchdog canceled the run at **180.445 seconds total**, with **no fresh
WAV**. Both workers stopped and were reaped with status `-15`; peak sampled RSS
was **3.40 GB**, and source remained unchanged. That is a blocked fresh request,
not a startup, source-fidelity or playback pass.

His exact-`31dabde` same-PCM control accepted the collapsed timing only as verified
passage audio with **zero word timings**, timed all **19 punctuation words**, and
rejected the deliberate omission. This verifies those retained-PCM semantics. It
does not establish fresh end-to-end Chrome playback or real-time inference. The
reported Kokoro Q8 median RTFs **2.040 / 2.047**, byte-identical paired WAVs, and
Q8/F16 **2.068** remain the throughput baseline above; buffering cannot turn those
measured rates into real-time production.

The next native comparison is staged and opt-in. The
[Mac runner](../apps/companion/README.md#bounded-m1-pro-comparison-runner) starts with
`Ready to read.`: one request after process load and one freshly generated warm
request. The default probe has separate 45-second load, 10-second first-PCM,
30-second request and 90-second total watchdog budgets. A public-passage sweep and
then sustained requests each require another explicit invocation and the prior
stage's matching source, runtime, environment, hardware, retained WAV/report hashes
and verified cleanup. Completing a probe unlocks more measurement, not speech
acceptance. It never changes the selected model or precision.

The MLX Audio Qwen environment uses an exact hash-locked core exported from the
pinned upstream lock, with no Torch or English Kokoro frontend in that core. Native
SGLang and MLX Audio use the same explicit converted Qwen bf16 snapshot and Ryan;
their engine/build revisions remain distinct. Snapshot reads before load mean
process-cold measurements are not cold OS-cache measurements. The native Kokoro
arm checks its preinstalled English frontend and snapshot-local Heart voice so
measurement cannot silently trigger spaCy downloads or run without its unknown-word
phonemizer fallback.

First complete PCM, first nonquiet PCM, full generation, exact-source word-timing
readiness and actual audible playback are separate fields. Completed PCM is
retained before optional external alignment so an alignment timeout preserves the
original WAV with an explicit unvalidated status. An interrupted partial stream
has an observed-PCM checkpoint but no claim of a complete WAV. Sentence-wide
coverage cannot pass the benchmark's word-timing validator. Actual audible startup
and player underflows remain unset without a real reader/output capture.

MLX Audio's public forced-aligner postprocessor repairs some timestamps by
interpolation; it is not adopted as a shortcut around the strict source/timing
contract. Existing word validation and independently verified passage behavior are
unchanged. No new M1 Pro MLX/SGLang speech measurement or engine winner is claimed;
the pinned staged replay is for Bob's independent Mac execution. Upstream M5/24 GB
results and Linux protocol fixtures do not close that gate.

The staged follow-up's full local gate passed **267 web, 16 voice-server, 217
companion and 8 asset/package tests (508 total, zero failures or skips)**, plus
formatting, TypeScript and both builds, with the original uploaded EPUB included.
Its 63 focused benchmark tests include real Linux owned-process deadline cleanup
and synthetic transport fixtures, not generated-speech evidence. Controlled `ps`
denial across the companion suite produced **195 passes, 22 explicit capability
skips, zero failures and zero retained owners**.

The actual isolated Vite/stdio HTTP smoke on port 5298 resolved `/bridge` from
the transformed development module, kept inspection free of model/runtime assets,
returned `PROCESS_OBSERVATION_UNAVAILABLE` for an explicit Install attempt, and
rejected unavailable narration without audio. Its owned server was cleaned up.
DOM tests exercise endpoint persistence and the displayed recovery guidance; they
are not Chrome input/output evidence. A fresh isolated Chromium launch again
failed with exit 127 because its underlying executable is absent, so browser
smoke and audible playback remain unverified here.

### Reproduce inference and alignment evidence

Use the same [public passages](../apps/web/tests/fixtures/speech-integrity.json) for each explicitly selected model/runtime. The [native companion benchmark](../apps/companion/README.md#apple-silicon-comparison-arms) documents pinned MLX Audio Kokoro/Qwen, compatible native Kitten 2 Pico, and SGLang-Omni's native Apple Silicon Qwen route. Those Mac comparison arms require execution on the target Mac; upstream timings are not Omni Reader acceptance results.

The Web/WASM inference harness runs the real worker under Node, without an AudioContext or browser player:

```sh
node --import tsx apps/web/scripts/benchmark-ort-wasm.mjs \
  --model kokoro-q8 --out ../omni-wasm-review-evidence
```

For the unchanged baseline, run the same harness with `--source-root` pointing to a separate `45c94dd` worktree and `--assets-root` pointing to its verified browser assets (or the review checkout's identical pinned assets). Both worktrees need the pinned dependencies available. Output directories must be new, so retries cannot overwrite previous evidence. The report records actual runtime version, source status, asset hashes, load time, per-request delivery/RTF, process memory, PCM diagnostics, and word timings. The separate frontend replay records derived model-input phonemes and their source groups; it is not a live-worker trace. Actual player underflows and speaker-start latency remain unset in this harness.

### Earlier prototype observations

These observations were carried forward from development sessions. A complete reproducible hardware/browser record and shareable raw evidence are not included here; they are not published benchmarks or release acceptance results.

| Scenario                                   | Recorded observation                                             |
| ------------------------------------------ | ---------------------------------------------------------------- |
| Saved audio playing during fresh inference | 103.86 seconds of playback; zero underflows                      |
| Fresh 202-word playback                    | 8.7738-second startup; five underflows; 75.954 seconds buffering |
| Cached replay                              | Approximately 580 ms startup; zero underflows                    |

The fresh result fails the original startup and continuity targets. The other observations do not prove an uninterrupted chapter generated in real time. Private source books and recordings are not distributed with this repository.

## Real-model and browser acceptance

Use the included full _Alice's Adventures in Wonderland_ PDF and excerpt for baseline checks, and an EPUB you can use locally for full-book structure and chapter playback. The optional sample EPUB's upstream bytes no longer match the pinned fixture; the downloader must reject them, and the sample button must explain its unavailability. Do not change the checksum for a test run. [Third-party notices](../THIRD_PARTY_NOTICES.md) identify the sources. Samples contain text, not prerecorded narration: install/load the selected runtime and generate actual passages. Use a separate browser profile for destructive storage checks.

Record the commit, device/OS, browser version, model artifact/revision/precision, voice, playback rate, document/unit, and cache state. Keep the selected model fixed throughout a performance comparison. Distinguish four starting states: absent model files; installed files with an unloaded runtime; a loaded runtime with no generated audio; and a fully prepared unit. Record installation/loading separately from Play-to-audible time, and state whether it was included in any reported startup figure.

| Scenario            | Procedure and observation                                                                                                                                                                                                                                                                |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh model         | Remove the model and saved audio in the test profile, reload, install, and play actual book text. Check lifecycle state and record download, load, and audible-start times separately.                                                                                                   |
| Fresh chapter       | With the model ready and that chapter's audio absent, play to the end. Record startup, every underflow, total buffering, end position, and audible continuity.                                                                                                                           |
| Prepared replay     | Prepare the complete unit, reload, and play it. Confirm the same model/voice, complete source coverage, and no new synthesis of the prepared passages.                                                                                                                                   |
| Concurrent work     | Play a completed unit while preparing another. Observe underflows, outline progress, cancellation, and cursor stability.                                                                                                                                                                 |
| Source navigation   | Select a middle word, double-click it, and use **Play from this word** from its context menu. Seek forward/back, browse pages, return to the spoken cursor, and jump to the previous location. Check the audible start, word highlight, and progress together.                           |
| Controls            | Pause/resume, change volume, and change speed during both fresh and prepared playback. Check independent volume/speed behavior, audible skips or repetition, cursor timing, and automatic page following.                                                                                |
| Outline preparation | Check leaf units and retained parent introductions against the source outline. Prepare/cancel a unit and queue the remaining book; a complete unit's control should play its saved audio. Display pages must not become preparation units.                                               |
| Model lifecycle     | Install, load, unload, and remove each selected runtime through its available controls. Installed files, loaded runtime, and prepared audio must remain distinct. Native removal can retain shared dependencies.                                                                         |
| Model switch        | Switch model/voice during installation, generation, and playback. Confirm old jobs cannot update the new selection or reuse incompatible audio; do not substitute models to improve results.                                                                                             |
| Failure/recovery    | Cancel installation/preparation, reload partial audio, disconnect the companion, and exercise unavailable durable storage. Check visible errors, session-versus-saved status, recoverable state, and protection of playing audio during other preparation.                               |
| Document coverage   | Import the full EPUB, PDF, article, and supported text formats. Check source order, missing-text warnings, outline boundaries, bookmarks, search, and reload position. Exercise encrypted EPUB, textless PDF, oversized files, and inaccessible article URLs as unsupported/error paths. |
| Data removal        | Clear one book's saved audio, remove a model, then remove a book. Confirm the intended stores are affected. Test clearing site data only in the isolated profile; native files have a separate lifecycle.                                                                                |

During source-navigation checks, inspect both timed and untimed ranges. Time jumps outside available timing are approximate; the book's progress percentage represents source position rather than exact duration. Distinguish **Buffering**, which waits for another passage, from generation, mapping, storage, or connection errors.

The playback-position slider and **Section audio** track are independent. Green ranges mean decoded contiguous audio from the cursor; gray ranges mean other verified saved audio. The track's widths use source-word bounds, while ready seconds are measured separately. An uncached seek names the pending word, a failed request retains that word for Retry, and an output-context suspension says **Audio suspended** instead of claiming another inference is needed.

For reader changes, test continuation headings in EPUB and PDF, select a word before changing size/font/pane dimensions, then reload. Confirm the anchor, word IDs, and independent collapsed sections survive. Use the actual Mac mouse and trackpad for edge controls, horizontal swipes and their inertial tails, selection, and right-click playback; test outside-reader scroll separately. With reduced motion enabled, no page-turn animation should run. At a narrow mobile width, panes must remain drawers/stacked lists rather than tiny split columns. DOM tests cannot establish these visual/input results.

A continuity pass requires zero generation-caused underflows through the chosen chapter, audible confirmation, and complete source coverage. Measure startup from the actual Play action to audible output. Natural pace, rhythm, and pronunciation require listening; counters alone cannot establish them. Report wall-clock buffering separately from recorded audio duration.

### Keyboard and focus checks

Exercise these [reader bindings](../apps/web/app/page.tsx) during fresh and prepared playback. Confirm that typing in inputs, textareas, selects, and editable text does not trigger reading shortcuts; modal and focused-button behavior must remain usable.

| Shortcut                | Expected behavior                       |
| ----------------------- | --------------------------------------- |
| Space or K              | Play/pause                              |
| Left / Right            | Back/forward 5 seconds                  |
| J / L                   | Back/forward 10 seconds                 |
| `[` / `]`               | Previous/next sentence                  |
| Page Up / Page Down     | Previous/next display page              |
| Alt + Left              | Return to the previous reading location |
| B                       | Toggle a bookmark                       |
| `/`                     | Search                                  |
| Enter on a focused word | Play from that word                     |

## Capture evidence

Run the development build with `?qa` in its URL. The **Playback evidence** panel exposes underflows, buffered seconds, inference request counts, storage estimates, observation export, and output recording. It is disabled in production builds. The [recorder](../apps/web/lib/reader/playback-evidence.ts) captures the audio output, not a separate synthesis request. Exported narration diagnostics distinguish raw generation PCM, canonical saved WAV, and decoded playback PCM; each contains source ranges, timings, signal measurements, and quiet intervals. The last captured passage can be exported as WAV. Diagnostics stay local until explicitly downloaded/shared and are bounded. Energy and alignment checks do not recognize spoken words; retain output recordings for independent listening.

For playback changes, attach a short screen recording showing source highlighting and controls, an audio recording where supported, and exported observations. Include a concise account of the complete listening run; a short clip cannot establish chapter-length continuity. Retain failed observations alongside successful ones.

Review evidence for private document titles, source words, filenames, and generated speech before sharing. Use public samples for public evidence. Attach recordings and raw reports to the issue or pull request instead of committing them to the repository.
