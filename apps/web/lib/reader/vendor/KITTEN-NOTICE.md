# Kitten English model and frontend

The optional Kitten Pico English engine uses the model and voice packs from
`KittenML/kitten-tts-2-pico`, pinned revision
`a5632deac7d92f6178db814d933eba746a97f2dc`.
The model card declares Apache-2.0:
<https://huggingface.co/KittenML/kitten-tts-2-pico>.

The English normalization, CMUdict/BART fallback order and frozen phoneme folds
are ported from KittenML/KittenTTS commit
`5802f6b956844919ecf210f4e55f4750a6ad7c6f`:
<https://github.com/KittenML/KittenTTS>.
Its Apache-2.0 license is retained in `KITTEN-LICENSE`.

Cadence adds UTF-16 source interval propagation, vocabulary/coverage validation,
bounded memoization, explicit unsupported-text errors and disposal. It does not
include the Python runtime, spaCy, eSpeak or prerecorded book audio in this path.
The JavaScript Misaki implementation and its separately installed data are
attributed in `misaki-js/NOTICE`, `misaki-js/THIRD_PARTY_NOTICES.md` and
`misaki-js/CADENCE_NOTES.md`. The JavaScript POS tagger is an approximation of
spaCy; exact pronunciation parity is not claimed for arbitrary English text.

The official model's `g2p/cmu_misaki_us.json` is a CMUdict conversion to Misaki's
phoneme alphabet. CMUdict's copyright and redistribution terms are retained in
`CMUDICT-LICENSE`; primary source:
<https://github.com/cmusphinx/cmudict/blob/master/LICENSE>.

The BART fallback tensor payloads match
`KittenML/kitten-tts-2-pico/g2p/g2p_bart_en_us/model.safetensors`; the JavaScript
layout manifest and data come from `misaki-js` 0.1.0, which attributes them to
<https://huggingface.co/PeterReid/graphemes_to_phonemes_en_us> under Apache-2.0.

The selection of Kitten is optional. It does not replace the user's chosen model
or constitute a resource reduction for a different fixed model.
