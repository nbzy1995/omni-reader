"""Fixed native model identities. HTTP requests cannot supply repositories or commands."""
from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class ModelSpec:
    id: str
    name: str
    repository: str
    revision: str
    requirements: str
    voices: tuple[str, ...]
    precision: str
    device: str
    timing: str

    @property
    def default_voice(self) -> str:
        return self.voices[0]


ALIGNER_REPOSITORY = 'Qwen/Qwen3-ForcedAligner-0.6B'
ALIGNER_REVISION = 'c7cbfc2048c462b0d63a45797104fc9db3ad62b7'
VERIFIER_REPOSITORY = 'openai/whisper-base.en'
VERIFIER_REVISION = '911407f4214e0e1d82085af863093ec0b66f9cd6'
VERIFIER_WEIGHTS_SHA256 = 'd4dd5542fd6a1d35639e21384238f3bfe6c557c849d392b5905d33ee29e71db5'
MANAGER_SCHEMA = 1
QWEN_VOICES = ('Ryan', 'Aiden', 'Vivian', 'Serena', 'Uncle_Fu', 'Dylan', 'Eric', 'Ono_Anna', 'Sohee')
KOKORO_VOICES = ('af_heart', 'af_bella', 'af_nicole', 'am_michael', 'am_fenrir', 'bf_emma', 'bm_george')


def model_specs() -> dict[str, ModelSpec]:
    # These are explicit companion-owner settings, never request parameters. An
    # unsupported choice fails; it never selects another dtype/device/model.
    qwen_precision = os.getenv('CADENCE_QWEN_DTYPE', 'bfloat16').lower()
    qwen_device = os.getenv('CADENCE_QWEN_DEVICE', 'cpu')
    return {
        'kokoro': ModelSpec(
            'kokoro', 'Kokoro 82M · native float32', 'hexgrad/Kokoro-82M',
            'f3ff3571791e39611d31c381e3a41a3af07b4987', 'requirements-kokoro.txt',
            KOKORO_VOICES, 'float32', os.getenv('CADENCE_KOKORO_DEVICE', 'cpu'), 'model',
        ),
        'qwen3-0.6b': ModelSpec(
            'qwen3-0.6b', 'Qwen3-TTS 0.6B · native', 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
            '85e237c12c027371202489a0ec509ded67b5e4b5', 'requirements-qwen.txt',
            QWEN_VOICES, qwen_precision, qwen_device, 'forced-alignment',
        ),
        'qwen3-1.7b': ModelSpec(
            'qwen3-1.7b', 'Qwen3-TTS 1.7B · native', 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
            '0c0e3051f131929182e2c023b9537f8b1c68adfe', 'requirements-qwen.txt',
            QWEN_VOICES, qwen_precision, qwen_device, 'forced-alignment',
        ),
    }


def selected_spec(model_id: str) -> ModelSpec:
    try:
        return model_specs()[model_id]
    except KeyError as exc:
        raise ValueError('Unknown model. Use kokoro, qwen3-0.6b, or qwen3-1.7b.') from exc
