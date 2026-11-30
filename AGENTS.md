# Working on Cadence

Read [CONTRIBUTING.md](CONTRIBUTING.md) and the relevant guide in [docs](docs/README.md) before changing behavior.

## Boundaries

- `apps/web` owns reading, source locations, browser inference, playback, and browser storage.
- `apps/voice-server` owns the optional Node Kokoro service.
- `apps/companion` owns native model installation, process lifecycle, and Python inference.
- `REQUIREMENTS.md` contains verbatim user requirements. Keep its wording unchanged unless explicitly asked to edit it. Record implementation status elsewhere.

## Preserve these properties

- Narrate the selected source passage. Keep normalization inside the pronunciation pipeline and preserve source-offset mappings for timing and navigation.
- Do not silently change model, precision, voice, or runtime to improve a measurement or recover from failure.
- Distinguish model installed, model loaded, audio partially buffered, and an entire listening unit prepared.
- Never substitute prerecorded samples or system speech when a real model was selected.
- Keep playback independent of background preparation. Generation and playback must have explicit cancellation and stale-result handling.
- Keep model assets, generated audio, and user documents out of source control. Preserve license and provenance records for dependencies and public fixtures.

## Verification

Use focused tests that would expose the changed behavior. Run the documented root checks before handing off; report failed or unavailable checks explicitly. Do not add tests that merely reproduce implementation details or static copy.

For model or playback performance, follow [the verification guide](docs/operations/verification.md). Record fresh inference separately from prepared replay, and keep the model selection fixed. Zero underflows over a short clip does not establish uninterrupted chapter playback. Never describe an acceptance requirement as met without the corresponding observation.

## Documentation and handoff

Keep the README brief. User guides explain tasks, internal docs explain durable decisions, and operations docs explain reproducible procedures. Rewrite outdated text instead of appending a retrospective. Put implementation plans and temporary research outside the repository.

In a handoff, state what changed, why, what was checked, and what remains unverified. Link to files or review evidence. Do not expose private books, generated private speech, personal deployment identifiers, credentials, or machine-specific paths.
