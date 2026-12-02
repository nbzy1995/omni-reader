"""Exact-source mapping regressions, including an observed real Qwen zero interval."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from aligner import source_timings


def word(text, start, end):
    return {'text': text, 'start_time': start, 'end_time': end}


class AlignmentIntegrityTests(unittest.TestCase):
    def test_plain_prose_and_paragraph_punctuation_keep_source_offsets(self):
        text = '“Wait,” said Alice.\n\nShe read.'
        timings = source_timings(text, [word('Wait', 0, .4), word('said', .4, .7), word('Alice', .7, 1.1), word('She', 1.3, 1.5), word('read', 1.5, 2)], 2.1)
        self.assertEqual([text[item['charStart']:item['charEnd']] for item in timings], ['Wait', 'said', 'Alice', 'She', 'read'])

    def test_unicode_casefold_expansion_preserves_original_utf16_indices(self):
        text = 'İstanbul Straße read.'
        timings = source_timings(text, [word('İstanbul', 0, 1), word('STRASSE', 1, 2), word('read', 2, 3)], 3)
        self.assertEqual([(item['charStart'], item['charEnd']) for item in timings], [(0, 8), (9, 15), (16, 20)])

    def test_real_qwen_zero_length_to_interval_is_rejected_without_inventing_timing(self):
        # Observed on fresh Qwen0.6B/CPU/bf16/Ryan public Alice speech. This is
        # an alignment failure, not proof of the user's unidentified silent text.
        with self.assertRaisesRegex(ValueError, 'zero-length'):
            source_timings('nothing to do.', [word('nothing', 6.16, 6.64), word('to', 6.64, 6.64), word('do', 6.64, 7.04)], 7.6)

    def test_missing_repeated_nonfinite_and_outside_audio_timings_fail(self):
        cases = [
            [word('Alice', 0, 1)],
            [word('Alice', 0, 1), word('Alice', 1, 2)],
            [word('Alice', 0, float('nan')), word('read', 1, 2)],
            [word('Alice', 0, 1), word('read', 1, 3)],
        ]
        for words in cases:
            with self.subTest(words=words), self.assertRaises(ValueError):
                source_timings('Alice read.', words, 2)


if __name__ == '__main__':
    unittest.main()
