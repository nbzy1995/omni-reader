# Vendored Misaki JavaScript frontend

Source: `misaki-js` 0.1.0, npm integrity
`sha512-IYHxHGZhaiexNXLpuJt6t6sfneaJvyYftK/UKNeWuTBD1X3IHZp78hS+qrVaffqnifSSCZiYkKBYpEjtEYRs0g==`.

Primary source: <https://github.com/CrealikaCom/misaki-js>.
Five JavaScript files are copied unchanged. `tokenizer.js` has one correction:
multi-token special cases cannot cross whitespace (otherwise `Ph. D.` becomes
`Ph.D.` and source offsets are lost). The package's optional normalization,
HTTP loading and Node loading entry points are not included. Cadence supplies the
Kitten normalization and source interval map in `kitten-normalize.ts` and the
Kitten CMUdict → BART fallback in `kitten-phonemes.ts`.

The package's English POS tagger approximates spaCy; it is not spaCy itself. Do not
claim full pronunciation parity with Kitten's Python frontend on arbitrary text.
Misaki's emitted tokens, rather than pronunciation similarity or an SDK timing
heuristic, determine each source-to-phoneme interval. Kitten's actual decoder
duration frames determine timing in `kitten-engine.ts`.

All 50 tensor byte ranges in the package's `bart-us.bin` were checked against
`KittenML/kitten-tts-2-pico/g2p/g2p_bart_en_us/model.safetensors` and are identical.
The package's BART runs those weights in JavaScript. The weights, lexicons and
tagger are separate installer assets, not part of the initial app bundle.

Kitten reference frontend: <https://github.com/KittenML/KittenTTS>, commit
`5802f6b956844919ecf210f4e55f4750a6ad7c6f`, English frontend and `tts_norm.py`.
The Kitten source code and this vendored package use Apache-2.0. Keep the supplied
LICENSE, NOTICE, THIRD_PARTY_NOTICES.md and spaCy MIT notice with this code.
