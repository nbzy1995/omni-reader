# eSpeak NG in the Kokoro pronunciation frontend

Cadence's Kokoro frontend uses `phonemizer` 1.2.1. That package describes itself as an eSpeak NG converter and includes a precompiled eSpeak worker and language data. Its JavaScript wrapper declares Apache-2.0; this does not replace the embedded engine's terms.

eSpeak NG's [license information](https://github.com/espeak-ng/espeak-ng#license-information) states GNU GPL version 3 or later. A copy of the GPL version 3 text is provided in [eSpeak-NG-GPL-3.0.txt](eSpeak-NG-GPL-3.0.txt), obtained from the upstream [COPYING file](https://github.com/espeak-ng/espeak-ng/blob/master/COPYING).

## Source and provenance

- eSpeak NG source: <https://github.com/espeak-ng/espeak-ng>.
- Published `phonemizer` 1.2.1 source commit reported by the npm registry: [`6835144b7ee9043129222549c1ed2f6a27216278`](https://github.com/xenova/phonemizer.js/tree/6835144b7ee9043129222549c1ed2f6a27216278).
- Bundled worker: [`src/espeakng.worker.js`](https://github.com/xenova/phonemizer.js/blob/6835144b7ee9043129222549c1ed2f6a27216278/src/espeakng.worker.js).
- Bundled data: [`data/espeakng.worker.data`](https://github.com/xenova/phonemizer.js/blob/6835144b7ee9043129222549c1ed2f6a27216278/data/espeakng.worker.data).
- Upstream license/provenance discussion: <https://github.com/xenova/phonemizer.js/issues/6>.

The exact eSpeak source revision and reproducible toolchain for the package's precompiled worker have not been established in this repository. The upstream source link alone is not a verified corresponding-source archive for that worker.

Cadence's source repository excludes the generated browser runtime. A deployment or binary distribution that includes the generated Kokoro worker redistributes this dependency; retain these notices and resolve the applicable source-distribution requirements. This notice does not claim that the wrapper's Apache declaration licenses the embedded engine or that the unresolved provenance has been cleared.
