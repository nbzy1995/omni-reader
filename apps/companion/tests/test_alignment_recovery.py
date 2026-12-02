"""Recovery policy/lifecycle fixtures; model output evidence is recorded separately."""
from pathlib import Path
import base64
import io
import os
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from aligner import AlignmentTimingError, recover_source_timings
from model_manager import JobCancelled, ManagerError, ModelManager
from native_runtime import NativeRuntime, ProcessChannel
from process_test_support import require_process_control
from speech_adherence import SpeechAdherenceError
from test_model_manager import tiny_install


def words(offset=0, *, zero=False):
    return [
        {'text': 'Ready', 'start_time': .48 + offset, 'end_time': .88 + offset},
        {'text': 'to', 'start_time': .88 + offset, 'end_time': (.88 if zero else .96) + offset},
        {'text': 'read', 'start_time': .96 + offset, 'end_time': 1.44 + offset},
    ]


class RecoveryTests(unittest.TestCase):
    def recover(self, align, verify=lambda: {'completeLexicalAgreement': True}, validate=lambda _: None, progress=lambda _: None):
        return recover_source_timings('Ready to read.', 1000, 2000,
                                      align_waveform=align, verify_speech=verify,
                                      validate_intervals=validate, progress=progress)

    def test_valid_original_alignment_needs_no_retry_or_verifier(self):
        calls = []
        def align(frames):
            calls.append(frames)
            return words()
        result = self.recover(align, verify=lambda: self.fail('Verifier must not load for a valid original alignment.'))
        self.assertEqual(calls, [0])
        self.assertNotIn('alignmentRecovery', result)
        self.assertEqual(result['timings'][1], {'start': .88, 'end': .96, 'charStart': 6, 'charEnd': 8})

    def test_real_candidate_timestamps_shift_by_exact_padding_without_expansion(self):
        calls, events, approved = [], [], []
        def align(frames):
            calls.append(frames)
            return words(frames / 1000, zero=frames == 0)
        result = self.recover(align, verify=lambda: approved.append(True) or {'completeLexicalAgreement': True}, progress=events.append)
        self.assertEqual(calls, [0, 40])
        self.assertEqual(approved, [True])
        self.assertAlmostEqual(result['timings'][1]['start'], .88)
        self.assertAlmostEqual(result['timings'][1]['end'], .96)
        self.assertEqual(result['timings'][1]['charStart'], 6)
        self.assertEqual(result['timings'][1]['charEnd'], 8)
        self.assertEqual(result['alignmentRecovery']['timestampOffsetSeconds'], .04)
        self.assertFalse(result['alignmentRecovery']['audiblePcmChanged'])
        self.assertEqual(events[0]['attempt'], 1)
        self.assertEqual(events[0]['maxAttempts'], 3)
        self.assertEqual(events[-1]['component'], 'verifier')

    def test_exhaustion_without_independent_verification_keeps_the_original_source_position(self):
        calls = []
        def align(frames):
            calls.append(frames)
            return words(frames / 1000, zero=True)
        def unavailable():
            raise SpeechAdherenceError('VERIFIER_UNAVAILABLE', 'Verification fixture is unavailable.')
        with self.assertRaises(SpeechAdherenceError) as caught:
            self.recover(align, verify=unavailable)
        self.assertEqual(calls, [0, 40, 20, 60])
        self.assertEqual(caught.exception.source_range, {'charStart': 6, 'charEnd': 8})
        self.assertEqual(len(caught.exception.recovery_attempts), 3)

    def test_recovered_candidate_cannot_hide_changed_or_missing_source(self):
        calls = []
        def align(frames):
            calls.append(frames)
            if frames == 0:
                return words(zero=True)
            if frames == 40:
                return [words(.04)[0], words(.04)[2]]
            return words(frames / 1000)
        result = self.recover(align)
        self.assertEqual(calls, [0, 40, 20])
        self.assertEqual(len(result['timings']), 3)
        self.assertEqual(result['alignmentRecovery']['attempts'][0]['reason'], 'source-mapping')

    def test_asr_omission_or_unavailable_verifier_never_returns_recovered_audio(self):
        for code in ('ADHERENCE_MISMATCH', 'VERIFIER_UNAVAILABLE'):
            with self.subTest(code=code):
                calls = []
                def align(frames):
                    calls.append(frames)
                    return words(frames / 1000, zero=frames == 0)
                def verify():
                    raise SpeechAdherenceError(code, 'Fixture verification rejected this candidate.')
                with self.assertRaises(SpeechAdherenceError) as caught:
                    self.recover(align, verify)
                self.assertEqual(caught.exception.code, code)
                self.assertEqual(caught.exception.source_range, {'charStart': 6, 'charEnd': 8})
                self.assertEqual(calls, [0, 40])

    def test_unsafe_negative_corrected_timestamp_is_rejected_without_clamping(self):
        def align(frames):
            result = words(frames / 1000, zero=frames == 0)
            if frames == 40:
                result[0]['start_time'] = 0
            return result
        result = self.recover(align)
        self.assertEqual(result['alignmentRecovery']['paddingFrames'], 20)
        self.assertEqual(result['alignmentRecovery']['attempts'][0]['reason'], 'reversed')

    def test_nonfinite_reversed_outside_audio_and_silent_intervals_do_not_retry(self):
        cases = [(-.1, .3), (.5, .3), (float('nan'), .3), (.5, 10)]
        for start, end in cases:
            with self.subTest(start=start, end=end):
                calls = []
                def align(frames):
                    calls.append(frames)
                    result = words(); result[0].update(start_time=start, end_time=end)
                    return result
                with self.assertRaises(AlignmentTimingError):
                    self.recover(align)
                self.assertEqual(calls, [0])
        def silent(_):
            raise AlignmentTimingError(6, 8, 'silent-interval')
        with self.assertRaises(AlignmentTimingError) as caught:
            self.recover(lambda frames: words(), validate=silent)
        self.assertEqual(caught.exception.reason, 'silent-interval')

    def test_cancel_at_retry_boundary_stops_before_more_inference_or_verification(self):
        calls = []
        def align(frames):
            calls.append(frames)
            return words(zero=True)
        def cancel(_):
            raise JobCancelled()
        with self.assertRaises(JobCancelled):
            self.recover(align, progress=cancel, verify=lambda: self.fail('Cancelled candidate must not be verified.'))
        self.assertEqual(calls, [0])


class RecoveryLifecycleTests(unittest.TestCase):
    def test_cancellation_during_verification_stops_the_worker_and_cannot_publish_ready(self):
        require_process_control(self)
        # Real subprocess/protocol cancellation; deliberately no model/audio claim.
        script = 'import json,sys,time; sys.stdin.readline(); print(json.dumps({"protocol":"cadence-native-v1","event":"progress","progress":{"phase":"alignment","component":"verifier"}}),flush=True); time.sleep(60)'
        channel = ProcessChannel([sys.executable, '-c', script], os.environ.copy())
        cancel = threading.Event()
        started = time.monotonic()
        try:
            with self.assertRaises(JobCancelled):
                channel.request('align', {'text': 'Public fixture.'}, cancel, lambda _: cancel.set(), timeout=5)
            self.assertFalse(channel.alive())
            self.assertLess(time.monotonic() - started, 3)
        finally:
            channel.close()

    def test_aligner_startup_checks_recovery_assets_without_loading_asr(self):
        from managed_worker import serve
        events = []
        with patch('speech_adherence.verifier_assets', return_value=Path('/fixture/verifier')) as check, patch('speech_adherence._transcribe_unprompted') as asr, patch('managed_worker.emit', lambda event, **data: events.append((event, data))), patch('managed_worker.sys.stdin', io.StringIO('')):
            serve('qwen3-0.6b', Path('/fixture'), 'aligner', 'Ryan')
        check.assert_called_once()
        asr.assert_not_called()
        self.assertTrue(any(event == 'ready' for event, _ in events))
        self.assertTrue(any(data.get('progress', {}).get('component') == 'verifier' for _, data in events))

    def test_missing_recovery_assets_cannot_publish_aligner_ready(self):
        from managed_worker import serve
        events = []
        with patch('speech_adherence.verifier_assets', side_effect=SpeechAdherenceError('VERIFIER_UNAVAILABLE', 'Fixture missing asset.')), patch('managed_worker.emit', lambda event, **data: events.append(event)):
            with self.assertRaises(SpeechAdherenceError) as caught:
                serve('qwen3-0.6b', Path('/fixture'), 'aligner', 'Ryan')
        self.assertEqual(caught.exception.code, 'VERIFIER_UNAVAILABLE')
        self.assertNotIn('ready', events)

    def test_native_transport_keeps_original_audio_bytes_and_source_after_recovery(self):
        from model_catalog import selected_spec
        original = bytes(range(256))
        source = 'Ready to read.'
        spec = selected_spec('qwen3-0.6b')
        runtime = NativeRuntime(spec, Path('/fixture'), 'Ryan', threading.Event(), lambda _: None)
        class Tts:
            def request(self, *args):
                return {'model': spec.id, 'sourceText': source,
                        'audioBase64': base64.b64encode(original).decode(), 'warning': 'unverified'}
        class Aligner:
            def request(self, operation, body, *args):
                self.assert_original(body)
                return {'timings': [{'start': .88, 'end': .96, 'charStart': 6, 'charEnd': 8}],
                        'alignmentRecovery': {'audiblePcmChanged': False, 'verification': {'completeLexicalAgreement': True}}}
            def assert_original(self, body):
                if base64.b64decode(body['audioBase64']) != original or body['text'] != source:
                    raise AssertionError('The PCM/source changed before alignment.')
        runtime.tts, runtime.aligner = Tts(), Aligner()
        result = runtime.narrate({'text': source, 'model': spec.id, 'voice': 'Ryan'})
        self.assertEqual(base64.b64decode(result['audioBase64']), original)
        self.assertEqual(result['sourceText'], source)
        self.assertFalse(result['alignmentRecovery']['audiblePcmChanged'])
        self.assertNotIn('warning', result)

    def test_install_and_load_error_retry_ready_preserves_errors_until_success(self):
        """Real manager + NativeRuntime lifecycle with deliberate model/ASR fixtures."""
        allow = {'verification': False}
        channels, events = [], []
        class Channel:
            def __init__(self, component):
                self.component, self.closed = component, False
                channels.append(self)
            def wait(self, *args, **kwargs):
                return {'sourceText': 'Ready to read.', 'audioBase64': 'fixture'} if self.component == 'tts' else {}
            def request(self, operation, body, cancel, progress, **kwargs):
                def verify():
                    if not allow['verification']:
                        raise SpeechAdherenceError('ADHERENCE_MISMATCH', 'Fixture ASR omitted a source word.')
                    return {'completeLexicalAgreement': True}
                try:
                    return recover_source_timings(body['text'], 1000, 2000,
                        align_waveform=lambda frames: words(frames / 1000, zero=frames == 0),
                        verify_speech=verify, validate_intervals=lambda _: None,
                        progress=lambda value: (events.append(value), progress(value)))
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
                self.assertEqual(failed['error']['component'], 'verifier')
                self.assertEqual(failed['error']['sourceRange'], {'charStart': 6, 'charEnd': 8})
                self.assertTrue(all(channel.closed for channel in channels))
                allow['verification'] = True
                ready = run('install')
                self.assertTrue(ready['ready'])
                self.assertTrue(ready['installed'])
                self.assertIsNone(ready['error'])
                run('unload')
                allow['verification'] = False
                failed_load = run('load')
                self.assertFalse(failed_load['ready'])
                self.assertTrue(failed_load['installed'])
                self.assertEqual(failed_load['error']['action'], 'load')
                allow['verification'] = True
                self.assertTrue(run('load')['ready'])
                self.assertTrue(any(event.get('attempt') == 1 and event.get('maxAttempts') == 3 for event in events))
                self.assertFalse((manager.home / 'qwen3-0.6b' / 'last-error.json').exists())
            finally:
                manager.close()
            self.assertTrue(all(channel.closed for channel in channels))


if __name__ == '__main__':
    unittest.main()
