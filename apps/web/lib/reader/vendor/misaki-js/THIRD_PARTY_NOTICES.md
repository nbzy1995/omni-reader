# Third-party notices

| Component | Source | License |
| --- | --- | --- |
| Code of `src/g2p.js`, `src/lexicon.js`: port of `misaki/en.py`, commit fba1236 | https://github.com/hexgrad/misaki | Apache-2.0 (`LICENSE`) |
| Lexicons `data/{us,gb}_{gold,silver}.json`, copied from `misaki/data` at commit fba1236 | https://github.com/hexgrad/misaki | Apache-2.0 (`LICENSE`) |
| Fallback BART weights `data/bart-{us,gb}.{json,bin}`, converted from `PeterReid/graphemes_to_phonemes_en_{us,gb}` by `scripts/export_bart.py` | https://huggingface.co/PeterReid/graphemes_to_phonemes_en_us | Apache-2.0 (`LICENSE`) |
| Tokenizer rules `data/spacy-tokenizer.json`, exported from spaCy 3.8.18 / en_core_web_sm 3.8.0 by `scripts/export_spacy.py`; tokenizer algorithm in `src/tokenizer.js` | https://github.com/explosion/spaCy | MIT (`licenses/spacy.txt`) |
| Part-of-speech tagger weights `data/tagger.json`: trained by `scripts/train-tagger.mjs` on public-domain Project Gutenberg texts tagged with en_core_web_sm | this repository | Apache-2.0 (`LICENSE`) |

No eSpeak NG or other GPL code is part of the package. `scripts/asr_check.py` (an evaluation tool, not shipped)
installs GPL packages through the Python `kokoro` package; see `scripts/requirements-asr.txt`.
