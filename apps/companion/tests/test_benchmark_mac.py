"""Restricted-Mac observations replayed as fixtures, not Mac model benchmarks."""
import errno
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import benchmark_mac
import benchmark
from owned_process import ProcessControlError, ensure_process_control, start_owned, observe_processes


MEMORY = 16 * 1024 ** 3
TOTAL_LINE = 'The system has 17179869184 (1048576 pages with a page size of 16384).\nSystem-wide memory free percentage: 99%'
DENIED = {'unavailable': '[Errno 1] Operation not permitted'}
HARDWARE = {'SPHardwareDataType': [{'chip_type': 'Apple M1 Pro', 'physical_memory': '16 GB',
                                  'serial_number': 'PRIVATE-SERIAL', 'platform_UUID': 'PRIVATE-UUID',
                                  'provisioning_UDID': 'PRIVATE-UDID'}]}


def restricted_query(command, **_):
    if command[0] == '/usr/sbin/system_profiler':
        return json.dumps(HARDWARE)
    if command == ['/usr/bin/memory_pressure', '-Q']:
        return TOTAL_LINE
    return DENIED


class BenchmarkMacPreflightTests(unittest.TestCase):
    def hardware(self, query=restricted_query):
        with patch('benchmark_mac.sys.platform', 'darwin'), \
                patch('benchmark_mac.platform.machine', return_value='arm64'), \
                patch('benchmark_mac.platform.mac_ver', return_value=('fixture', (), '')), \
                patch('benchmark_mac.query', side_effect=query):
            return benchmark_mac.hardware()

    def test_denied_sysctl_uses_filtered_corroborated_hardware_identity(self):
        info = self.hardware()
        benchmark_mac.require_target(info)
        self.assertEqual(info['chip'], 'Apple M1 Pro')
        self.assertEqual(info['memoryBytes'], MEMORY)
        self.assertEqual(info['identitySources']['systemProfiler'], {'chip': 'Apple M1 Pro', 'memoryBytes': MEMORY})
        self.assertEqual(info['identitySources']['memoryPressureQuery']['memoryBytes'], MEMORY)
        for private in ('serial_number', 'PRIVATE-SERIAL', 'platform_UUID', 'PRIVATE-UUID', 'provisioning_UDID', 'PRIVATE-UDID'):
            self.assertNotIn(private, json.dumps(info))

    def test_available_sysctl_identity_needs_no_fallback(self):
        calls = []
        def query(command, **_):
            calls.append(command)
            return 'Apple M1 Pro' if command[-1] == 'machdep.cpu.brand_string' else str(MEMORY)
        info = self.hardware(query)
        benchmark_mac.require_target(info)
        self.assertEqual(len(calls), 2)
        self.assertNotIn('systemProfiler', info['identitySources'])

    def test_fallback_queries_only_hardware_and_keeps_fixed_quiet_memory_query(self):
        calls = []
        def query(command, **options):
            calls.append((command, options))
            return restricted_query(command, **options)
        self.hardware(query)
        profiler, quiet = calls[2:]
        self.assertEqual(profiler[0], ['/usr/sbin/system_profiler', 'SPHardwareDataType', '-json', '-detailLevel', 'mini', '-timeout', '5'])
        self.assertEqual(profiler[1]['timeout'], 8)
        self.assertEqual(quiet[0], ['/usr/bin/memory_pressure', '-Q'])

    def test_identity_disagreement_fails_even_with_other_device_opt_in(self):
        def query(command, **options):
            if command[-1] == 'hw.memsize':
                return str(32 * 1024 ** 3)
            return restricted_query(command, **options)
        info = self.hardware(query)
        self.assertEqual(info['memoryBytes'], 32 * 1024 ** 3)
        for allow_other in (False, True):
            with self.subTest(allow_other=allow_other), self.assertRaisesRegex(RuntimeError, 'HARDWARE_IDENTITY_CONFLICT'):
                benchmark_mac.require_target(info, allow_other)

    def test_memory_fallback_requires_exact_agreement_with_total_bytes(self):
        for reply in (DENIED, 'System-wide memory free percentage: 99%',
                      TOTAL_LINE.replace('17179869184', '34359738368').replace('1048576', '2097152')):
            def query(command, **options):
                return reply if command[0] == '/usr/bin/memory_pressure' else restricted_query(command, **options)
            info = self.hardware(query)
            with self.subTest(reply=reply):
                self.assertIsNone(info['memoryBytes'])
                with self.assertRaisesRegex(RuntimeError, 'HARDWARE_IDENTITY_(UNAVAILABLE|CONFLICT)'):
                    benchmark_mac.require_target(info)

    def test_malformed_or_denied_profiler_never_publishes_raw_private_fields(self):
        for reply in (DENIED, '{PRIVATE-SERIAL', 'null', '[]', json.dumps({'SPHardwareDataType': []}),
                      json.dumps({'SPHardwareDataType': HARDWARE['SPHardwareDataType'] * 2})):
            def query(command, **options):
                return reply if command[0] == '/usr/sbin/system_profiler' else restricted_query(command, **options)
            info = self.hardware(query)
            with self.subTest(reply=reply):
                self.assertIsNone(info['chip'])
                self.assertNotIn('PRIVATE-SERIAL', json.dumps(info))
                with self.assertRaisesRegex(RuntimeError, 'HARDWARE_IDENTITY_UNAVAILABLE'):
                    benchmark_mac.require_target(info, allow_other=True)

    def test_identity_memory_parsers_reject_rounded_invalid_or_inconsistent_counts(self):
        self.assertEqual(benchmark_mac.profiler_memory_bytes('16 GB'), MEMORY)
        self.assertEqual(benchmark_mac.profiler_memory_bytes('16.0 GiB'), MEMORY)
        self.assertEqual(benchmark_mac.pressure_total_bytes(TOTAL_LINE), MEMORY)
        self.assertEqual(benchmark_mac.pressure_total_bytes(TOTAL_LINE.replace(' (', ' bytes (')), MEMORY)
        for value in ('0 GB', '-16 GB', 'nan GB', '16', '16 GB available', None):
            self.assertIsNone(benchmark_mac.profiler_memory_bytes(value))
        for value in ('0', '-1', '16.0', '', None, True):
            self.assertIsNone(benchmark_mac.positive_bytes(value))
        for value in (TOTAL_LINE.replace('1048576', '1048575'), TOTAL_LINE + '\n' + TOTAL_LINE, 'System-wide memory free percentage: 99%', None):
            self.assertIsNone(benchmark_mac.pressure_total_bytes(value))
        for value in ('used = -1M', 'used = NaNM', 'used = 1.2.3M', DENIED):
            self.assertIsNone(benchmark_mac.swap_used_bytes(value))

    def test_denied_ps_is_specific_and_does_not_become_zero_swap_or_rss(self):
        initial = {'pressureLevelRaw': DENIED, 'swapUsedBytes': None}
        with patch('benchmark_mac.ensure_process_control', side_effect=PermissionError(errno.EPERM, 'ps operation not permitted')), \
                patch('benchmark_mac.observe_processes') as observe:
            result = benchmark_mac.measurement_preflight(initial)
        self.assertFalse(result['ready'])
        self.assertFalse(result['processControlReady'])
        self.assertIsNone(result['runnerRssBytes'])
        self.assertEqual([issue['code'] for issue in result['issues']],
                         ['SYSTEM_PRESSURE_UNAVAILABLE', 'SYSTEM_SWAP_UNAVAILABLE', 'PROCESS_OBSERVATION_UNAVAILABLE'])
        self.assertIn('Operation not permitted'.lower(), result['issues'][-1]['message'].lower())
        observe.assert_not_called()

    def test_hardware_success_does_not_start_any_arm_with_denied_measurement_probes(self):
        info = self.hardware()
        initial = {'available': True, 'pressureLevelRaw': DENIED, 'swapUsage': DENIED, 'swapUsedBytes': None}
        for arm in benchmark_mac.ARMS:
            with self.subTest(arm=arm), tempfile.TemporaryDirectory() as temp:
                output = Path(temp) / 'evidence'
                argv = ['benchmark_mac.py', '--arm', arm, '--model-path', str(Path(temp) / 'not-read'), '--output', str(output)]
                with patch.object(sys, 'argv', argv), patch('benchmark_mac.hardware', return_value=info), \
                        patch('benchmark_mac.mac_state', return_value=initial), \
                        patch('benchmark_mac.ensure_process_control', side_effect=PermissionError(errno.EPERM, 'ps operation not permitted')), \
                        patch('benchmark_mac.start_owned') as start, \
                        patch('benchmark_mac.native_child_python') as python, \
                        patch('benchmark_mac.verify_snapshot') as verify, \
                        patch('sys.stdout', new_callable=io.StringIO):
                    self.assertEqual(benchmark_mac.main(), 1)
                report = json.loads((output / 'runner-report.json').read_text())
                self.assertTrue(report['preflight']['identityReady'])
                self.assertFalse(report['preflight']['measurement']['ready'])
                self.assertIn('MEASUREMENT_PREFLIGHT_FAILED', report['failed']['message'])
                self.assertNotIn('Expected the target', report['failed']['message'])
                self.assertIsNone(report['watchdogProcessTreePeakRssBytes'])
                self.assertEqual(report['watchdogRssSamples'], 0)
                self.assertIsNone(report['actualFirstAudiblePlaybackSeconds'])
                self.assertIsNone(report['actualPlaybackUnderflows'])
                start.assert_not_called(); python.assert_not_called(); verify.assert_not_called()

    def test_denied_ps_alone_blocks_heavy_start_even_when_system_measurements_exist(self):
        initial = {'pressureLevelRaw': '1', 'swapUsedBytes': 0}
        with patch('benchmark_mac.ensure_process_control', side_effect=PermissionError(errno.EPERM, 'ps operation not permitted')):
            result = benchmark_mac.measurement_preflight(initial)
        self.assertFalse(result['ready'])
        self.assertEqual(len(result['issues']), 1)
        self.assertEqual(result['issues'][0]['code'], 'PROCESS_OBSERVATION_UNAVAILABLE')

    def test_process_control_without_positive_observed_rss_does_not_pass(self):
        initial = {'pressureLevelRaw': '1', 'swapUsedBytes': 0}
        for rows in ([], [SimpleNamespace(pid=os.getpid(), state='S', rss_kib=0)],
                     [SimpleNamespace(pid=os.getpid(), state='Z', rss_kib=4096)]):
            with self.subTest(rows=rows), patch('benchmark_mac.ensure_process_control'), \
                    patch('benchmark_mac.observe_processes', return_value=rows):
                result = benchmark_mac.measurement_preflight(initial)
            self.assertTrue(result['processControlReady'])
            self.assertFalse(result['ready'])
            self.assertIsNone(result['runnerRssBytes'])

    def test_available_observations_pass_but_warning_or_critical_prevents_start(self):
        with patch('benchmark_mac.ensure_process_control'), \
                patch('benchmark_mac.observe_processes', return_value=[SimpleNamespace(pid=os.getpid(), state='S', rss_kib=4096)]):
            result = benchmark_mac.measurement_preflight({'pressureLevelRaw': '1', 'swapUsedBytes': 0})
            self.assertTrue(result['ready'])
            self.assertEqual(result['runnerRssBytes'], 4 * 1024 ** 2)
            for level in ('2', '4'):
                result = benchmark_mac.measurement_preflight({'pressureLevelRaw': level, 'swapUsedBytes': 0})
                self.assertFalse(result['ready'])
                self.assertEqual([issue['code'] for issue in result['issues']], ['SYSTEM_PRESSURE_NOT_NORMAL'])

    def test_preflight_only_passes_without_model_path_and_never_launches_inference(self):
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / 'evidence'
            with patch.object(sys, 'argv', ['benchmark_mac.py', '--arm', 'mlx-qwen', '--preflight-only', '--output', str(output)]), \
                    patch('benchmark_mac.hardware', return_value=self.hardware()), \
                    patch('benchmark_mac.mac_state', return_value={'pressureLevelRaw': '1', 'swapUsedBytes': 0}), \
                    patch('benchmark_mac.ensure_process_control'), \
                    patch('benchmark_mac.observe_processes', return_value=[SimpleNamespace(pid=os.getpid(), state='S', rss_kib=4096)]), \
                    patch('benchmark_mac.start_owned') as start, \
                    patch('benchmark_mac.native_child_python') as python, \
                    patch('benchmark_mac.verify_snapshot') as verify, \
                    patch('sys.stdout', new_callable=io.StringIO) as stdout:
                self.assertEqual(benchmark_mac.main(), 0)
            report = json.loads((output / 'runner-report.json').read_text())
            status = json.loads(stdout.getvalue())
            self.assertTrue(status['preflightReady'])
            self.assertTrue(status['identityReady'])
            self.assertTrue(status['measurementReady'])
            self.assertTrue(report['preflightOnly'])
            self.assertFalse(report['completed'])
            self.assertFalse(report['inferenceStartAttempted'])
            self.assertIsNone(report['watchdogProcessTreePeakRssBytes'])
            start.assert_not_called(); python.assert_not_called(); verify.assert_not_called()

    def test_preflight_only_blocked_report_distinguishes_identity_and_missing_measurements(self):
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / 'evidence'
            with patch.object(sys, 'argv', ['benchmark_mac.py', '--arm', 'mlx-qwen', '--preflight-only', '--output', str(output)]), \
                    patch('benchmark_mac.hardware', return_value=self.hardware()), \
                    patch('benchmark_mac.mac_state', return_value={'pressureLevelRaw': DENIED, 'swapUsedBytes': None}), \
                    patch('benchmark_mac.ensure_process_control', side_effect=PermissionError(errno.EPERM, 'ps operation not permitted')), \
                    patch('benchmark_mac.start_owned') as start, \
                    patch('benchmark_mac.verify_snapshot') as verify, \
                    patch('sys.stdout', new_callable=io.StringIO) as stdout:
                self.assertEqual(benchmark_mac.main(), 1)
            report = json.loads((output / 'runner-report.json').read_text())
            status = json.loads(stdout.getvalue())
            self.assertTrue(status['identityReady'])
            self.assertFalse(status['measurementReady'])
            self.assertFalse(status['preflightReady'])
            self.assertEqual(report['failed']['code'], 'MEASUREMENT_PREFLIGHT_FAILED')
            self.assertFalse(report['inferenceStartAttempted'])
            self.assertFalse(report['completed'])
            start.assert_not_called(); verify.assert_not_called()

    def test_actual_benchmark_still_requires_explicit_model_path(self):
        with tempfile.TemporaryDirectory() as temp, \
                patch.object(sys, 'argv', ['benchmark_mac.py', '--arm', 'mlx-qwen', '--output', str(Path(temp) / 'not-created')]), \
                patch('sys.stderr', new_callable=io.StringIO) as stderr:
            with self.assertRaises(SystemExit) as error:
                benchmark_mac.main()
            self.assertEqual(error.exception.code, 2)
            self.assertIn('--model-path is required', stderr.getvalue())
            self.assertFalse((Path(temp) / 'not-created').exists())


class StagedMacBenchmarkTests(unittest.TestCase):
    """Controlled orchestration/PCM fixtures, never target-Mac speech evidence."""
    def report(self, stage='probe'):
        model = 'mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-bf16'
        revision, precision = benchmark_mac.MODEL_PINS[model]
        return {'schema': 2, 'stage': stage, 'arm': 'mlx-qwen', 'modelSnapshot': model,
                'modelRevision': revision, 'precision': precision, 'voice': 'Ryan',
                'runtimeRevision': benchmark_mac.MLX_REVISION, 'speed': 1,
                'hardware': {'platform': 'darwin', 'machine': 'arm64', 'chip': 'Apple M1 Pro',
                             'memoryBytes': MEMORY, 'osVersion': 'fixture-only'},
                'generationSettings': {'seed': 0, 'streamingIntervalSeconds': 2,
                                       'initialCodecChunkFrames': 5, 'alignmentRequested': False,
                                       'alignmentEndpointSha256': None},
                'sourceHashes': benchmark_mac.comparison_source_hashes(),
                'snapshot': {'files': {'config.json': {'sha256': 'fixture-only'}}},
                'completed': True, 'preflightReady': True, 'cleanupVerified': True}

    def write_probe(self, root, runner=None):
        runner = runner or self.report()
        output = root / 'inference'
        output.mkdir(parents=True)
        audio = benchmark.pcm_wav(b'\xe8\x03' * 2400, 24000)
        signal = benchmark.pcm_report(audio)
        rows = []
        for phase in ('first-request-after-load', 'warm'):
            source = 'Ready to read.'
            row = {'phase': phase, 'id': 'ready-three-words', 'repetition': 1,
                   'sourceText': source, 'sourceSha256': hashlib.sha256(source.encode()).hexdigest(),
                   'acceptedForThroughput': True, 'pcm': signal,
                   'actualFirstAudiblePlaybackSeconds': None,
                   'sourceCompletionIndependentlyVerified': None}
            stem = f'{phase}-ready-three-words-1'
            (output / (stem + '.wav')).write_bytes(audio)
            (output / (stem + '.json')).write_text(json.dumps(row))
            rows.append(row)
        inference = {'runPlan': {'stage': 'probe'}, 'requests': rows, 'passedSignalChecks': True,
                     'runtime': 'mlx', 'model': runner['modelSnapshot'], 'speed': 1,
                     'sourcePassages': benchmark.PROBE_PASSAGES,
                     'passagesSha256': hashlib.sha256(json.dumps(benchmark.PROBE_PASSAGES, sort_keys=True, ensure_ascii=False).encode()).hexdigest(),
                     'python': '3.12.16', 'machine': 'arm64', 'runtimeEnvironmentVersions': {'fixture': '1'},
                     'benchmarkSha256': runner['sourceHashes']['benchmark.py'],
                     **{key: runner[key] for key in ('runtimeRevision', 'modelRevision', 'precision', 'voice')}}
        (output / 'report.json').write_text(json.dumps(inference))
        runner['inferenceEvidence'] = benchmark_mac.retain_inference_evidence(root, runner)
        (root / 'runner-report.json').write_text(json.dumps(runner))
        return runner

    def test_completed_probe_unlocks_only_same_arm_short_measurement_and_preserves_unverified_speech(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            previous = self.write_probe(root)
            gate = benchmark_mac.validate_previous_stage(root / 'runner-report.json', self.report('short'))
            self.assertEqual(gate['expectedStage'], 'probe')
            self.assertTrue(gate['measurementGateOnly'])
            self.assertFalse(gate['speechAcceptanceEstablished'])
            self.assertFalse(previous['inferenceEvidence']['speechAcceptanceEstablished'])
            self.assertEqual(len(previous['inferenceEvidence']['files']), 5)

    def test_missing_failed_wrong_stage_or_cleanup_unverified_report_cannot_unlock_sustained(self):
        current = self.report('sustained')
        with self.assertRaisesRegex(RuntimeError, 'STAGE_EVIDENCE_REQUIRED'):
            benchmark_mac.validate_previous_stage(None, current)
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            original = self.write_probe(root)
            for change in ({}, {'stage': 'short', 'completed': False}, {'stage': 'short', 'cleanupVerified': False},
                           {'stage': 'short', 'failed': {'message': 'fixture failure'}},
                           {'stage': 'short', 'stoppedForBudget': 'first-pcm-time-budget'}):
                with self.subTest(change=change):
                    (root / 'runner-report.json').write_text(json.dumps({**original, **change}))
                    with self.assertRaisesRegex(RuntimeError, 'STAGE_EVIDENCE_INVALID'):
                        benchmark_mac.validate_previous_stage(root / 'runner-report.json', current)

    def test_previous_stage_rejects_different_voice_precision_runtime_settings_hardware_or_source(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            self.write_probe(root)
            for field, value in (('arm', 'sglang-qwen'), ('voice', 'Alice'), ('precision', 'int8'),
                                 ('runtimeRevision', 'a' * 40), ('sourceHashes', {}),
                                 ('generationSettings', {'seed': 1}), ('hardware', {'chip': 'Apple M5'})):
                current = self.report('short')
                current[field] = value
                with self.subTest(field=field), self.assertRaisesRegex(RuntimeError, 'STAGE_EVIDENCE_INVALID'):
                    benchmark_mac.validate_previous_stage(root / 'runner-report.json', current)

    def test_modified_or_missing_retained_wav_cannot_unlock_next_stage(self):
        for changed in ('changed', 'missing'):
            with self.subTest(changed=changed), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                self.write_probe(root)
                wav = root / 'inference/warm-ready-three-words-1.wav'
                if changed == 'changed':
                    wav.write_bytes(b'changed fixture')
                else:
                    wav.unlink()
                with self.assertRaisesRegex(RuntimeError, 'STAGE_EVIDENCE_INVALID'):
                    benchmark_mac.validate_previous_stage(root / 'runner-report.json', self.report('short'))

    def test_exit_zero_without_valid_retained_source_and_pcm_does_not_pass_stage(self):
        for damage in ('no_signal', 'source_hash', 'wave_hash', 'missing_request', 'wrong_runtime'):
            with self.subTest(damage=damage), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                runner = self.write_probe(root)
                path = root / 'inference/report.json'
                report = json.loads(path.read_text())
                if damage == 'no_signal':
                    report['requests'][0]['pcm']['firstSignalSourceOffsetSeconds'] = None
                elif damage == 'source_hash':
                    report['requests'][0]['sourceSha256'] = 'wrong'
                elif damage == 'wave_hash':
                    report['requests'][0]['pcm']['sha256'] = 'wrong'
                elif damage == 'missing_request':
                    report['requests'].pop()
                else:
                    report['runtimeRevision'] = 'wrong'
                path.write_text(json.dumps(report))
                with self.assertRaises(RuntimeError):
                    benchmark_mac.retain_inference_evidence(root, runner)

    def test_short_without_completed_probe_fails_before_model_reads_and_child_launch(self):
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / 'new'
            argv = ['benchmark_mac.py', '--arm', 'mlx-qwen', '--stage', 'short', '--model-path', 'not-read', '--output', str(output)]
            with patch.object(sys, 'argv', argv), patch('benchmark_mac.hardware', return_value=self.report()['hardware']), \
                    patch('benchmark_mac.mac_state', return_value={'pressureLevelRaw': '1', 'swapUsedBytes': 0}), \
                    patch('benchmark_mac.measurement_preflight', return_value={'ready': True, 'runnerRssBytes': 4096}), \
                    patch('benchmark_mac.start_owned') as start, patch('benchmark_mac.verify_snapshot') as verify, \
                    patch('sys.stdout', new_callable=io.StringIO):
                self.assertEqual(benchmark_mac.main(), 1)
            report = json.loads((output / 'runner-report.json').read_text())
            self.assertEqual(report['failed']['code'], 'STAGE_EVIDENCE_REQUIRED')
            self.assertFalse(report['inferenceStartAttempted'])
            start.assert_not_called(); verify.assert_not_called()

    def test_staged_cli_refuses_unbounded_or_implicitly_expanded_probe(self):
        for options in (['--repetitions', '2'], ['--sustained-seconds', '30'], ['--first-pcm-timeout', '0'],
                        ['--request-timeout', 'nan'], ['--wall-seconds', 'inf'], ['--max-new-tokens', '0'],
                        ['--first-pcm-timeout', '31', '--request-timeout', '30']):
            with self.subTest(options=options), tempfile.TemporaryDirectory() as temp:
                output = Path(temp) / 'not-created'
                with patch.object(sys, 'argv', ['benchmark_mac.py', '--arm', 'mlx-qwen', '--model-path', 'fixture', '--output', str(output), *options]), \
                        patch('sys.stderr', new_callable=io.StringIO), self.assertRaises(SystemExit) as failure:
                    benchmark_mac.main()
                self.assertEqual(failure.exception.code, 2)
                self.assertFalse(output.exists())

    def test_default_probe_is_two_requests_with_short_hard_limits_legacy_preserves_prior_plan(self):
        for stage in (None, 'legacy'):
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as temp:
                output = Path(temp) / 'result'
                argv = ['benchmark_mac.py', '--arm', 'mlx-qwen', '--preflight-only', '--output', str(output)]
                if stage:
                    argv += ['--stage', stage]
                with patch.object(sys, 'argv', argv), patch('benchmark_mac.hardware', return_value=self.report()['hardware']), \
                        patch('benchmark_mac.mac_state', return_value={'pressureLevelRaw': '1', 'swapUsedBytes': 0}), \
                        patch('benchmark_mac.measurement_preflight', return_value={'ready': True, 'runnerRssBytes': 4096}), \
                        patch('sys.stdout', new_callable=io.StringIO):
                    self.assertEqual(benchmark_mac.main(), 0)
                report = json.loads((output / 'runner-report.json').read_text())
                self.assertEqual(report['stage'], stage or 'probe')
                self.assertFalse(report['speechAcceptanceEstablished'])
                self.assertFalse(report['inferenceStartAttempted'])
                plan = report['stagePlan']
                if stage == 'legacy':
                    self.assertEqual((plan['wallSeconds'], plan['maxNewTokens'], plan['sustainedSeconds']), (600, 512, 30))
                else:
                    self.assertEqual((plan['maxRequests'], plan['wallSeconds'], plan['requestSeconds'], plan['firstPcmSeconds']), (2, 90, 30, 10))
                    self.assertEqual((plan['audioSeconds'], plan['maxNewTokens'], plan['sustainedSeconds']), (8, 128, 0))

    def test_watchdog_handles_split_json_and_separate_pcm_alignment_deadlines(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'events.jsonl'
            watcher = benchmark_mac.EventWatchdog(path, 100, benchmark_mac.STAGES['probe'])
            path.write_text(json.dumps({'event': 'runtime-load-ready', 'monotonicSeconds': 101}) + '\n' + '{"event":')
            self.assertIsNone(watcher.observe(102))
            with path.open('a') as stream:
                stream.write('"request-start", "monotonicSeconds": 102}\n')
                stream.write(json.dumps({'event': 'pcm-first', 'monotonicSeconds': 104}) + '\n')
                stream.write(json.dumps({'event': 'alignment-start', 'monotonicSeconds': 105}) + '\n')
            self.assertIsNone(watcher.observe(120))
            self.assertEqual(watcher.observe(132), 'alignment-request-time-budget')
            self.assertTrue(watcher.first_pcm)

    def test_watchdog_rejects_late_pcm_even_if_request_finishes_before_next_poll(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'events.jsonl'
            watcher = benchmark_mac.EventWatchdog(path, 100, benchmark_mac.STAGES['probe'])
            events = [('runtime-load-ready', 101), ('request-start', 102), ('pcm-first', 112.1), ('request-finish', 113)]
            path.write_text(''.join(json.dumps({'event': name, 'monotonicSeconds': at}) + '\n' for name, at in events))
            self.assertEqual(watcher.observe(113.1), 'first-pcm-time-budget')

    def test_watchdog_cannot_accept_no_load_event_or_nonmonotonic_clock(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'events.jsonl'
            watcher = benchmark_mac.EventWatchdog(path, 100, benchmark_mac.STAGES['probe'])
            self.assertEqual(watcher.observe(145), 'runtime-load-time-budget')
            path.write_text(json.dumps({'event': 'runtime-load-ready', 'monotonicSeconds': 99}) + '\n')
            with self.assertRaisesRegex(RuntimeError, 'nonmonotonic'):
                benchmark_mac.EventWatchdog(path, 100, benchmark_mac.STAGES['probe']).observe(102)

    def test_watchdog_captures_clock_after_reading_concurrently_flushed_milestones(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'events.jsonl'
            path.write_text(json.dumps({'event': 'runtime-load-ready', 'monotonicSeconds': 101.025}) + '\n')
            watcher = benchmark_mac.EventWatchdog(path, 100, benchmark_mac.STAGES['probe'], clock=lambda: 101.03)
            # A caller timestamp of 101, captured before a delayed read, would
            # incorrectly reject the event as more than 10 ms in the future.
            self.assertIsNone(watcher.observe())
            self.assertTrue(watcher.load_ready)

    def test_self_consistent_alternate_text_or_duplicate_phase_cannot_pass_stage(self):
        for altered in ('text', 'phase'):
            with self.subTest(altered=altered), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                runner = self.write_probe(root)
                path = root / 'inference/report.json'
                inference = json.loads(path.read_text())
                if altered == 'text':
                    for row in inference['requests']:
                        row['sourceText'] = 'Other valid source.'
                        row['sourceSha256'] = hashlib.sha256(row['sourceText'].encode()).hexdigest()
                    inference['sourcePassages'][0]['text'] = 'Other valid source.'
                    inference['passagesSha256'] = hashlib.sha256(json.dumps(inference['sourcePassages'], sort_keys=True, ensure_ascii=False).encode()).hexdigest()
                else:
                    inference['requests'][1]['phase'] = 'first-request-after-load'
                path.write_text(json.dumps(inference))
                with self.assertRaisesRegex(RuntimeError, 'canonical|staged source order'):
                    benchmark_mac.retain_inference_evidence(root, runner)

    def test_changed_actual_python_or_runtime_dependencies_invalidates_next_stage_acceptance(self):
        for field, value in (('python', '3.12.99'), ('runtimeEnvironmentVersions', {'fixture': '2'}),
                             ('lockedPythonEnvironment', {'requirementsSha256': 'changed'})):
            with self.subTest(field=field), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                runner = self.write_probe(root)
                runner['previousStage'] = {'runtimeEnvironment': runner['inferenceEvidence']['runtimeEnvironment']}
                path = root / 'inference/report.json'
                inference = json.loads(path.read_text())
                inference[field] = value
                path.write_text(json.dumps(inference))
                with self.assertRaisesRegex(RuntimeError, 'STAGE_ENVIRONMENT_CHANGED'):
                    benchmark_mac.retain_inference_evidence(root, runner)

    def test_blocked_real_owned_child_is_stopped_and_reaped_at_first_pcm_deadline(self):
        try:
            ensure_process_control()
        except ProcessControlError as exc:
            self.skipTest('Actual process ownership is unavailable: ' + exc.code + '. Denied-observation tests still run.')
        owned = []
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / 'new'
            script = """import json, pathlib, sys, time
path = pathlib.Path(sys.argv[1]); path.mkdir()
(path / 'report.json').write_text(json.dumps({'pendingRequest': {'sourceText': 'Ready to read.', 'firstPcmObserved': False}, 'requests': []}))
with (path / 'events.jsonl').open('w') as out:
    for name in ('runtime-load-ready', 'request-start'):
        out.write(json.dumps({'event': name, 'monotonicSeconds': time.monotonic()}) + '\\n'); out.flush()
    time.sleep(20)
"""
            def spawn(_command, **options):
                process = start_owned([sys.executable, '-u', '-c', script, str(output / 'inference')], **options)
                owned.append(process)
                return process
            argv = ['benchmark_mac.py', '--arm', 'mlx-qwen', '--model-path', 'fixture', '--first-pcm-timeout', '.35',
                    '--request-timeout', '3', '--wall-seconds', '10', '--output', str(output)]
            began = time.monotonic()
            with patch.object(sys, 'argv', argv), patch('benchmark_mac.hardware', return_value=self.report()['hardware']), \
                    patch('benchmark_mac.mac_state', return_value={'pressureLevelRaw': '1', 'swapUsedBytes': 0}), \
                    patch('benchmark_mac.verify_snapshot', return_value={'files': {}}), \
                    patch('benchmark_mac.native_child_python', return_value=([sys.executable], {'fixture': True})), \
                    patch('benchmark_mac.start_owned', side_effect=spawn), patch('sys.stdout', new_callable=io.StringIO):
                self.assertEqual(benchmark_mac.main(), 1)
            report = json.loads((output / 'runner-report.json').read_text())
            self.assertEqual(report['stoppedForBudget'], 'first-pcm-time-budget')
            self.assertFalse(report['completed'])
            self.assertTrue(report['cleanupVerified'])
            self.assertTrue(report['watchdogProgress']['requestPending'])
            self.assertFalse(report['watchdogProgress']['currentRequestFirstPcmObserved'])
            self.assertEqual(report['inferenceStatus']['pendingRequest']['sourceText'], 'Ready to read.')
            self.assertEqual(report['inferenceStatus']['retainedWavCount'], 0)
            self.assertLess(time.monotonic() - began, 8)
            self.assertEqual(len(owned), 1)
            self.assertIsNotNone(owned[0].returncode)
            self.assertNotIn(owned[0].pid, [row.pid for row in observe_processes()])

    def test_real_child_milestones_and_retained_pcm_contract_complete_only_after_reaping(self):
        try:
            ensure_process_control()
        except ProcessControlError as exc:
            self.skipTest('Actual process ownership is unavailable: ' + exc.code + '. Denied-observation tests still run.')
        owned, commands = [], []
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            template, output = root / 'synthetic-pcm-template', root / 'new'
            self.write_probe(template)
            script = """import json, pathlib, shutil, sys, time
path = pathlib.Path(sys.argv[1]); shutil.copytree(pathlib.Path(sys.argv[2]) / 'inference', path)
with (path / 'events.jsonl').open('w') as out:
    def emit(name):
        out.write(json.dumps({'event': name, 'monotonicSeconds': time.monotonic()}) + '\\n'); out.flush()
    emit('runtime-load-ready')
    for _ in range(2):
        emit('request-start'); emit('pcm-first'); emit('request-finish')
"""
            def spawn(command, **options):
                commands.append(command)
                process = start_owned([sys.executable, '-u', '-c', script, str(output / 'inference'), str(template)], **options)
                owned.append(process)
                return process
            argv = ['benchmark_mac.py', '--arm', 'mlx-qwen', '--model-path', 'fixture', '--output', str(output)]
            with patch.object(sys, 'argv', argv), patch('benchmark_mac.hardware', return_value=self.report()['hardware']), \
                    patch('benchmark_mac.mac_state', return_value={'pressureLevelRaw': '1', 'swapUsedBytes': 0}), \
                    patch('benchmark_mac.verify_snapshot', return_value=self.report()['snapshot']), \
                    patch('benchmark_mac.native_child_python', return_value=([sys.executable], {'fixture': True})), \
                    patch('benchmark_mac.start_owned', side_effect=spawn), patch('sys.stdout', new_callable=io.StringIO):
                self.assertEqual(benchmark_mac.main(), 0)
            report = json.loads((output / 'runner-report.json').read_text())
            self.assertTrue(report['completed'])
            self.assertTrue(report['cleanupVerified'])
            self.assertFalse(report['speechAcceptanceEstablished'])
            self.assertIsNone(report['actualFirstAudiblePlaybackSeconds'])
            self.assertEqual(owned[0].returncode, 0)
            self.assertNotIn(owned[0].pid, [row.pid for row in observe_processes()])
            self.assertEqual(commands[0][commands[0].index('--stage') + 1], 'probe')
            self.assertEqual(commands[0][commands[0].index('--max-requests') + 1], '2')
            self.assertEqual(commands[0][commands[0].index('--max-new-tokens') + 1], '128')
            gate = benchmark_mac.validate_previous_stage(output / 'runner-report.json', self.report('short'))
            self.assertTrue(gate['measurementGateOnly'])
            self.assertFalse(gate['speechAcceptanceEstablished'])

    def test_nonzero_child_preserves_structured_failure_or_specific_exit_diagnosis(self):
        class ObservedMemoryFixture:
            peak_bytes, samples, errors = 4096, 1, []
            @property
            def last_sample_at(self): return time.monotonic()
            def __enter__(self): return self
            def __exit__(self, *_): pass
        for structured in (True, False):
            with self.subTest(structured=structured), tempfile.TemporaryDirectory() as temp:
                output = Path(temp) / 'new'
                def spawn(_command, **_options):
                    if structured:
                        (output / 'inference').mkdir()
                        failure = {'type': 'BenchmarkLimitError', 'code': 'PINNED_DEPENDENCY_MISMATCH',
                                   'message': 'Controlled dependency mismatch; no model loaded.', 'phase': 'dependency'}
                        (output / 'inference/report.json').write_text(json.dumps({'failed': failure, 'requests': []}))
                    return SimpleNamespace(returncode=1, poll=lambda: 1)
                argv = ['benchmark_mac.py', '--arm', 'mlx-qwen', '--model-path', 'fixture', '--output', str(output)]
                with patch.object(sys, 'argv', argv), patch('benchmark_mac.hardware', return_value=self.report()['hardware']), \
                        patch('benchmark_mac.mac_state', return_value={'pressureLevelRaw': '1', 'swapUsedBytes': 0}), \
                        patch('benchmark_mac.measurement_preflight', return_value={'ready': True, 'runnerRssBytes': 4096}), \
                        patch('benchmark_mac.MemorySampler', return_value=ObservedMemoryFixture()), \
                        patch('benchmark_mac.verify_snapshot', return_value=self.report()['snapshot']), \
                        patch('benchmark_mac.native_child_python', return_value=([sys.executable], {'fixture': True})), \
                        patch('benchmark_mac.start_owned', side_effect=spawn), patch('benchmark_mac.stop_owned'), \
                        patch('sys.stdout', new_callable=io.StringIO):
                    self.assertEqual(benchmark_mac.main(), 1)
                report = json.loads((output / 'runner-report.json').read_text())
                self.assertFalse(report['completed'])
                self.assertEqual(report['failed']['childExitCode'], 1)
                self.assertEqual(report['failed']['code'], 'PINNED_DEPENDENCY_MISMATCH' if structured else 'BENCHMARK_CHILD_FAILED')
                if structured:
                    self.assertEqual(report['failed']['phase'], 'dependency')
                    self.assertEqual(report['inferenceStatus']['retainedWavCount'], 0)


if __name__ == '__main__':
    unittest.main()
