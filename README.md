# Cadence

Read a book and listen to its text, with synchronized word highlighting and audio prepared by chapter or section.

Cadence is a web reader under active development. It opens EPUBs, text-based PDFs, articles, and text files. Speech can run in a browser worker, through the optional native companion, or through a configured hosted provider.

**Continuous fresh-generation playback is still an open requirement.** Prepared audio can play while another section is generated, but fresh playback can exhaust its buffer. The five-second startup target and uninterrupted full-chapter playback have not been established across supported models and devices. See [verification and limitations](docs/operations/verification.md).

## Run locally

Use Node.js 24, npm, and Python 3.10 or later for asset download scripts. The supported versions and package manager are declared in [package.json](package.json).

```sh
npm ci
npm run setup
npm run dev
```

Open the local address printed by the development server. `setup` explicitly downloads the pinned browser model assets and the full public sample EPUB. It does not install a native Python speech runtime or Qwen weights. To choose downloads individually, see [development setup](docs/operations/development.md).

In the reader:

1. Open your EPUB or PDF, paste an article URL, or choose the sample book.
2. Choose a model and voice. For a browser model, select **Install** and wait for **Ready**.
3. Press Play, or double-click a word to begin there.
4. Use the preparation button beside a section in Contents to generate its audio in advance. A completed section can play while another section prepares.

The sample is a book, not a prerecorded narration. Speech is generated from the selected text.

## What is available

| Area              | Current implementation                                                                                                             |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Reading           | Reflowed EPUB, extractable PDF text, public HTML articles, plain text, Markdown, and HTML files                                    |
| Playback          | Play/pause, volume, speed, source-word highlighting, page following, sentence/time navigation, and return to the previous location |
| Outline           | Listening units derived from book navigation, PDF bookmarks, or headings; per-unit preparation and saved replay                    |
| Browser inference | Kokoro Q8, Kokoro Q8/F16, and Kitten Pico English through ONNX Runtime Web                                                         |
| Native inference  | Optional Python companion with a shared model lifecycle for native Kokoro and Qwen3-TTS                                            |
| Hosted inference  | Optional Node Kokoro service; server-configured provider routes                                                                    |

The reader is its own web interface. Apple Books/Preview integration, a browser extension, browser Qwen inference, and OCR are not implemented. The native companion requires a separate initial bootstrap; a fully in-app native installation experience remains a goal.

## Project layout

| Path                                   | Responsibility                                                      |
| -------------------------------------- | ------------------------------------------------------------------- |
| [apps/web](apps/web)                   | Vinext/React reader, browser speech worker, storage, and web routes |
| [apps/voice-server](apps/voice-server) | Optional Node Kokoro inference service                              |
| [apps/companion](apps/companion)       | Optional Python model manager and native inference processes        |
| [docs](docs/README.md)                 | User guides, design decisions, development, and verification        |
| [REQUIREMENTS.md](REQUIREMENTS.md)     | The original requirements, preserved verbatim                       |

## Development

```sh
npm run setup:frontend
npm run typecheck
npm test
```

`setup:frontend` fetches the small pronunciation assets used by frontend tests, without downloading the speech models. [Development setup](docs/operations/development.md) covers Python test dependencies, the full `npm run check` gate, production builds, and optional services.

Start with [Contributing](CONTRIBUTING.md) and [Architecture](docs/internals/architecture.md). For playback changes, include observed results from the [real-model verification scenarios](docs/operations/verification.md).

## Data and licensing

Imported books and prepared audio are stored in the browser. Browser-model inference runs on the device; native and hosted modes send the current passage to the selected service. Article URLs are fetched by the web server. See [models and storage](docs/user/models.md).

Cadence's original code is [MIT licensed](LICENSE). Vendored code, runtime packages, model assets, and sample books retain their own terms; see [third-party notices](THIRD_PARTY_NOTICES.md). Report sensitive issues through the process in [Security](SECURITY.md).
