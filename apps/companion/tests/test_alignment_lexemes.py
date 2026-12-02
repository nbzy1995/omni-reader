"""Exact-source regression fixtures; synthetic times do not prove real speech."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from aligner import AlignmentTimingError, alignment_input_text, source_timings


def words(*tokens):
    return [{'text': token, 'start_time': index / 4, 'end_time': (index + 1) / 4}
            for index, token in enumerate(tokens)]


def source_slice(text, timing):
    return text.encode('utf-16-le')[timing['charStart'] * 2:timing['charEnd'] * 2].decode('utf-16-le')


class AlignmentLexemeTests(unittest.TestCase):
    def test_exact_dash_joined_source_has_distinct_model_input_and_original_offsets(self):
        source = 'turned—slowly—and'
        self.assertEqual(alignment_input_text(source), 'turned — slowly — and')
        mapped = source_timings(source, words('turned', 'slowly', 'and'), 1)
        self.assertEqual([(item['charStart'], item['charEnd']) for item in mapped], [(0, 6), (7, 13), (14, 17)])
        self.assertEqual([source_slice(source, item) for item in mapped], ['turned', 'slowly', 'and'])
        self.assertEqual(source, 'turned—slowly—and')

    def test_astral_prefix_preserves_utf16_and_does_not_use_alignment_input_offsets(self):
        source = '🦉 She turned—slowly—and read.'
        mapped = source_timings(source, words('She', 'turned', 'slowly', 'and', 'read'), 2)
        self.assertEqual([(item['charStart'], item['charEnd']) for item in mapped], [(3, 6), (7, 13), (14, 20), (21, 24), (25, 29)])
        self.assertEqual([source_slice(source, item) for item in mapped], ['She', 'turned', 'slowly', 'and', 'read'])

    def test_captured_public_paragraph_keeps_punctuation_and_paragraph_source(self):
        source = '“Wait,” said Alice.\n\nThe river was quiet; the trees were still. Then she turned—slowly—and opened the book.'
        expected = ['Wait', 'said', 'Alice', 'The', 'river', 'was', 'quiet', 'the', 'trees', 'were', 'still', 'Then', 'she', 'turned', 'slowly', 'and', 'opened', 'the', 'book']
        prepared = alignment_input_text(source)
        self.assertEqual(prepared, source.replace('turned—slowly—and', 'turned — slowly — and'))
        mapped = source_timings(source, words(*expected), 5)
        self.assertEqual([source_slice(source, item) for item in mapped], expected)
        for token in ('turned', 'slowly', 'and'):
            item = mapped[expected.index(token)]
            self.assertEqual(item['charStart'], source.index(token))
            self.assertEqual(item['charEnd'], source.index(token) + len(token))

    def test_ascii_unicode_dash_runs_and_internal_apostrophes_keep_lexemes(self):
        for separator in ('-', '--', '‐', '‑', '‒', '–', '—', '―'):
            with self.subTest(separator=separator):
                source = f'Zoë{separator}don’t{separator}stop'
                self.assertEqual(alignment_input_text(source), f"Zoë {separator} don't {separator} stop")
                mapped = source_timings(source, words('Zoë', "don't", 'stop'), 1)
                self.assertEqual([source_slice(source, item) for item in mapped], ['Zoë', 'don’t', 'stop'])

    def test_numeric_punctuation_and_specialized_language_tokenizers_are_unchanged(self):
        numeric = '−3 -4 2–4 12.50 1,000 ISO-9001 3-year-old'
        self.assertEqual(alignment_input_text(numeric), '−3 -4 2–4 12.50 1,000 ISO-9001 3-year - old')
        for language, source in [('Japanese', 'ゆっくり—読みました'), ('Korean', '천천히—읽었다')]:
            with self.subTest(language=language):
                self.assertEqual(alignment_input_text(source, language), source)
        # No general transliteration, number expansion or canonical rewrite.
        source = 'Straße İstanbul café 你好 नमस्ते 12.50'
        self.assertEqual(alignment_input_text(source), source)

    def test_other_joined_prose_punctuation_preserves_distinct_source_lexemes(self):
        for punctuation in (',', ';', ':', '…', '...', '/', '(', ')', '\"', '!?'):
            with self.subTest(punctuation=punctuation):
                source = f'one{punctuation}two'
                self.assertEqual(alignment_input_text(source), f'one {punctuation} two')
                mapped = source_timings(source, words('one', 'two'), 1)
                self.assertEqual([source_slice(source, item) for item in mapped], ['one', 'two'])
        self.assertEqual(alignment_input_text("l’homme,don’t rock'n'roll"), "l'homme , don't rock'n'roll")

    def test_existing_whitespace_and_boundary_quotes_are_not_rewritten(self):
        source = '“Wait,” she said.\n\n‘Don’t’ — stop!'
        self.assertEqual(alignment_input_text(source), '“Wait,” she said.\n\n‘Don\'t’ — stop!')

    def test_merged_omitted_and_repeated_joined_lexemes_still_fail_closed(self):
        for tokens in [('turnedslowlyand',), ('turned', 'and'), ('turned', 'slowly'), ('turned', 'slowly', 'slowly', 'and')]:
            with self.subTest(tokens=tokens), self.assertRaises(ValueError):
                source_timings('turned—slowly—and', words(*tokens), 2)

    def test_a_zero_duration_lexeme_is_not_expanded_or_interpolated(self):
        output = words('turned', 'slowly', 'and')
        output[1]['end_time'] = output[1]['start_time']
        with self.assertRaises(AlignmentTimingError) as caught:
            source_timings('turned—slowly—and', output, 1)
        self.assertEqual(caught.exception.source_range, {'charStart': 7, 'charEnd': 13})
        self.assertEqual(caught.exception.reason, 'zero-duration')

    def test_omission_after_a_collapsed_word_is_a_source_failure_not_fallback_eligible(self):
        output = words('turned', 'and')
        output[0]['end_time'] = output[0]['start_time']
        with self.assertRaises(ValueError) as caught:
            source_timings('turned—slowly—and', output, 1)
        self.assertNotIsInstance(caught.exception, AlignmentTimingError)


if __name__ == '__main__':
    unittest.main()
