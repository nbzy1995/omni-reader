# Omni Reader

Read a book and listen to its text, with synchronized word highlighting and audio prepared by chapter or section.

Omni Reader is a web reader under active development. It opens EPUBs, text-based PDFs, articles, and text files. Speech can run in a browser worker, through the optional native companion, or through a configured hosted provider.

**Continuous fresh-generation playback is still an open requirement.** Prepared sections can play while another section is generated, but fresh playback can exhaust its buffer. See [current results and limitations](docs/testing.md).

## Run locally

Use Node.js 24 ([.nvmrc](.nvmrc)), the npm version in [package.json](package.json), and Python 3.10 or later for asset download scripts. [Contributing](CONTRIBUTING.md#development-environment) covers the native runtime's Python versions.

```sh
git clone https://github.com/nbzy1995/omni-reader.git
cd omni-reader
npm ci
npm run setup
npm run dev
```

Open the local address printed by the development server. `setup` downloads pinned browser model assets. Use the bundled public _Alice's Adventures in Wonderland_ PDF/excerpt or import a document to exercise fresh speech generation; samples have no prerecorded narration. Initialize the selected browser model with Install/Load in the reader.

The full sample EPUB is optional (`npm run setup:samples`). Its upstream download has changed since the pinned fixture was recorded, so the downloader currently rejects those bytes. The reader disables that sample when the verified fixture is absent; importing your own EPUB still works. The checksum is retained.

For smaller downloads, native Qwen/Kokoro, hosted speech, checks, and production builds, see [Contributing](CONTRIBUTING.md).

## Project layout

| Path                                   | Responsibility                                                      |
| -------------------------------------- | ------------------------------------------------------------------- |
| [apps/web](apps/web)                   | Vinext/React reader, browser speech worker, storage, and web routes |
| [apps/voice-server](apps/voice-server) | Optional Node Kokoro inference service                              |
| [apps/companion](apps/companion)       | Optional Python model manager and native inference processes        |

## Developer documentation

| Document                             | Purpose                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------- |
| [Requirements](REQUIREMENTS.md)      | Original product requirements, preserved verbatim                         |
| [Contributing](CONTRIBUTING.md)      | Environment, commands, optional services, and change workflow             |
| [Architecture](docs/architecture.md) | Components, source coordinates, inference, playback, and storage          |
| [Testing](docs/testing.md)           | Automated checks, real-use scenarios, evidence, and implementation limits |

## Data and licensing

Imported books and prepared audio are stored in the browser. Browser-model inference runs on the device; native and hosted modes send the current passage to the selected service. Article URLs are fetched by the web server. [Architecture](docs/architecture.md) describes the data boundaries.

Omni Reader's original code is [MIT licensed](LICENSE). Vendored code, runtime packages, model assets, and sample books retain their own terms; see [third-party notices](THIRD_PARTY_NOTICES.md). Report sensitive issues through the process in [Security](SECURITY.md).
