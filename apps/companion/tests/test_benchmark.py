"""Metric arithmetic/provenance tests, explicitly not generated-speech evidence."""
import array
import base64
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import sys
import subprocess
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import urllib.request
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from benchmark import (MemorySampler, PcmDelivery, delivered_wav, load_passages,
                       local_server_pid, pcm_report, pcm_wav, pinned_distribution,
                       process_tree_rss, read_pcm_stream, summarize_requests,
                       stage_passages, timing_report, verify_snapshot,
                       verify_locked_environment, kokoro_frontend_preflight)
import benchmark
from bootstrap import PythonProbe
from benchmark_mac import (budget_reason, live_group_members, native_child_python, require_free_port,
                           require_target, start_owned, stop_owned, swap_used_bytes)
from owned_process import ProcessControlError, ensure_process_control, observe_processes


@contextmanager
def serve(handler):
    """A real loopback transport fixture; none of its samples represent speech."""
    server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
    thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .02}, daemon=True)
    thread.start()
    try:
        yield f'http://127.0.0.1:{server.server_port}'
    finally:
        server.shutdown()
        server.server_close()
        thread.join(2)


class QuietHandler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_):
        pass


class BenchmarkTests(unittest.TestCase):
    def require_real_process_control(self):
        try:
            ensure_process_control()
        except ProcessControlError as exc:
            self.skipTest('Real owned-process cleanup is unavailable in this runner: ' + exc.code +
                          '. Denied-observation regressions separately verify that heavy work is blocked.')

    def test_pcm_analysis_distinguishes_zero_audio_and_internal_quiet_span(self):
        def wav(samples):
            output = io.BytesIO()
            with wave.open(output, 'wb') as writer:
                writer.setnchannels(1); writer.setsampwidth(2); writer.setframerate(1000)
                data = array.array('h', samples)
                if sys.byteorder != 'little': data.byteswap()
                writer.writeframes(data.tobytes())
            return output.getvalue()
        silent = pcm_report(wav([0] * 1000))
        self.assertEqual(silent['peak'], 0)
        mixed = pcm_report(wav([1000] * 100 + [0] * 300 + [-1000] * 100))
        self.assertGreater(mixed['rms'], 0)
        self.assertEqual(mixed['quietSpansAtLeast250ms'], [{'start': .1, 'end': .4}])
        self.assertIsNone(silent['firstSignalSourceOffsetSeconds'])

    def test_first_pcm_requires_a_complete_sample_and_signal_is_separate(self):
        first_pcm_events = []
        delivery = PcmDelivery(1000, on_first=first_pcm_events.append)
        delivery.add(b'', .1)
        delivery.add(b'\x00', .2)
        self.assertIsNone(delivery.first_frame)
        self.assertEqual(first_pcm_events, [])
        delivery.add(b'\x00', .3)
        self.assertEqual(delivery.first_frame, .3)
        self.assertIsNone(delivery.first_signal)
        delivery.add(b'\xff\x7f', .8)
        self.assertEqual(delivery.first_signal, .8)
        self.assertEqual(delivery.frames, 2)
        self.assertEqual(delivery.events[-1]['cumulativeAudioFrames'], 2)
        self.assertEqual(first_pcm_events, [.3])

    def test_http_read1_observes_first_pcm_before_rest_of_body_is_available(self):
        first_observed = threading.Event()
        server_observed = []
        class Handler(QuietHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header('Content-Type', 'audio/pcm')
                self.send_header('Content-Length', '4')
                self.end_headers()
                self.wfile.write(b'\x00\x00')
                self.wfile.flush()
                # A read(960) client would deadlock until this bounded wait ends.
                server_observed.append(first_observed.wait(1))
                self.wfile.write(b'\xff\x7f')
                self.wfile.flush()
        times = []
        def clock():
            times.append(time.monotonic())
            if len(times) == 2:
                first_observed.set()
            return times[-1]
        with serve(Handler) as endpoint:
            started = time.monotonic()
            with urllib.request.urlopen(endpoint, timeout=3) as response:
                audio, delivery, headers_at = read_pcm_stream(response, started, clock=clock)
        self.assertEqual(server_observed, [True])
        self.assertEqual(delivery.frames, 2)
        self.assertLessEqual(headers_at, delivery.first_frame)
        self.assertLess(delivery.first_frame, delivery.first_signal)
        self.assertEqual(pcm_report(audio)['frames'], 2)

    def test_transport_rejects_empty_odd_wrong_format_and_excess_duration(self):
        class Response:
            def __init__(self, chunks, content_type='audio/pcm'):
                self.blocks = iter([*chunks, b''])
                self.headers = {'Content-Type': content_type}
            def read1(self, _):
                return next(self.blocks)
        for chunks, kind, error in (([], 'audio/pcm', 'empty'), ([b'\x01'], 'audio/pcm', 'Truncated'),
                                    ([b'\x00\x00'], 'audio/wav', 'Expected streamed'),
                                    ([b'\x00\x00'], 'audio/L16', 'Expected streamed')):
            with self.subTest(chunks=chunks, kind=kind), self.assertRaisesRegex(ValueError, error):
                read_pcm_stream(Response(chunks, kind), time.monotonic())
        with self.assertRaisesRegex(RuntimeError, 'duration budget'):
            read_pcm_stream(Response([b'\x00\x00' * 3]), time.monotonic(), sample_rate=2, max_audio_seconds=1)
        mismatch = Response([b'\x00\x00'])
        mismatch.headers['X-Sample-Rate'] = '44100'
        with self.assertRaisesRegex(ValueError, 'no conversion was applied'):
            read_pcm_stream(mismatch, time.monotonic())

    def test_full_response_pcm_does_not_invent_an_earlier_internal_chunk(self):
        delivery = delivered_wav(pcm_wav(b'\x00\x00\xff\x7f'), 4.5)
        self.assertEqual(delivery.first_frame, 4.5)
        self.assertEqual(delivery.first_signal, 4.5)
        self.assertEqual(len(delivery.events), 1)

    def test_timing_analysis_rejects_source_gaps_repeated_offsets_and_zero_duration(self):
        good = [{'start': 0, 'end': .5, 'charStart': 0, 'charEnd': 5}, {'start': .5, 'end': 1, 'charStart': 6, 'charEnd': 10}]
        self.assertTrue(timing_report('Alice read.', good, 1)['completeLexicalCoverage'])
        self.assertFalse(timing_report('Alice read.', good[:1], 1)['completeLexicalCoverage'])
        self.assertFalse(timing_report('Alice read.', [good[0], good[0]], 1)['completeLexicalCoverage'])
        self.assertFalse(timing_report('Alice', [{**good[0], 'end': 0}], 1)['completeLexicalCoverage'])

    def test_passage_coverage_is_not_word_timing_and_joined_punctuation_needs_real_offsets(self):
        passage = [{'start': 0, 'end': 1, 'charStart': 0, 'charEnd': 14}]
        self.assertFalse(timing_report('Ready to read.', passage, 1)['completeLexicalCoverage'])
        words = [{'start': 0, 'end': .2, 'charStart': 0, 'charEnd': 6},
                 {'start': .2, 'end': .5, 'charStart': 7, 'charEnd': 13},
                 {'start': .5, 'end': 1, 'charStart': 14, 'charEnd': 17}]
        self.assertTrue(timing_report('turned—slowly—and', words, 1)['completeLexicalCoverage'])
        self.assertFalse(timing_report('turned—slowly—and', [{'start': 0, 'end': 1, 'charStart': 0, 'charEnd': 17}], 1)['completeLexicalCoverage'])
        split_word = [{'start': 0, 'end': .4, 'charStart': 0, 'charEnd': 2},
                      {'start': .4, 'end': .8, 'charStart': 2, 'charEnd': 5}]
        self.assertFalse(timing_report('Alice', split_word, 1)['completeLexicalCoverage'])
        literal_numeric = [{'start': 0, 'end': .5, 'charStart': 0, 'charEnd': 5},
                           {'start': .5, 'end': 1, 'charStart': 6, 'charEnd': 11}]
        self.assertTrue(timing_report('10:30 isn’t', literal_numeric, 1)['completeLexicalCoverage'])

    def test_source_coverage_handles_decorations_and_utf16_without_skipping_letters(self):
        source = '___ Alice. 😺 Café'
        timings = [{'start': 0, 'end': .4, 'charStart': 4, 'charEnd': 9},
                   {'start': .4, 'end': .9, 'charStart': 14, 'charEnd': 18}]
        self.assertTrue(timing_report(source, timings, 1)['completeLexicalCoverage'])
        self.assertFalse(timing_report(source, timings[:1], 1)['completeLexicalCoverage'])
        self.assertFalse(timing_report(source, [{**timings[0], 'charEnd': 12}], 1)['completeLexicalCoverage'])

    def test_process_memory_tracks_server_descendants_not_unrelated_client(self):
        rows = [(1, 0, 10), (2, 1, 20), (3, 2, 30), (9, 1, 900)]
        rows += [(pid, pid - 1, 1) for pid in range(10, 25)]
        self.assertEqual(process_tree_rss(rows, {2}), 50 * 1024)
        self.assertEqual(process_tree_rss(rows, {9}), 915 * 1024)
        self.assertEqual(process_tree_rss(rows, {2, 3}, {3}), 20 * 1024)
        self.assertIsNone(process_tree_rss(rows, {100}))
        with MemorySampler(None) as sampler:
            self.assertIsNone(sampler.peak_bytes)
            self.assertEqual(sampler.samples, 0)

    def test_http_memory_never_defaults_to_the_client_or_a_remote_pid(self):
        self.assertIsNone(local_server_pid('https://example.invalid', None))
        with self.assertRaisesRegex(ValueError, 'this host only'):
            local_server_pid('https://example.invalid', 123)
        with self.assertRaisesRegex(ValueError, 'not the benchmark client'):
            local_server_pid('http://127.0.0.1:8000', os.getpid())

    def test_warm_and_sustained_rtf_use_weighted_audio_seconds_excluding_rejected_output(self):
        def row(phase, inference, audio, accepted=True):
            return {'phase': phase, 'inferenceDeliverySeconds': inference, 'pcm': {'durationSeconds': audio},
                    'realTimeFactor': inference / audio, 'firstPcmDeliverySeconds': .2,
                    'acceptedForThroughput': accepted}
        summary = summarize_requests([row('warm', 2, 1), row('warm', 3, 3),
                                      row('warm', .001, 100, False), row('sustained', 8, 4)])
        self.assertEqual(summary['warm']['requests'], 2)
        self.assertEqual(summary['warm']['aggregateRealTimeFactor'], 1.25)
        self.assertEqual(summary['warm']['medianRequestRealTimeFactor'], 1.5)
        self.assertEqual(summary['sustained']['aggregateRealTimeFactor'], 2)

    def test_runtime_package_must_report_exact_vcs_pin(self):
        class Distribution:
            version = 'fixture'
            def read_text(self, _):
                return json.dumps({'vcs_info': {'commit_id': 'a' * 40}})
        with patch('benchmark.importlib.metadata.distribution', return_value=Distribution()):
            self.assertEqual(pinned_distribution('fixture', 'a' * 40)['gitRevision'], 'a' * 40)
            with self.assertRaisesRegex(RuntimeError, 'No runtime was changed'):
                pinned_distribution('fixture', 'b' * 40)

    def test_locked_python_environment_rejects_drift_without_installing_and_respects_markers(self):
        import hashlib
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'requirements.lock'
            path.write_text('measured-runtime==1.2.3 \\\n    --hash=sha256:' + 'a' * 64 + '\n' +
                            'other-platform==9.0 ; sys_platform == "never-this-host" \\\n    --hash=sha256:' + 'b' * 64 + '\n')
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            with patch('benchmark.importlib.metadata.version', return_value='1.2.3') as version, \
                    patch('benchmark.lock_marker_applies', return_value=False) as markers:
                result = verify_locked_environment(path, digest)
                self.assertEqual(list(result['packages']), ['measured-runtime'])
                version.assert_called_once_with('measured-runtime')
                markers.assert_called_once_with('sys_platform == "never-this-host"')
            with patch('benchmark.importlib.metadata.version', return_value='1.2.4'), \
                    patch('benchmark.lock_marker_applies', return_value=False):
                with self.assertRaisesRegex(RuntimeError, 'expected 1.2.3, observed 1.2.4.*no packages were installed'):
                    verify_locked_environment(path, digest)
            path.write_text(path.read_text().replace('1.2.3', '1.2.4'))
            with self.assertRaisesRegex(RuntimeError, 'lock changed'):
                verify_locked_environment(path, digest)

    def test_kokoro_frontend_cannot_download_a_missing_spacy_model_or_skip_fallback(self):
        versions = {'misaki': '0.9.4', 'spacy': '3.8.7', 'en-core-web-sm': '3.8.0',
                    'espeakng-loader': '0.2.4', 'phonemizer-fork': '3.3.2'}
        fake_spacy = SimpleNamespace(util=SimpleNamespace(is_package=lambda _: True))
        fake_espeak = SimpleNamespace(EspeakFallback=lambda **_: SimpleNamespace(
            backend=SimpleNamespace(phonemize=lambda _: ['rɛdɪŋ'])))
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'voices').mkdir()
            (root / 'voices/af_heart.safetensors').write_bytes(b'fixture-only voice, no model loaded')
            with patch('benchmark.importlib.metadata.version', side_effect=lambda name: versions.get(name)), \
                    patch.dict(sys.modules, {'spacy': fake_spacy, 'misaki.espeak': fake_espeak}):
                self.assertTrue(kokoro_frontend_preflight(root, 'af_heart')['espeakFallbackFunctional'])
                versions['en-core-web-sm'] = None
                with self.assertRaisesRegex(RuntimeError, 'no automatic download'):
                    kokoro_frontend_preflight(root, 'af_heart')
                versions['en-core-web-sm'] = '3.8.0'
                fake_espeak.EspeakFallback = lambda **_: SimpleNamespace(backend=SimpleNamespace(phonemize=lambda _: []))
                with self.assertRaisesRegex(RuntimeError, 'not silently omit unknown words'):
                    kokoro_frontend_preflight(root, 'af_heart')
                (root / 'voices/af_heart.safetensors').unlink()
                with self.assertRaisesRegex(RuntimeError, 'snapshot-local af_heart'):
                    kokoro_frontend_preflight(root, 'af_heart')

    def test_public_passages_exclude_decorative_text_and_preserve_original_source(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'text.json'
            source = '“Wait,” she said.\n\nThen she read.'
            path.write_text(json.dumps({'passages': [{'id': 'prose', 'text': source}, {'id': 'decorative', 'text': '___ • ***'}]}))
            self.assertEqual(load_passages(path, []), [{'id': 'prose', 'text': source}])
            with self.assertRaisesRegex(ValueError, 'missing'):
                load_passages(path, ['decorative'])

    def test_stages_use_exact_short_sources_without_mutating_the_public_comparison(self):
        fixture = benchmark.DEFAULT_PASSAGES
        original = fixture.read_bytes()
        probe = stage_passages('probe', fixture, [])
        self.assertEqual([(row['id'], row['text']) for row in probe], [('ready-three-words', 'Ready to read.')])
        for stage in ('short', 'sustained'):
            self.assertEqual(stage_passages(stage, fixture, []), load_passages(fixture, []))
            self.assertEqual(len(stage_passages(stage, fixture, [])), 3)
        probe[0]['text'] = 'Changed by test'
        self.assertEqual(stage_passages('probe', fixture, [])[0]['text'], 'Ready to read.')
        for stage in ('probe', 'short', 'sustained'):
            with self.subTest(stage=stage), self.assertRaisesRegex(ValueError, 'fixed public probes'):
                stage_passages(stage, fixture, ['alice-ordinary-prose'])
        self.assertEqual(fixture.read_bytes(), original)

    def test_probe_cli_records_first_and_warm_fresh_requests_and_live_pcm_events(self):
        requests = []
        class Handler(QuietHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
                data = b'\x00\x00' + b'\xe8\x03' * 2399
                self.send_response(200)
                self.send_header('Content-Type', 'audio/pcm')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data); self.wfile.flush()
        script = Path(benchmark.__file__)
        with tempfile.TemporaryDirectory() as temp, serve(Handler) as endpoint:
            output = Path(temp) / 'probe'
            result = subprocess.run([sys.executable, str(script), '--runtime', 'http-pcm', '--stage', 'probe',
                                     '--model', 'fixture-only', '--voice', 'fixture', '--precision', 'pcm16',
                                     '--revision', 'a' * 40, '--repetitions', '1', '--max-requests', '2',
                                     '--max-wall-seconds', '5', '--request-timeout', '2', '--first-pcm-timeout', '1',
                                     '--endpoint', endpoint, '--output', str(output)], capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            report = json.loads((output / 'report.json').read_text())
            self.assertEqual([body['input'] for body in requests], ['Ready to read.', 'Ready to read.'])
            self.assertEqual([row['phase'] for row in report['requests']], ['first-observed-request', 'warm'])
            self.assertIsNone(report['passagesFileSha256'])
            self.assertTrue(report['passedSignalChecks'])
            for row in report['requests']:
                self.assertIsNone(row['sourceCompletionIndependentlyVerified'])
                self.assertIsNone(row['firstAlignedPcmReadySeconds'])
                self.assertIsNone(row['actualFirstAlignedAudiblePlaybackSeconds'])
                self.assertEqual(row['sourceText'], 'Ready to read.')
            events = [json.loads(line) for line in (output / 'events.jsonl').read_text().splitlines()]
            kinds = [event.get('event') for event in events if event.get('event')]
            self.assertEqual(kinds, ['runtime-load-start', 'runtime-load-ready'] +
                             ['request-start', 'pcm-first', 'request-audio-complete', 'request-finish'] * 2)
            self.assertTrue(all(events[index]['monotonicSeconds'] <= events[index + 1]['monotonicSeconds']
                                for index in range(len(events) - 1)))

    def test_headers_do_not_satisfy_first_pcm_deadline_and_no_late_wav_passes(self):
        class Handler(QuietHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers['Content-Length']))
                self.send_response(200)
                self.send_header('Content-Type', 'audio/pcm')
                self.send_header('Content-Length', '4')
                self.end_headers()
                time.sleep(.12)
                self.wfile.write(b'\xe8\x03' * 2); self.wfile.flush()
        script = Path(benchmark.__file__)
        with tempfile.TemporaryDirectory() as temp, serve(Handler) as endpoint:
            output = Path(temp) / 'late'
            result = subprocess.run([sys.executable, str(script), '--runtime', 'http-pcm', '--stage', 'probe',
                                     '--model', 'fixture-only', '--voice', 'fixture', '--precision', 'pcm16',
                                     '--revision', 'a' * 40, '--repetitions', '1', '--max-wall-seconds', '5',
                                     '--request-timeout', '1', '--first-pcm-timeout', '.03',
                                     '--endpoint', endpoint, '--output', str(output)], capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            report = json.loads((output / 'report.json').read_text())
            self.assertEqual(report['failed']['code'], 'FIRST_PCM_TIMEOUT')
            self.assertFalse(report.get('passedSignalChecks', False))
            self.assertEqual(list(output.glob('*.wav')), [])
            self.assertIsNone(report['actualFirstAudiblePlaybackSeconds'])
            events = [json.loads(line) for line in (output / 'events.jsonl').read_text().splitlines()]
            self.assertFalse(any(event.get('event') == 'request-finish' for event in events))

    def test_trickling_samples_cannot_evade_total_request_deadline(self):
        class Handler(QuietHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers['Content-Length']))
                self.send_response(200)
                self.send_header('Content-Type', 'audio/pcm')
                self.send_header('Content-Length', '100')
                self.end_headers()
                try:
                    for _ in range(50):
                        self.wfile.write(b'\xe8\x03'); self.wfile.flush()
                        time.sleep(.01)
                except (BrokenPipeError, ConnectionResetError):
                    pass
        script = Path(benchmark.__file__)
        with tempfile.TemporaryDirectory() as temp, serve(Handler) as endpoint:
            output = Path(temp) / 'trickle'
            result = subprocess.run([sys.executable, str(script), '--runtime', 'http-pcm', '--stage', 'probe',
                                     '--model', 'fixture-only', '--voice', 'fixture', '--precision', 'pcm16',
                                     '--revision', 'a' * 40, '--repetitions', '1', '--max-wall-seconds', '5',
                                     '--request-timeout', '.08', '--first-pcm-timeout', '.03',
                                     '--endpoint', endpoint, '--output', str(output)], capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            report = json.loads((output / 'report.json').read_text())
            self.assertEqual(report['failed']['code'], 'REQUEST_TIMEOUT')
            self.assertEqual(list(output.glob('*.wav')), [])
            self.assertFalse(report.get('passedSignalChecks', False))

    def test_completed_pcm_is_retained_when_separate_alignment_times_out(self):
        class Handler(QuietHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers['Content-Length']))
                if self.path == '/align':
                    time.sleep(.3)
                    return
                data = b'\xe8\x03' * 2400
                self.send_response(200)
                self.send_header('Content-Type', 'audio/pcm')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data); self.wfile.flush()
        script = Path(benchmark.__file__)
        with tempfile.TemporaryDirectory() as temp, serve(Handler) as endpoint:
            output = Path(temp) / 'alignment-timeout'
            result = subprocess.run([sys.executable, str(script), '--runtime', 'http-pcm', '--stage', 'probe',
                                     '--model', 'fixture-only', '--voice', 'fixture', '--precision', 'pcm16',
                                     '--revision', 'a' * 40, '--repetitions', '1', '--max-wall-seconds', '5',
                                     '--request-timeout', '.12', '--first-pcm-timeout', '.08',
                                     '--endpoint', endpoint, '--align-endpoint', endpoint, '--output', str(output)],
                                    capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            report = json.loads((output / 'report.json').read_text())
            pending = report['pendingRequest']
            self.assertEqual(pending['phase'], 'alignment')
            self.assertTrue(pending['completeWavRetained'])
            self.assertFalse(pending['alignmentValidated'])
            self.assertFalse(pending['actualAudiblePlayback'])
            self.assertIsNone(pending['sourceCompletionIndependentlyVerified'])
            retained = output / pending['wavFile']
            self.assertEqual(pcm_report(retained.read_bytes())['sha256'], pending['wavSha256'])
            self.assertEqual(report['requests'], [])
            self.assertIsNone(report['actualFirstAlignedAudiblePlaybackSeconds'])
            self.assertFalse(report.get('passedSignalChecks', False))

    def test_snapshot_check_rejects_unpinned_local_copy(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            (path / 'config.json').write_text('{}')
            with self.assertRaisesRegex(ValueError, 'does not match'):
                verify_snapshot(path, 'a' * 40)
            metadata = path / '.cache/huggingface/download/config.json.metadata'
            metadata.parent.mkdir(parents=True)
            metadata.write_text('a' * 40 + '\nfixture metadata')
            report = verify_snapshot(path, 'a' * 40)
            self.assertEqual(report['metadataRevision'], 'a' * 40)
            self.assertEqual(len(report['files']['config.json']['sha256']), 64)

    def test_snapshot_rejects_mixed_or_missing_per_asset_revision_metadata(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'config.json').write_text('{}')
            (root / 'model.safetensors').write_bytes(b'fixture weights, not a model')
            metadata = root / '.cache/huggingface/download'
            metadata.mkdir(parents=True)
            (metadata / 'config.json.metadata').write_text('a' * 40 + '\netag\n')
            weights = metadata / 'model.safetensors.metadata'
            for contents in (None, 'b' * 40 + '\netag\n'):
                if contents is not None:
                    weights.write_text(contents)
                with self.assertRaisesRegex(ValueError, 'missing or mismatched download revision'):
                    verify_snapshot(root, 'a' * 40)
            weights.write_text('a' * 40 + '\netag\n')
            self.assertEqual(verify_snapshot(root, 'a' * 40)['provenanceScope'], 'per-asset-local-download-metadata')
            (metadata / 'config.json.metadata').unlink()
            with self.assertRaisesRegex(ValueError, 'does not match'):
                verify_snapshot(root, 'a' * 40)

    def test_revision_named_snapshot_reports_hashes_without_authenticity_claim(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / ('a' * 40)
            root.mkdir()
            (root / 'config.json').write_text('{}')
            report = verify_snapshot(root, 'a' * 40)
            self.assertEqual(report['provenanceScope'], 'revision-named-snapshot-directory')
            self.assertFalse(report['hashesIndependentlyMatchedToHub'])

    def test_managed_benchmark_refuses_precision_or_revision_substitution(self):
        script = Path(__file__).resolve().parents[1] / 'benchmark.py'
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for option, value in (('--precision', 'int8'), ('--revision', 'a' * 40)):
                output = root / option.lstrip('-')
                result = subprocess.run([sys.executable, str(script), '--model', 'qwen3-0.6b',
                                         '--model-home', str(root / 'untouched-models'), option, value,
                                         '--output', str(output)], capture_output=True, text=True)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                report = json.loads((output / 'report.json').read_text())
                self.assertIn('does not match', report['failed']['message'])
                self.assertFalse((root / 'untouched-models').exists())

    def test_streamed_cli_keeps_pcm_alignment_and_actual_playback_distinct(self):
        requests = []
        class Handler(QuietHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                requests.append((self.path, body))
                if self.path == '/v1/audio/speech':
                    data = b'\x00\x00' + b'\xe8\x03' * 2399
                    self.send_response(200)
                    self.send_header('Content-Type', 'audio/pcm')
                    self.send_header('Content-Length', str(len(data)))
                    self.end_headers()
                    self.wfile.write(data[:2]); self.wfile.flush()
                    time.sleep(.01)
                    self.wfile.write(data[2:]); self.wfile.flush()
                else:
                    time.sleep(.01)
                    data = json.dumps({'sourceText': body['text'], 'timing': 'fixture-only',
                                       'timings': [{'start': 0, 'end': .1, 'charStart': 0, 'charEnd': 4}]}).encode()
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
        script = Path(__file__).resolve().parents[1] / 'benchmark.py'
        with tempfile.TemporaryDirectory() as temp, serve(Handler) as endpoint:
            root = Path(temp)
            passages = root / 'passages.json'
            passages.write_text(json.dumps([{'id': 'fixture', 'text': 'Wait.'}]))
            output = root / 'result'
            result = subprocess.run([sys.executable, str(script), '--runtime', 'http-pcm', '--model', 'fixture-only',
                                     '--voice', 'fixture', '--precision', 'pcm16', '--revision', 'a' * 40,
                                     '--passages', str(passages), '--repetitions', '2', '--warmup-repetitions', '1',
                                     '--sustained-seconds', '.06', '--max-wall-seconds', '5', '--max-requests', '30',
                                     '--endpoint', endpoint, '--align-endpoint', endpoint, '--output', str(output)],
                                    capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            report = json.loads((output / 'report.json').read_text())
            self.assertFalse(report['memoryMeasurement']['available'])
            self.assertIsNone(report['sampledProcessTreePeakRssBytes'])
            self.assertIsNone(report['actualPlaybackUnderflows'])
            self.assertIsNone(report['actualFirstAlignedAudiblePlaybackSeconds'])
            self.assertEqual(report['summaryByPhase']['warm']['requests'], 2)
            self.assertEqual(report['summaryByPhase']['warmup']['requests'], 1)
            self.assertIn('first-observed-request', report['summaryByPhase'])
            self.assertIn('sustained', report['summaryByPhase'])
            self.assertGreater(report['sustainedWholeLoopRealTimeFactor'], 0)
            for row in report['requests']:
                self.assertIsNone(row['actualFirstAudiblePlaybackSeconds'])
                self.assertLessEqual(row['firstPcmDeliverySeconds'], row['firstSignalDeliverySeconds'])
                self.assertLess(row['firstSignalDeliverySeconds'], row['firstAlignedPcmReadySeconds'])
                self.assertGreater(row['separateAlignmentSeconds'], 0)
                self.assertEqual(row['sourceText'], 'Wait.')
                self.assertTrue(row['timingCoverage']['completeLexicalCoverage'])
                self.assertEqual(row['alignmentMode'], 'separate-endpoint-after-generation')
            synthesized = [body for path, body in requests if path == '/v1/audio/speech']
            self.assertEqual(len(synthesized), len(report['requests']))
            self.assertTrue(all(body['input'] == 'Wait.' and body['model'] == 'fixture-only' for body in synthesized))

    def test_managed_first_pcm_is_after_base64_materialization_not_encoded_response(self):
        clock = [0.0]
        audio = pcm_wav(b'\xe8\x03' * 2400)
        real_decode = base64.b64decode
        def decode(value, **kwargs):
            result = real_decode(value, **kwargs)
            clock[0] += .15  # Controlled decoder cost; not a speech measurement.
            return result
        class Manager:
            def __init__(self, *_): pass
            def state(self, *_):
                return {'precision': 'bfloat16', 'revision': 'a' * 40, 'device': 'fixture', 'voice': 'fixture',
                        'synthesisIdentity': 'fixture', 'installed': True, 'ready': True, 'activeJob': None}
            def action(self, *_, **kwargs): return self.state()
            def narrate(self, body):
                return {'sourceText': body['text'], 'audioBase64': base64.b64encode(audio).decode(),
                        'timings': [{'start': 0, 'end': .1, 'charStart': 0, 'charEnd': 4}]}
            def close(self): pass
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            passages = root / 'passages.json'; passages.write_text(json.dumps([{'id': 'fixture', 'text': 'Wait.'}]))
            output = root / 'output'
            with patch('model_manager.ModelManager', Manager), patch('benchmark.base64.b64decode', side_effect=decode), \
                    patch('benchmark.time.monotonic', side_effect=lambda: clock[0]), \
                    patch.object(sys, 'argv', ['benchmark.py', '--output', str(output), '--passages', str(passages), '--repetitions', '1']), \
                    patch('sys.stdout', new_callable=io.StringIO):
                self.assertEqual(benchmark.main(), 0)
            report = json.loads((output / 'report.json').read_text())
            for row in report['requests']:
                self.assertAlmostEqual(row['firstPcmDeliverySeconds'], .15)
                self.assertEqual(row['result']['encodedResponseSeconds'], 0)

    def test_mac_runner_requires_real_target_and_preserves_explicit_other_device_label(self):
        expected = {'platform': 'darwin', 'machine': 'arm64', 'chip': 'Apple M1 Pro', 'memoryBytes': str(16 * 1024 ** 3)}
        require_target(expected)
        with self.assertRaisesRegex(RuntimeError, 'actual arm64 Mac'):
            require_target({**expected, 'platform': 'linux'})
        with self.assertRaisesRegex(RuntimeError, 'Expected the target'):
            require_target({**expected, 'chip': 'Apple M5'})
        require_target({**expected, 'chip': 'Apple M5'}, allow_other=True)

    def test_mac_runner_probes_actual_child_python_and_retains_native_prefix(self):
        path = '/native env/bin/python'
        native = PythonProbe(True, path, ('/usr/bin/arch', '-arm64', path), '3.12.16', 'arm64')
        with patch('benchmark_mac.probe_python', return_value=native) as probe:
            command, info = native_child_python(path)
            probe.assert_called_once_with(path)
            self.assertEqual(command, ['/usr/bin/arch', '-arm64', path])
            self.assertEqual(info['architecture'], 'arm64')
        intel = PythonProbe(False, '/Intel/python', ('/usr/bin/arch', '-arm64', '/Intel/python'), '3.12.16', 'x86_64', error='native arm64 required')
        with patch('benchmark_mac.probe_python', return_value=intel):
            with self.assertRaisesRegex(RuntimeError, 'native arm64.*No interpreter was substituted'):
                native_child_python('/Intel/python')

    def test_mac_budgets_stop_for_rss_swap_pressure_or_time_without_changing_model(self):
        baseline = {'swapUsedBytes': 0, 'pressureLevelRaw': '1'}
        self.assertEqual(swap_used_bytes('total = 1024.00M used = 1.50G free = 0.00M'), int(1.5 * 1024 ** 3))
        self.assertIsNone(swap_used_bytes({'unavailable': 'fixture'}))
        self.assertIsNone(budget_reason(1, 1024, baseline, baseline, 60, 8192, 256))
        self.assertEqual(budget_reason(60, 1024, baseline, baseline, 60, 8192, 256), 'wall-time-budget')
        self.assertEqual(budget_reason(1, 8193 * 1024 ** 2, baseline, baseline, 60, 8192, 256), 'sampled-process-tree-rss-budget')
        self.assertEqual(budget_reason(1, 1024, baseline, {**baseline, 'swapUsedBytes': 257 * 1024 ** 2}, 60, 8192, 256), 'system-swap-growth-budget')
        for pressure in ('2', '4'):
            self.assertEqual(budget_reason(1, 1024, baseline, {**baseline, 'pressureLevelRaw': pressure}, 60, 8192, 256), 'system-memory-pressure-warning-or-critical')

    def test_runner_does_not_adopt_an_existing_port_or_signal_its_parent(self):
        self.require_real_process_control()
        with serve(QuietHandler) as endpoint:
            with self.assertRaisesRegex(RuntimeError, 'already serving'):
                require_free_port(int(endpoint.rsplit(':', 1)[1]))
        process = start_owned([sys.executable, '-c', 'import time; time.sleep(30)'])
        try:
            stop_owned(process)
            self.assertIsNotNone(process.poll())
            stop_owned(process)  # Already exited; never signals a reused/unrelated group.
        finally:
            stop_owned(process)

    def test_owned_group_cleanup_retains_exited_leader_until_term_ignoring_descendants_stop(self):
        self.require_real_process_control()
        child_code = 'import signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); print("ready",flush=True); time.sleep(60)'
        sentinel = start_owned([sys.executable, '-c', 'import time; time.sleep(60)'])
        try:
            for exit_leader in (False, True):
                leader_code = ('import subprocess,sys,time; '
                               'child=subprocess.Popen([sys.executable,"-c",sys.argv[1]],stdout=subprocess.PIPE,text=True); '
                               'child.stdout.readline(); print(child.pid,flush=True); '
                               + ('sys.exit(0)' if exit_leader else 'time.sleep(60)'))
                leader = start_owned([sys.executable, '-c', leader_code, child_code], stdout=subprocess.PIPE, text=True)
                try:
                    descendant = int(leader.stdout.readline())
                    if exit_leader:
                        # Observe exit without reaping the leader: that original
                        # child pins its PID/group until descendant cleanup.
                        deadline = time.monotonic() + 3
                        while time.monotonic() < deadline:
                            row = next((row for row in observe_processes() if row.pid == leader.pid), None)
                            if row and row.state.startswith('Z'):
                                break
                            time.sleep(.025)
                        else:
                            self.fail('The fixture leader did not exit within its bounded wait.')
                    self.assertIn(descendant, live_group_members(leader.pid))
                    stop_owned(leader, grace_seconds=.1, kill_seconds=.5)
                    self.assertEqual(live_group_members(leader.pid), [])
                    self.assertIsNone(sentinel.poll())
                finally:
                    stop_owned(leader, grace_seconds=.1, kill_seconds=.5)
                    leader.stdout.close()
        finally:
            stop_owned(sentinel, grace_seconds=.1, kill_seconds=.5)


if __name__ == '__main__':
    unittest.main()
