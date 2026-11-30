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

[Contributing](../CONTRIBUTING.md#checks) documents prerequisites and commands. `npm run check` covers formatting, types, JavaScript tests, companion tests, and builds. Fixture providers establish scheduler, storage, protocol, and cancellation behavior; they do not establish real inference speed, browser playback, or physical-device installation compatibility. The optional external-book tests use `CADENCE_EPUB_PATH`; a skip means that document was not exercised.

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

### Earlier prototype observations

These observations were carried forward from development sessions. A complete reproducible hardware/browser record and shareable raw evidence are not included here; they are not published benchmarks or release acceptance results.

| Scenario                                   | Recorded observation                                             |
| ------------------------------------------ | ---------------------------------------------------------------- |
| Saved audio playing during fresh inference | 103.86 seconds of playback; zero underflows                      |
| Fresh 202-word playback                    | 8.7738-second startup; five underflows; 75.954 seconds buffering |
| Cached replay                              | Approximately 580 ms startup; zero underflows                    |

The fresh result fails the original startup and continuity targets. The other observations do not prove an uninterrupted chapter generated in real time. Private source books and recordings are not distributed with this repository.

## Real-model and browser acceptance

Use the complete public _Alice's Adventures in Wonderland_ EPUB for full-book structure checks and a representative chapter for playback, the included full PDF, and a public article or text fixture. The EPUB is an explicit optional download; a short text excerpt is also included. [Third-party notices](../THIRD_PARTY_NOTICES.md) identify the sources. Samples contain text, not prerecorded narration: install/load the selected runtime and generate actual passages. Use a separate browser profile for destructive storage checks.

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

Run the development build with `?qa` in its URL. The **Playback evidence** panel exposes underflows, buffered seconds, inference request counts, storage estimates, observation export, and output recording. It is disabled in production builds. The [recorder](../apps/web/lib/reader/playback-evidence.ts) captures the audio output, not a separate synthesis request.

For playback changes, attach a short screen recording showing source highlighting and controls, an audio recording where supported, and exported observations. Include a concise account of the complete listening run; a short clip cannot establish chapter-length continuity. Retain failed observations alongside successful ones.

Review evidence for private document titles, source words, filenames, and generated speech before sharing. Use public samples for public evidence. Attach recordings and raw reports to the issue or pull request instead of committing them to the repository.
