# Contributing to Omni Reader

Omni Reader is developing toward reliable, continuous narration of the reader's source text. Keep changes focused enough that another contributor can reproduce the problem and assess the result.

Product requirements live in [REQUIREMENTS.md](REQUIREMENTS.md), implemented behavior in [Architecture](docs/architecture.md), and acceptance procedures and current results in [Testing](docs/testing.md).

## Development environment

Use Node.js 24 (`.nvmrc`) and the npm version declared in [package.json](package.json). Python 3.10 or later is needed for the standard-library asset scripts. The native companion supports Python 3.10–3.12; use Python 3.12 when developing or testing it.

Run JavaScript commands from the repository root. The npm workspaces are `apps/web` and `apps/voice-server`, with one root lockfile. Existing `CADENCE_*` environment variables and persisted storage identifiers are retained for compatibility with the prototype. The npm configuration skips ONNX Runtime's optional CUDA download; the Node voice service uses the CPU runtime supplied by its package.

### First checkout

```sh
npm ci
npm run setup
npm run dev
```

Open the URL printed by the development server, normally `http://127.0.0.1:5173`. `setup` explicitly downloads the browser speech assets. Downloaders verify pinned sizes and hashes and reject mismatches. The included PDF and excerpt require no additional book download.

| Command                  | Downloads                                                 |
| ------------------------ | --------------------------------------------------------- |
| `npm run setup:frontend` | Pronunciation frontend data used by tests; no TTS weights |
| `npm run setup:models`   | Browser models, voices, and frontend assets               |
| `npm run setup:samples`  | Full public _Alice's Adventures in Wonderland_ EPUB       |
| `npm run setup`          | Browser model assets; alias of `setup:models`             |

The optional EPUB's upstream bytes no longer match its pinned size/hash. Until a reviewed replacement is pinned, `setup:samples` fails with the exact integrity error and preserves an existing file. Build/dev commands generate `/samples/availability.json` by verifying local files, so Sample EPUB is disabled when the exact fixture is absent. EPUB import remains available. Do not replace the checksum merely to make onboarding succeed.

The web workspace's asset/build commands generate runtime bundles and other build assets. Browser weights served by the development site still need to be installed/loaded in the reader tab. These commands do not install native Qwen or start the Python companion.

### Checks

Prepare the small frontend assets before running the JavaScript suite:

```sh
npm run setup:frontend
npm run typecheck
npm test
```

For Python companion tests, activate an isolated environment with its service dependencies:

```sh
python3.12 -m venv .venv
. .venv/bin/activate
python -m pip install -r apps/companion/requirements.txt
npm run test:companion
```

This installs no speech weights. Companion tests exercise lifecycle and protocol behavior with fixtures; real-model acceptance procedures are in [Testing](docs/testing.md).

Optional book integration tests read `CADENCE_EPUB_PATH`. Set it to an EPUB you can use locally; keep the book outside the repository and its private text out of public evidence.

With these prerequisites available, `npm run check` runs formatting, TypeScript, JavaScript tests, companion and asset integrity tests, and builds.

| Command                  | Purpose                                                      |
| ------------------------ | ------------------------------------------------------------ |
| `npm run dev`            | Start the web development server                             |
| `npm run build`          | Build the web app and check/build the optional voice service |
| `npm run start`          | Start the built web app                                      |
| `npm run typecheck`      | Check web TypeScript                                         |
| `npm test`               | Run JavaScript workspace tests                               |
| `npm run test:companion` | Run Python companion tests                                   |
| `npm run test:assets`    | Check optional fixture integrity and availability            |
| `npm run format`         | Format maintained source and docs                            |
| `npm run format:check`   | Check formatting without changing files                      |
| `npm run check`          | Run the complete local gate                                  |

### Optional speech services

The [Python companion README](apps/companion/README.md) covers bootstrap, platform constraints, model management, and local origins. Keep the service running while using native voices. Installation, loading, and narration are separate operations.

The [Node voice service README](apps/voice-server/README.md) covers hosted Kokoro, asset preparation, environment variables, and the web proxy. A web build does not provision or start that service. The web proxy requires an HTTPS backend URL and a server-only token of at least 32 characters; HTTP loopback URLs are not accepted. Verify any hosted configuration with a real request.

Use localhost for companion development. Browser restrictions may affect HTTPS-to-loopback requests; configure exact allowed origins.

### Production build

```sh
npm run build
npm run start
```

The built Node web server normally listens on `http://127.0.0.1:3000`; use the printed address if configuration differs. Fetch browser models with the setup command before testing them. A build does not download missing large assets. The sample EPUB remains optional and requires the exact verified fixture.

Keep deployment credentials in the deployment environment or ignored local environment files. Publishing source does not configure a production deployment, private vulnerability reporting, or repository branch protection.

## Make a change

1. Describe the behavior being changed and a reproducible case.
2. Change the components that own that behavior. Include related types, tests, and documentation when necessary; preserve the existing workspace and runtime boundaries unless the change requires otherwise.
3. Run focused checks during development and `npm run check` before submitting source changes. For documentation-only changes, check formatting, links, and preservation of the requirements.
4. Explain what you observed, what you tested, and any remaining limits in the pull request.

Regression tests should catch the underlying failure. Extend an existing case when it covers the behavior. Use browser checks for actual browser concerns such as focus, audio clocks, workers, storage, and layout; avoid duplicating pure logic tests in the UI.

For visible changes, attach a screenshot. For playback or timing changes, attach a short recording and observations from real generated audio. A mocked provider or a passing unit suite does not establish model throughput, pronunciation, or uninterrupted listening. Keep the selected model, precision, voice, and playback rate fixed when comparing performance.

## Repository content

Commit maintained source, small redistributable fixtures, configuration, and useful documentation. Keep downloaded weights, generated speech, local books, build output, raw test reports, and scratch plans out of Git. Upload shareable review evidence to the pull request; inspect it for private book text, document names, local paths, and credentials first.

When adding a vendored file or downloadable asset, record its source and revision, preserve its license and notices, and update [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Model and sample downloads must be explicit and reproducible.

## Documentation

Keep documentation directed at developers. The root README introduces the project and links to requirements, this setup/contribution reference, architecture, and testing. Service-specific setup stays beside its implementation in the app READMEs.

Update the existing explanation when behavior changes. Keep architecture focused on component responsibilities, data flow, and constraints; keep test procedures and measured results in `docs/testing.md`. Preserve the wording in `REQUIREMENTS.md`; implementation status belongs in testing. Avoid duplicate manuals, redundant indexes, and historical reports in the source tree.

## Organizational reference

The compact documentation layout takes [Microsoft Calculator's architecture](https://github.com/microsoft/calculator/blob/79e1ac53bba690cdf930e5dcd6ed9dbc4cbfb128/docs/ApplicationArchitecture.md) and [manual tests](https://github.com/microsoft/calculator/blob/79e1ac53bba690cdf930e5dcd6ed9dbc4cbfb128/docs/ManualTests.md) as references. Its official companion repository provides a [feature-specification template](https://github.com/microsoft/calculator-specs/blob/143959969ed54ea27a67f4860fc8ee148362c473/spec_template.md). That repository's [README](https://github.com/microsoft/calculator-specs/blob/143959969ed54ea27a67f4860fc8ee148362c473/README.md) describes in-progress and archived feature specs and says they are not intended as up-to-date developer or user documentation. This project's requirements remain in the verbatim root record.

[Squoosh's feature documentation](https://github.com/GoogleChromeLabs/squoosh/blob/e8d35e0fb66eb16eff6fe8fc773eabcbb7128de3/src/features/README.md) is a reference for documenting client/worker contracts near their code. Workspace organization and focused root commands were informed by [T3 Code](https://github.com/nbzy1995/t3code/tree/58a4e599629d8cb5eaf8e61145ce8c790e4b1236).
