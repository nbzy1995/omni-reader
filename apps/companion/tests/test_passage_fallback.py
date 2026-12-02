"""Strict coarse-audio contracts; fixtures are not claims of model speech."""
from pathlib import Path
import base64
import copy
import hashlib
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from aligner import AlignmentTimingError, recover_source_timings, source_timings
from model_catalog import selected_spec
from model_manager import JobCancelled, ManagerError, ModelManager
from native_runtime import NativeRuntime, validated_alignment
from speech_adherence import SpeechAdherenceError
from test_alignment_recovery import words
from test_model_manager import tiny_install

SOURCE = 'Ready to read.'
PAYLOAD = base64.b64encode(b'contract fixture, not generated speech').decode()


def verification(source=SOURCE, payload=PAYLOAD):
    return {'method': 'independent-unprompted-asr-lexical-agreement',
            'sourcePromptUsed': False, 'completeLexicalAgreement': True,
            'wordCount': 3,
            'sourceSha256': hashlib.sha256(source.encode()).hexdigest(),
            'audioSha256': hashlib.sha256(base64.b64decode(payload)).hexdigest(),
            'pcmFloat32Sha256': '1' * 64}


def collapsed_recovery(*, align=None, verify=None, progress=lambda _: None):
    return recover_source_timings(SOURCE, 1000, 2000,
        align_waveform=align or (lambda frames: words(frames / 1000, zero=True)),
        verify_speech=verify or verification, validate_intervals=lambda _: None,
        progress=progress)


class PassageFallbackTests(unittest.TestCase):
    def test_all_collapsed_retries_require_independent_agreement_and_create_no_word_times(self):
        calls, checks, events = [], [], []
        def align(frames):
            calls.append(frames)
            return words(frames / 1000, zero=True)
        result = collapsed_recovery(align=align, verify=lambda: checks.append(True) or verification(), progress=events.append)
        self.assertEqual(calls, [0, 40, 20, 60])
        self.assertEqual(checks, [True])
        self.assertEqual(result['timing'], 'verified-passage')
        self.assertEqual(result['timings'], [])
        self.assertNotIn('sentenceTimings', result)
        self.assertEqual(result['passageFallback']['charEnd'], len(SOURCE))
        self.assertEqual(result['passageFallback']['granularity'], 'passage')
        self.assertFalse(result['alignmentRecovery']['audiblePcmChanged'])
        self.assertEqual(result['alignmentRecovery']['originalSourceRange'], {'charStart': 6, 'charEnd': 8})
        self.assertEqual(events[-1]['component'], 'verifier')
        self.assertEqual(validated_alignment(result, SOURCE, PAYLOAD), 'verified-passage')

    def test_omitted_source_after_a_collapse_is_not_eligible_for_coarse_recovery(self):
        for missing in (0, 2):
            calls = []
            def align(frames):
                calls.append(frames)
                items = words(zero=True)
                del items[missing]
                return items
            with self.assertRaises(ValueError) as error:
                collapsed_recovery(align=align, verify=lambda: self.fail('Missing source must fail before ASR.'))
            self.assertNotIsInstance(error.exception, AlignmentTimingError)
            self.assertEqual(calls, [0])

    def test_nonfinite_or_reversed_later_interval_cannot_hide_behind_earlier_collapse(self):
        for start, end, expected in ((float('nan'), 1.4, 'nonfinite'), (.1, .2, 'reversed'), (1.1, 20, 'outside-audio')):
            items = words(zero=True)
            items[-1].update(start_time=start, end_time=end)
            with self.subTest(expected=expected), self.assertRaises(AlignmentTimingError) as caught:
                source_timings(SOURCE, items, 2)
            self.assertEqual(caught.exception.reason, expected)

    def test_one_failed_source_mapping_in_retries_disables_passage_fallback(self):
        def align(frames):
            items = words(frames / 1000, zero=True)
            return items[:2] if frames == 20 else items
        with self.assertRaises(AlignmentTimingError) as caught:
            collapsed_recovery(align=align, verify=lambda: self.fail('Mapping failure must stay closed.'))
        self.assertEqual(len(caught.exception.recovery_attempts), 3)
        self.assertEqual(caught.exception.recovery_attempts[1]['reason'], 'source-mapping')

    def test_positive_silent_interval_cannot_hide_behind_a_collapsed_word(self):
        calls = []
        def align(frames):
            calls.append(frames)
            return words(zero=True)
        def silent(timings):
            self.assertEqual([item['charStart'] for item in timings], [0, 9])
            raise AlignmentTimingError(9, 13, 'silent-interval')
        with self.assertRaises(AlignmentTimingError) as caught:
            recover_source_timings(SOURCE, 1000, 2000, align_waveform=align,
                verify_speech=lambda: self.fail('Known silent word interval must stay closed.'),
                validate_intervals=silent, progress=lambda _: None)
        self.assertEqual(caught.exception.reason, 'silent-interval')
        self.assertEqual(calls, [0])

    def test_failed_missing_or_incomplete_verification_keeps_source_position_and_no_audio(self):
        for code in ('ADHERENCE_MISMATCH', 'VERIFIER_UNAVAILABLE', 'VERIFIER_INCOMPLETE', 'VERIFIER_UNSUPPORTED_LANGUAGE', 'VERIFIER_AUDIO_TOO_LONG'):
            def verify():
                raise SpeechAdherenceError(code, 'Deliberate verification fixture failure.')
            with self.subTest(code=code), self.assertRaises(SpeechAdherenceError) as caught:
                collapsed_recovery(verify=verify)
            self.assertEqual(caught.exception.code, code)
            self.assertEqual(caught.exception.source_range, {'charStart': 6, 'charEnd': 8})
            self.assertEqual(len(caught.exception.recovery_attempts), 3)

    def test_prompted_or_wrong_source_verification_cannot_approve_passage_audio(self):
        for key, value in (('sourcePromptUsed', True), ('completeLexicalAgreement', False), ('sourceSha256', '0' * 64), ('method', 'forced-alignment')):
            bad = {**verification(), key: value}
            with self.subTest(key=key), self.assertRaises(ValueError) as caught:
                collapsed_recovery(verify=lambda: bad)
            self.assertEqual(caught.exception.code, 'ADHERENCE_UNVERIFIED')

    def test_cancel_at_passage_verification_boundary_does_not_publish_audio(self):
        def cancel(event):
            if event['component'] == 'verifier':
                raise JobCancelled()
        with self.assertRaises(JobCancelled):
            collapsed_recovery(progress=cancel, verify=lambda: self.fail('Cancelled verification must not run.'))

    def test_native_boundary_rejects_unverified_changed_or_mislabelled_passage(self):
        good = collapsed_recovery()
        mutations = [
            lambda value: value.pop('passageFallback'),
            lambda value: value.update(timing='forced-alignment'),
            lambda value: value['timings'].append({'start': 0, 'end': 1, 'charStart': 0, 'charEnd': 5}),
            lambda value: value['passageFallback'].update(charEnd=len(SOURCE) - 1),
            lambda value: value['passageFallback']['verification'].update(audioSha256='0' * 64),
            lambda value: value['passageFallback']['verification'].update(sourcePromptUsed=True),
            lambda value: value['passageFallback']['verification'].pop('pcmFloat32Sha256'),
            lambda value: value['passageFallback']['verification'].update(pcmFloat32Sha256='not a hash'),
            lambda value: value['passageFallback']['verification'].update(wordCount=True),
            lambda value: value['passageFallback']['verification'].update(wordCount=0),
        ]
        for mutate in mutations:
            bad = copy.deepcopy(good)
            mutate(bad)
            with self.subTest(payload=bad), self.assertRaises(ManagerError):
                validated_alignment(bad, SOURCE, PAYLOAD)
        with self.assertRaises(ManagerError):
            validated_alignment(good, 'Ready for reading.', PAYLOAD)
        with self.assertRaises(ManagerError):
            validated_alignment(good, SOURCE, base64.b64encode(b'changed').decode())

    def test_native_narration_returns_original_payload_with_explicit_passage_mode(self):
        spec = selected_spec('qwen3-0.6b')
        runtime = NativeRuntime(spec, Path('/fixture'), 'Ryan', threading.Event(), lambda _: None)
        class Tts:
            def request(self, *args):
                return {'sourceText': SOURCE, 'model': spec.id, 'audioBase64': PAYLOAD, 'warning': 'untimed'}
        class Aligner:
            def request(self, operation, body, *args):
                if body['text'] != SOURCE or body['audioBase64'] != PAYLOAD:
                    raise AssertionError('Source or payload changed before verification.')
                return collapsed_recovery()
        runtime.tts, runtime.aligner = Tts(), Aligner()
        result = runtime.narrate({'text': SOURCE, 'model': spec.id, 'voice': 'Ryan'})
        self.assertEqual(result['audioBase64'], PAYLOAD)
        self.assertEqual(result['sourceText'], SOURCE)
        self.assertEqual(result['timing'], 'verified-passage')
        self.assertEqual(result['timings'], [])
        self.assertEqual(result['precision'], spec.precision)


class PassageLifecycleTests(unittest.TestCase):
    def test_install_load_retry_with_all_word_retries_collapsed_requires_verified_audio(self):
        """Real manager/runtime operations with explicit fake model/ASR boundaries."""
        state = {'agree': False}
        channels = []
        class Channel:
            def __init__(self, component):
                self.component, self.closed = component, False
                channels.append(self)
            def wait(self, *args, **kwargs):
                return {'sourceText': SOURCE, 'audioBase64': PAYLOAD} if self.component == 'tts' else {}
            def request(self, operation, body, cancel, progress, **kwargs):
                def verify():
                    if not state['agree']:
                        raise SpeechAdherenceError('ADHERENCE_MISMATCH', 'Fixture blind transcript omitted a word.')
                    return verification()
                try:
                    return collapsed_recovery(verify=verify, progress=progress)
                except SpeechAdherenceError as error:
                    failure = ManagerError(error.code, str(error), phase='alignment', component='verifier')
                    failure.source_range = error.source_range
                    raise failure
            def alive(self): return not self.closed
            def close(self): self.closed = True
        with tempfile.TemporaryDirectory() as temp, patch.object(NativeRuntime, '_channel', lambda runtime, component: Channel(component)):
            manager = ModelManager(Path(temp) / 'models', installer=tiny_install, runtime_factory=NativeRuntime, supported=lambda _: None)
            def run(action):
                manager.action('qwen3-0.6b', action)
                job = manager._job
                if job:
                    job.thread.join(3)
                    self.assertFalse(job.thread.is_alive())
                return manager.state('qwen3-0.6b')
            try:
                failed = run('install')
                self.assertFalse(failed['ready'])
                self.assertFalse(failed['installed'])
                self.assertEqual(failed['error']['code'], 'ADHERENCE_MISMATCH')
                self.assertIsNone(failed['warmupTiming'])
                self.assertTrue(all(channel.closed for channel in channels))
                state['agree'] = True
                ready = run('install')
                self.assertTrue(ready['ready'])
                self.assertTrue(ready['installed'])
                self.assertEqual(ready['warmupTiming'], 'verified-passage')
                self.assertIn('word timing was unavailable', ready['progress']['message'])
                self.assertNotIn('word timing checks passed', ready['progress']['message'])
                run('unload')
                state['agree'] = False
                failed = run('load')
                self.assertFalse(failed['ready'])
                self.assertTrue(failed['installed'])
                self.assertEqual(failed['error']['action'], 'load')
                self.assertEqual(failed['error']['sourceRange'], {'charStart': 6, 'charEnd': 8})
                state['agree'] = True
                ready = run('load')
                self.assertTrue(ready['ready'])
                self.assertEqual(ready['warmupTiming'], 'verified-passage')
                self.assertIsNone(ready['error'])
                self.assertFalse((manager.home / 'qwen3-0.6b' / 'last-error.json').exists())
            finally:
                manager.close()
        self.assertTrue(all(channel.closed for channel in channels))


if __name__ == '__main__':
    unittest.main()
