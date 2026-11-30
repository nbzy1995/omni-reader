"""Native synthesis implementation, imported only inside a managed model process."""
from __future__ import annotations
import base64
import io
import os
import re
from pathlib import Path
os.environ['ORT_DISABLE_TELEMETRY'] = '1'
os.environ['HF_HUB_DISABLE_TELEMETRY'] = '1'
import numpy as np
import soundfile as sf
MODELS: dict = {}

def torch_dtype(env_key: str, device: str):
    import torch
    default = 'bfloat16' if device == 'cpu' or device.startswith('cuda') else 'float32'
    name = os.getenv(env_key, default).lower()
    choices = {'bfloat16': torch.bfloat16, 'float32': torch.float32, 'float16': torch.float16}
    if name not in choices:
        raise ValueError(f'{env_key} must be bfloat16, float32, or float16.')
    return choices[name]


def utf16(text: str, offset: int) -> int:
    """JSON offsets refer to browser string indices, not Python code points."""
    return len(text[:offset].encode('utf-16-le')) // 2


def locate_token(source: str, token: str, cursor: int) -> tuple[int, int]:
    start = source.find(token, cursor)
    if start >= 0:
        # Do not silently skip source words if an engine changes its grapheme stream.
        if re.search(r'\w', source[cursor:start], re.UNICODE):
            raise ValueError(f'The model did not return timing for source text near character {cursor}.')
        return start, start + len(token)
    # Curly quotes are sometimes normalized by a tokenizer; align them only, never rewrite input.
    equivalents = str.maketrans({'‘': "'", '’': "'", '“': '"', '”': '"', '\u00a0': ' '})
    normalized_source = source.translate(equivalents)
    normalized_token = token.translate(equivalents)
    start = normalized_source.find(normalized_token, cursor)
    if start >= 0 and not re.search(r'\w', source[cursor:start], re.UNICODE):
        return start, start + len(token)
    raise ValueError(f'The model token {token!r} could not be aligned to the exact source at character {cursor}.')


def wav_result(audio: np.ndarray, rate: int, timings: list, model: str, timing: str, **metadata):
    stream = io.BytesIO()
    sf.write(stream, audio, rate, format='WAV', subtype='PCM_16')
    return {
        'audioBase64': base64.b64encode(stream.getvalue()).decode('ascii'),
        'mimeType': 'audio/wav', 'sampleRate': rate,
        'duration': len(audio) / rate, 'timings': timings,
        'model': model, 'timing': timing, **metadata,
    }


def get_kokoro(voice: str):
    if not re.fullmatch(r'[ab][fm]_[a-z]+', voice):
        raise ValueError('Use an English Kokoro voice ID such as af_heart, af_bella, am_michael, or bf_emma.')
    code = voice[0]
    key = 'kokoro-' + code
    if key not in MODELS:
        import torch
        torch.set_num_threads(int(os.getenv('CADENCE_TORCH_THREADS', '4')))
        # espeakng-loader bundles the library and data without a Homebrew dependency.
        try:
            import espeakng_loader
            from phonemizer.backend.espeak.wrapper import EspeakWrapper
            EspeakWrapper.set_library(espeakng_loader.get_library_path())
            os.environ['ESPEAK_DATA_PATH'] = str(espeakng_loader.get_data_path())
        except ImportError:
            pass
        from kokoro import KPipeline, KModel
        assets = Path(os.environ['CADENCE_KOKORO_MODEL_PATH'])
        shared = next((value.model for name, value in MODELS.items() if name.startswith('kokoro-')), None)
        if shared is None:
            shared = KModel(repo_id='hexgrad/Kokoro-82M', config=str(assets / 'config.json'),
                            model=str(assets / 'kokoro-v1_0.pth')).to(os.getenv('CADENCE_KOKORO_DEVICE', 'cpu')).eval()
        MODELS[key] = KPipeline(lang_code=code, repo_id='hexgrad/Kokoro-82M', model=shared,
                               device=os.getenv('CADENCE_KOKORO_DEVICE', 'cpu'))
        # Resolve only already-downloaded, pinned voices. No model/voice downloads
        # happen during playback, including when changing between English voices.
        from model_catalog import KOKORO_VOICES
        for voice_id in KOKORO_VOICES:
            if voice_id.startswith(code):
                MODELS[key].voices[voice_id] = torch.load(assets / 'voices' / f'{voice_id}.pt', weights_only=True)
    return MODELS[key]


def synthesize_kokoro(text: str, voice: str):
    pipeline = get_kokoro(voice)
    pieces: list[np.ndarray] = []
    timings = []
    elapsed = 0.0
    cursor = 0
    for result in pipeline(text, voice=voice, speed=1.0, split_pattern=None):
        if result.audio is None:
            continue
        chunk = result.audio.detach().cpu().numpy().reshape(-1)
        for token in result.tokens or []:
            if not token.text:
                continue
            start, end = locate_token(text, token.text, cursor)
            cursor = end
            start_ts, end_ts = getattr(token, 'start_ts', None), getattr(token, 'end_ts', None)
            if start_ts is None or end_ts is None:
                if re.search(r'\w', token.text):
                    raise ValueError(f'No model timing for {token.text!r}. Check the espeak fallback installation.')
                continue
            if re.search(r'\w', token.text):
                timings.append({'start': round(elapsed + max(0, float(start_ts)), 6), 'end': round(elapsed + float(end_ts), 6), 'charStart': utf16(text, start), 'charEnd': utf16(text, end)})
        pieces.append(chunk)
        elapsed += len(chunk) / 24000
    if not pieces:
        raise ValueError('The engine returned no audio for this text.')
    if re.search(r'\w', text[cursor:]):
        raise ValueError(f'Source text after character {cursor} was not timed; the result was rejected.')
    audio = np.concatenate(pieces)
    duration = len(audio) / 24000
    for item in timings:
        item['start'] = min(item['start'], duration)
        item['end'] = max(item['start'], min(item['end'], duration))
    return wav_result(audio, 24000, timings, 'kokoro', 'model', voice=voice, sourceText=text)


def get_qwen(model: str):
    import torch
    from qwen_tts import Qwen3TTSModel
    from huggingface_hub import snapshot_download
    sizes = {'qwen3-0.6b': '0.6B', 'qwen3-1.7b': '1.7B'}
    if model not in sizes:
        raise ValueError('Unknown Qwen model; no fallback was selected.')
    size = sizes[model]
    key = 'qwen3-' + size
    if key not in MODELS:
        torch.set_num_threads(int(os.getenv('CADENCE_TORCH_THREADS', '4')))
        device = os.getenv('CADENCE_QWEN_DEVICE', 'cuda:0' if torch.cuda.is_available() else 'cpu')
        model_path = os.environ['CADENCE_QWEN_MODEL_PATH']
        MODELS[key] = Qwen3TTSModel.from_pretrained(
            model_path, device_map=device,
            dtype=torch_dtype('CADENCE_QWEN_DTYPE', device),
            attn_implementation='sdpa',
        )
    return MODELS[key], size


def synthesize_qwen(text: str, model: str, voice: str, instruction: str, language: str, *, warmup: bool = False):
    import httpx
    engine, size = get_qwen(model)
    kwargs = {'text': text, 'language': language, 'speaker': voice or 'Ryan', 'max_new_tokens': 128 if warmup else 4096}
    if warmup:
        kwargs['do_sample'] = False
    if size == '1.7B' and instruction:
        kwargs['instruct'] = instruction
    waves, rate = engine.generate_custom_voice(**kwargs)
    result = wav_result(np.asarray(waves[0]), rate, [], model, 'none', voice=voice, sourceText=text)
    aligner = os.getenv('CADENCE_ALIGNER_URL')
    if aligner:
        with httpx.Client(timeout=600) as client:
            aligned = client.post(aligner.rstrip('/') + '/align', json={'text': text, 'audioBase64': result['audioBase64'], 'language': language})
            aligned.raise_for_status()
            payload = aligned.json()
        result['timings'] = payload['timings']
        result['timing'] = 'forced-alignment'
    else:
        result['warning'] = 'Qwen generated real audio, but no forced aligner is configured. Word synchronization is unavailable for this provider.'
    return result
