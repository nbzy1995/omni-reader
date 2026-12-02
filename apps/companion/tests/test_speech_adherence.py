"""Independent speech gate contracts; these fixtures are not real ASR evidence."""
from pathlib import Path
import hashlib
import json
import os
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from speech_adherence import SpeechAdherenceError, lexical_words, transcript_agrees, verifier_assets
from model_catalog import VERIFIER_REPOSITORY, VERIFIER_REVISION


class SpeechAdherenceTests(unittest.TestCase):
    def test_word_omission_insertion_replacement_and_repetition_are_not_punctuation(self):
        source = 'Alice was beginning to read.'
        self.assertTrue(transcript_agrees(source, 'ALICE was beginning to read'))
        for transcript in ('Alice was to read.', 'Alice was beginning to write.', 'Alice was beginning to to read.', 'Alice was beginning to read a book.'):
            with self.subTest(transcript=transcript):
                self.assertFalse(transcript_agrees(source, transcript))
        self.assertFalse(transcript_agrees('12 books', 'twelve books'))

    def test_curly_quotes_and_canonical_unicode_preserve_all_lexical_content(self):
        self.assertEqual(lexical_words('“Don’t,” said Zoë.'), ["don't", 'said', 'zoë'])
        self.assertTrue(transcript_agrees('Zoë read.', 'Zoe\u0308 read'))
        self.assertFalse(transcript_agrees('Zoë read.', 'Zoe read'))
        self.assertFalse(transcript_agrees('***', ''))

    def test_missing_verifier_fails_without_a_download_or_timing_fallback(self):
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(SpeechAdherenceError) as raised:
                verifier_assets()
        self.assertEqual(raised.exception.code, 'VERIFIER_UNAVAILABLE')

    def test_changed_verifier_weights_fail_even_after_a_cached_integrity_check(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            names = ['model.safetensors', 'config.json', 'generation_config.json', 'preprocessor_config.json', 'tokenizer_config.json', 'vocab.json', 'merges.txt']
            records = []
            for name in names:
                data = b'isolated integrity fixture'
                (root / name).write_bytes(data)
                records.append({'file': name, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()})
            (root / 'cadence-assets.json').write_text(json.dumps({'repository': VERIFIER_REPOSITORY, 'revision': VERIFIER_REVISION, 'files': records}))
            with patch.dict(os.environ, {'CADENCE_VERIFIER_MODEL_PATH': str(root)}), patch('speech_adherence.VERIFIER_WEIGHTS_SHA256', records[0]['sha256']):
                self.assertEqual(verifier_assets(), root)
                (root / 'model.safetensors').write_bytes(b'x' * len(data))
                with self.assertRaises(SpeechAdherenceError) as raised:
                    verifier_assets()
                self.assertEqual(raised.exception.code, 'VERIFIER_UNAVAILABLE')

    def test_recovery_refuses_unsupported_language_before_loading_any_model(self):
        from speech_adherence import verify_recovered_speech
        with patch('speech_adherence.verifier_assets') as assets:
            with self.assertRaises(SpeechAdherenceError) as raised:
                verify_recovered_speech([], 24000, '你好。', 'Chinese')
        self.assertEqual(raised.exception.code, 'VERIFIER_UNSUPPORTED_LANGUAGE')
        assets.assert_not_called()


if __name__ == '__main__':
    unittest.main()
