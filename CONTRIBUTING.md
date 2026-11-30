# Contributing to Cadence

Cadence is developing toward reliable, continuous narration of the reader's source text. Keep changes focused enough that another contributor can reproduce the problem and assess the result.

## Get started

Follow [development setup](docs/operations/development.md), then read the relevant [architecture decisions](docs/internals/architecture.md). Product requirements live in [REQUIREMENTS.md](REQUIREMENTS.md); implementation limits and acceptance checks live in [verification](docs/operations/verification.md).

Keep the existing npm workspace and runtime boundaries unless a change requires otherwise. Shared packages should have an actual second consumer before they are extracted.

## Make a change

1. Describe the behavior being changed and a reproducible case.
2. Change the smallest set of components that owns that behavior. Include related types, tests, and documentation in the same change when necessary.
3. Run focused checks during development and `npm run check` before submitting. Its prerequisites are in the development guide.
4. Explain what you observed, what you tested, and any remaining limits in the pull request.

Regression tests should catch the underlying failure. Extend an existing case when it covers the behavior. Use browser checks for actual browser concerns such as focus, audio clocks, workers, storage, and layout; avoid duplicating pure logic tests in the UI.

For visible changes, attach a screenshot. For playback or timing changes, attach a short recording and observations from real generated audio. A mocked provider or a passing unit suite does not establish model throughput, pronunciation, or uninterrupted listening. Keep the selected model, precision, voice, and playback rate fixed when comparing performance.

## Repository content

Commit maintained source, small redistributable fixtures, configuration, and useful documentation. Keep downloaded weights, generated speech, local books, build output, raw test reports, and scratch plans out of Git. Upload shareable review evidence to the pull request; inspect it for private book text, document names, local paths, and credentials first.

When adding a vendored file or downloadable asset, record its source and revision, preserve its license and notices, and update [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Model and sample downloads must be explicit and reproducible.

## Documentation

- `docs/user/` explains how to accomplish a task in the app.
- `docs/internals/` records decisions and constraints that are difficult to recover from code alone.
- `docs/operations/` contains setup, verification, and maintenance instructions.

Update an existing explanation when behavior changes. Avoid accumulating historical reports or duplicating source-level details. Preserve the wording in `REQUIREMENTS.md`; do not silently rewrite requirements as implementation claims.

## Organizational reference

The separation of applications and documentation audiences, focused root commands, and evidence-oriented PR template draw on [T3 Code](https://github.com/nbzy1995/t3code/tree/58a4e599629d8cb5eaf8e61145ce8c790e4b1236), particularly its [development runbook](https://github.com/nbzy1995/t3code/blob/58a4e599629d8cb5eaf8e61145ce8c790e4b1236/docs/operations/00_development.md) and [documentation guidance](https://github.com/nbzy1995/t3code/blob/58a4e599629d8cb5eaf8e61145ce8c790e4b1236/AGENTS.md). Cadence retains its own implementation, tools, and contribution policy.
