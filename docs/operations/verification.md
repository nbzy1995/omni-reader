# Verification

## Current acceptance status

**Continuous fresh-generation playback remains unmet.** The prototype can prepare an outline unit, reuse its audio, and play saved audio while another unit is being generated. Fresh generation can still fall behind playback. Neither five-second startup nor uninterrupted listening through a representative full chapter is established for every supported model/device.

The requirements are preserved in [REQUIREMENTS.md](../../REQUIREMENTS.md). A documented feature or a passing unit test is not an acceptance result.

| Area                        | Current limit                                                                                                  |
| --------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Full-chapter fresh playback | Generation-caused underflows are still possible                                                                |
| Startup                     | Cold download/load, fresh inference, and prepared replay have different costs; no universal five-second result |
| Native installation         | Companion bootstrap is external; a fresh physical-Mac/Qwen install has not been established by fixture tests   |
| Apple Books/Preview         | No native reader integration                                                                                   |
| Browser Qwen                | Not implemented                                                                                                |
| PDF                         | Extractable text only; no OCR or faithful page rendering                                                       |
| Word alignment              | Depends on the selected runtime's timing path; arbitrary-text pronunciation parity is not claimed              |

## Repository checks — 2026-11-29

The publication candidate was checked on Linux with Node.js 24.22.3, npm 11.19.1, and Python 3.12.14.

| Check                                  | Result                                                                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Lockfile installation                  | `npm ci` completed                                                                                                                                           |
| Formatting and TypeScript              | Passed; route types are generated before typechecking                                                                                                        |
| Web tests                              | 202 passed; one optional external-EPUB test skipped                                                                                                          |
| Voice-server handler tests             | 16 passed                                                                                                                                                    |
| Companion lifecycle and protocol tests | 21 passed                                                                                                                                                    |
| Production builds                      | Web app and voice frontend built successfully                                                                                                                |
| Production HTTP smoke check            | Reader page, client scripts, voice catalog, model manifest, browser worker, runtime module, PDF worker, sample PDF, and companion download returned HTTP 200 |
| Dependency audit                       | `npm audit` reported zero vulnerabilities, including development dependencies                                                                                |
| Source hygiene                         | Generated assets leave tracked source unchanged; original requirements are byte-identical                                                                    |

The pronunciation fixtures were checked against their pinned hashes. Cold model downloads and fresh live speech were not part of this repository packaging check. These results do not change the playback acceptance status above. GitHub Actions runs the documented contribution gate on pushes and pull requests once this source is published.

### Earlier prototype observations

These measurements were carried forward from development sessions. A complete reproducible hardware/browser record and shareable raw evidence are not included here, so treat them as limited observations rather than published benchmarks or release acceptance results.

| Scenario                                      | Recorded observation                                             |
| --------------------------------------------- | ---------------------------------------------------------------- |
| Saved audio playing while fresh inference ran | 103.86 seconds of playback; zero underflows                      |
| Fresh 202-word playback                       | 8.7738-second startup; five underflows; 75.954 seconds buffering |
| Cached replay                                 | Approximately 580 ms startup; zero underflows                    |

The fresh result fails the original startup and continuity targets. The other observations do not prove a full uninterrupted chapter generated in real time. Private source books and their recordings are not distributed with this repository.

## Repeatable real-use checks

Use the complete public sample EPUB for a full-book structure check and choose a representative chapter for playback. Also use the included full PDF and a public article or text fixture. Use a separate browser profile when clearing site data so unrelated reading data is preserved.

Record the commit, device/OS, browser version, model artifact/revision/precision, voice, rate, document/unit, and cache state. Keep the selected model fixed through a performance comparison. Distinguish model files absent, files installed but runtime unloaded, runtime loaded with no generated audio, and a fully prepared unit.

| Scenario          | Procedure and observation                                                                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh model       | Remove the model and saved audio in the test profile, reload, install, and play actual book text. Record download/load time separately from Play-to-audible time.       |
| Fresh chapter     | With the model ready and that chapter's audio absent, play to its end. Record startup, every underflow, total buffering, end position, and audible continuity.          |
| Prepared replay   | Prepare the complete unit, reload the reader, and play it. Confirm the same model/voice and complete source coverage; observe whether new synthesis requests occur.     |
| Concurrent work   | Play a completed unit while preparing another. Observe underflows, outline progress, cancellation, and cursor stability.                                                |
| Source navigation | Double-click and context-play a middle word; seek forward/back; change pages; jump to the previous location. Check the audible start, highlight, and progress together. |
| Controls          | Pause/resume, volume, and speed changes during both fresh and prepared playback. Listen for skipped or repeated text and inspect cursor timing.                         |
| Model switch      | Switch model/voice during installation, generation, and playback. Confirm the old job cannot update the new selection or reuse incompatible audio.                      |
| Failure/recovery  | Cancel installation/preparation, reload with partial audio, disconnect the companion, and exercise unavailable storage. Confirm visible errors and recoverable state.   |
| Document coverage | Import the full EPUB, the full PDF, and an article. Check text order, outline boundaries, bookmarks, reload position, and removal.                                      |

A continuity pass requires zero generation-caused underflows through the chosen chapter, with audible confirmation and source coverage. Measure startup from the actual Play action to audible output, and report whether installation/loading was included. Natural pace and pronunciation also require listening; counters alone cannot establish them.

## Capture evidence

Run the development build and add `?qa` to its URL. The **Playback evidence** panel exposes underflows, current buffered seconds, inference request counts, storage estimates, observation export, and output recording. It is disabled in production builds.

For a playback change, attach a short screen recording showing the source highlight and controls, an audio recording where supported, and the exported observations. Include a concise written account of the complete listening run; a short clip alone cannot show chapter-length continuity.

Review exports before sharing: document titles, source words, filenames, and generated audio may be private. Use the public sample for public evidence. Upload recordings and raw reports to the issue or PR instead of committing them. Preserve failed observations alongside successful ones.

## Automated checks

`npm run check` covers maintained formatting, types, deterministic tests, and builds. Tests using fixture providers establish scheduler, storage, protocol, and cancellation behavior. They do not establish live inference speed or a physical device's installation compatibility. Browser playback and real-model acceptance remain separate checks.
