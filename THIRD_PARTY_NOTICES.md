# Third-party notices

The root [MIT license](LICENSE) covers Omni Reader's original code. It does not replace the licenses, notices, or distribution terms of the components and sample books below. Model weights are downloaded explicitly and are not stored in Git.

## Vendored source and frontend data

| Component                                    | Source and revision                                                                                                                                                             | Retained terms and changes                                                                                                                                                                                                                                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kokoro phonemization helper                  | [hexgrad/kokoro](https://github.com/hexgrad/kokoro/blob/dfb907a02bba8152ca444717ca5d78747ccb4bec/kokoro.js/src/phonemize.js), commit `dfb907a02bba8152ca444717ca5d78747ccb4bec` | Apache-2.0; [license](apps/web/lib/reader/vendor/KOKORO-LICENSE), [notice and hash](apps/web/lib/reader/vendor/KOKORO-NOTICE.md). The vendored helper is unchanged; Omni Reader adds source mapping outside it.                                                                                     |
| Kitten English frontend adaptation           | [KittenML/KittenTTS](https://github.com/KittenML/KittenTTS/tree/5802f6b956844919ecf210f4e55f4750a6ad7c6f), commit `5802f6b956844919ecf210f4e55f4750a6ad7c6f`                    | Apache-2.0; [license](apps/web/lib/reader/vendor/KITTEN-LICENSE), [notice](apps/web/lib/reader/vendor/KITTEN-NOTICE.md). Omni Reader adds source interval propagation and validation.                                                                                                               |
| Misaki JavaScript frontend                   | [CrealikaCom/misaki-js](https://github.com/CrealikaCom/misaki-js), npm `0.1.0`                                                                                                  | Apache-2.0; [license](apps/web/lib/reader/vendor/misaki-js/LICENSE), [upstream notice](apps/web/lib/reader/vendor/misaki-js/NOTICE), [data notices](apps/web/lib/reader/vendor/misaki-js/THIRD_PARTY_NOTICES.md), and [Omni Reader changes](apps/web/lib/reader/vendor/misaki-js/CADENCE_NOTES.md). |
| CMUdict-derived pronunciation data           | [CMUdict](https://github.com/cmusphinx/cmudict/blob/master/LICENSE), converted to Misaki phonemes by Kitten's model assets                                                      | Carnegie Mellon redistribution terms are retained in [CMUDICT-LICENSE](apps/web/lib/reader/vendor/CMUDICT-LICENSE).                                                                                                                                                                                 |
| spaCy-derived tokenizer rules/algorithm      | [Explosion spaCy](https://github.com/explosion/spaCy), as attributed by the Misaki package                                                                                      | MIT; [retained spaCy notice](apps/web/lib/reader/vendor/misaki-js/spacy.txt).                                                                                                                                                                                                                       |
| BART fallback and Misaki lexicon/tagger data | Sources and conversions are recorded by [Misaki's data notices](apps/web/lib/reader/vendor/misaki-js/THIRD_PARTY_NOTICES.md)                                                    | The data are separate installer assets. Keep their supplied Apache-2.0 and spaCy/CMUdict notices with redistributed assets.                                                                                                                                                                         |

The vendored frontend does not establish arbitrary-text pronunciation parity with the upstream Python pipeline. Modification details and package integrity are recorded beside the source.

## Distributed runtime components

| Component                                           | License                                                     | Source and retained notice                                                                                                                                                                                                                      |
| --------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ONNX Runtime Web/Node                               | MIT                                                         | [Microsoft ONNX Runtime](https://github.com/microsoft/onnxruntime); [browser notice](apps/web/public/notices/onnxruntime-MIT.txt), [Node service license](apps/voice-server/licenses/ONNXRUNTIME-LICENSE)                                       |
| `phonemizer` 1.2.1 JavaScript wrapper               | Apache-2.0, as declared by the installed package            | [xenova/phonemizer.js](https://github.com/xenova/phonemizer.js/tree/6835144b7ee9043129222549c1ed2f6a27216278); [wrapper notice](apps/web/public/notices/phonemizer-Apache-2.0.txt)                                                              |
| Embedded eSpeak NG engine/data used by `phonemizer` | GPL version 3 or later, per eSpeak NG's license information | [eSpeak NG source and license information](https://github.com/espeak-ng/espeak-ng#license-information); [full GPL text](apps/web/public/notices/eSpeak-NG-GPL-3.0.txt), [source/provenance notice](apps/web/public/notices/eSpeak-NG-NOTICE.md) |
| `@soundtouchjs/audio-worklet` 2.1.1                 | MPL-2.0                                                     | [SoundTouchJS](https://github.com/cutterbl/SoundTouchJS); [retained notice](apps/web/public/notices/SoundTouch-MPL-2.0.txt), [license text](https://www.mozilla.org/en-US/MPL/2.0/)                                                             |

Omni Reader subclasses the SoundTouch processor to observe padding and account for its delay in the source clock. That modification is distributed in readable form in [buffered-audio.ts](apps/web/lib/reader/buffered-audio.ts); the upstream processor retains its MPL-2.0 terms.

The `phonemizer` package embeds a precompiled eSpeak worker and language data. Its wrapper's Apache declaration does not replace eSpeak NG's GPL terms. The exact corresponding eSpeak source revision and build toolchain for the published worker remain unverified; [the upstream issue](https://github.com/xenova/phonemizer.js/issues/6) tracks the discrepancy. Generated browser bundles are excluded from this source repository. A deployment that includes them must retain the engine notices and address the applicable source-distribution requirements; this repository does not claim that the unresolved provenance has been cleared.

Other npm and Python dependencies retain their own package licenses. The root lockfile and the companion's requirements files identify the installed packages; this document is an attribution map for vendored code and distributed assets, not a complete software bill of materials.

## Optional native benchmark dependencies

The [MLX core dependency lock](apps/companion/benchmarks/mlx-core-requirements.lock)
contains package/version/hash metadata exported from
[MLX Audio's upstream lock](https://github.com/Neywa-Labs/mlx-audio/blob/03b461e13f5569d18df085974dd1ac067b2897ff/uv.lock)
at commit `03b461e13f5569d18df085974dd1ac067b2897ff`. MLX Audio identifies its project
license as MIT in its pinned
[package metadata](https://github.com/Neywa-Labs/mlx-audio/blob/03b461e13f5569d18df085974dd1ac067b2897ff/pyproject.toml).
The [build dependency lock](apps/companion/benchmarks/mlx-build-requirements.lock)
records setuptools 84.2.1 and wheel 0.48.0 with their published PyPI wheel hashes.
Export provenance, exact lock hashes and the isolated installation recipe are in
the [companion README](apps/companion/README.md#prepare-the-qwen-mlx-environment-once).

These metadata files do not bundle the upstream runtimes or their model weights.
Each installed dependency retains its own license; MLX Audio's MIT declaration
does not relicense its dependencies. The opt-in SGLang source build likewise
retains its upstream source, dependency and model terms. Benchmark preparation
does not change the app's production runtime or browser model assets.

## Model assets

The upstream model cards below declare Apache-2.0. Pinned revisions, file identities, and download verification are recorded in the [browser manifest](apps/web/assets/models/kokoro/manifest.json), [browser provenance](apps/web/assets/models/kokoro/PROVENANCE.md), [Kitten notice](apps/web/lib/reader/vendor/KITTEN-NOTICE.md), and [native model provenance](apps/companion/model-provenance.json).

| Model                            | Primary source                                                                                                            |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Timestamped Kokoro ONNX variants | [onnx-community/Kokoro-82M-v1.0-ONNX-timestamped](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX-timestamped) |
| Native Kokoro                    | [hexgrad/Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M)                                                           |
| Kitten Pico                      | [KittenML/kitten-tts-2-pico](https://huggingface.co/KittenML/kitten-tts-2-pico)                                           |
| Qwen3-TTS CustomVoice 0.6B       | [Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice)                       |
| Qwen3-TTS CustomVoice 1.7B       | [Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice)                       |
| Qwen forced aligner              | [Qwen/Qwen3-ForcedAligner-0.6B](https://huggingface.co/Qwen/Qwen3-ForcedAligner-0.6B)                                     |

Keep the model licenses and accompanying frontend/data notices when distributing a deployment with downloaded weights. These are model and voice-style assets, not recordings of sample books or user documents.

## Sample books

The samples are Lewis Carroll's _Alice's Adventures in Wonderland_, with John Tenniel's illustrations in the Standard Ebooks edition. They are outside Omni Reader's MIT code license.

| Asset                       | Provenance and terms                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Optional full EPUB          | [Standard Ebooks edition](https://standardebooks.org/ebooks/lewis-carroll/alices-adventures-in-wonderland/john-tenniel). Standard Ebooks describes the underlying text/art as believed to be in the U.S. public domain and dedicates its own work through CC0; see its [public-domain policy](https://standardebooks.org/about/standard-ebooks-and-the-public-domain). The unchanged pinned file size and SHA-256 are in the [sample manifest](apps/web/assets/samples/manifest.json), checked by [fetch-sample-epub.py](apps/web/scripts/fetch-sample-epub.py). |
| Included full PDF           | Project Gutenberg [ebook 11](https://www.gutenberg.org/ebooks/11), converted to TeX/PDF by Carlos Campani. Historical file: [alice30.pdf](https://www.gutenberg.org/files/11/old/old/alice30.pdf), recovered through a [Gutenberg collection mirror](https://www.mirrorservice.org/sites/ftp.ibiblio.org/pub/docs/books/gutenberg/1/11/old/old/alice30.pdf). The PDF retains its original attribution and Project Gutenberg distribution terms. SHA-256: `49c843b5e09a9f759781514b49b802e6981baec57bf8873c6404d1111448878e`.                                     |
| Included plain-text excerpt | An opening excerpt of Lewis Carroll's work, used for small import and narration checks. It is book text, not an audio recording.                                                                                                                                                                                                                                                                                                                                                                                                                                 |

The sample EPUB source specifically cautions that public-domain status can differ outside the United States. Preserve the original PDF's embedded terms and the edition's attribution when redistributing sample files. User-imported books and generated private narration are not part of the repository's sample collection.
