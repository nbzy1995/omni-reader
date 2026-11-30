"""Optional Qwen forced-alignment worker. Install in a SEPARATE virtual environment."""
from __future__ import annotations
import base64
import io
import os
import re
import threading
os.environ['ORT_DISABLE_TELEMETRY'] = '1'
os.environ['HF_HUB_DISABLE_TELEMETRY'] = '1'
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

app = FastAPI(title='Cadence Qwen forced aligner')
LOCK = threading.Lock()
MODEL = None

class AlignRequest(BaseModel):
    text: str = Field(min_length=1, max_length=8000)
    audioBase64: str = Field(max_length=40_000_000)
    language: str = 'English'


def utf16(text, offset):
    return len(text[:offset].encode('utf-16-le')) // 2


def source_timings(text, words):
    """Map aligner words to original source; reject missing or changed lexical text."""
    timings = []
    cursor = 0
    normalized = text.translate(str.maketrans({'’': "'", '‘': "'", '“': '"', '”': '"'})).lower()
    for item in words:
        word = item.text if hasattr(item, 'text') else item['text']
        start_time = item.start_time if hasattr(item, 'start_time') else item['start_time']
        end_time = item.end_time if hasattr(item, 'end_time') else item['end_time']
        needle = word.translate(str.maketrans({'’': "'", '‘': "'", '“': '"', '”': '"'})).lower().strip()
        if not needle or not re.search(r'\w', needle):
            continue
        start = normalized.find(needle, cursor)
        if start < 0 or re.search(r'\w', normalized[cursor:start]):
            raise ValueError('Aligner text could not be mapped to the exact source. No estimated timing was substituted.')
        end = start + len(needle)
        timings.append({'start': float(start_time), 'end': float(end_time), 'charStart': utf16(text, start), 'charEnd': utf16(text, end)})
        cursor = end
    if re.search(r'\w', normalized[cursor:]):
        raise ValueError('The forced aligner did not cover the complete source text.')
    return timings


@app.get('/health')
def health():
    return {'ok': True, 'service': 'Cadence Qwen forced aligner'}


@app.post('/align')
def align(body: AlignRequest):
    global MODEL
    import numpy as np
    import soundfile as sf
    import torch
    from qwen_asr import Qwen3ForcedAligner
    from huggingface_hub import snapshot_download
    try:
        with LOCK:
            if MODEL is None:
                device = os.getenv('CADENCE_ALIGNER_DEVICE', 'cuda:0' if torch.cuda.is_available() else 'cpu')
                torch.set_num_threads(int(os.getenv('CADENCE_TORCH_THREADS', '4')))
                dtype_name = os.getenv('CADENCE_ALIGNER_DTYPE', 'bfloat16' if device == 'cpu' or device.startswith('cuda') else 'float32').lower()
                dtypes = {'bfloat16': torch.bfloat16, 'float32': torch.float32, 'float16': torch.float16}
                if dtype_name not in dtypes:
                    raise ValueError('CADENCE_ALIGNER_DTYPE must be bfloat16, float32, or float16.')
                model_path = os.getenv('CADENCE_ALIGNER_MODEL_PATH') or snapshot_download('Qwen/Qwen3-ForcedAligner-0.6B', allow_patterns=['*.json', '*.txt', '*.safetensors'], local_files_only=os.getenv('HF_HUB_OFFLINE') == '1')
                MODEL = Qwen3ForcedAligner.from_pretrained(model_path, dtype=dtypes[dtype_name], device_map=device)
            audio, rate = sf.read(io.BytesIO(base64.b64decode(body.audioBase64)))
            if audio.ndim > 1:
                audio = audio.mean(axis=1)
            result = MODEL.align(audio=(np.asarray(audio), rate), text=body.text, language=body.language)
            # Qwen's official usage returns a list of per-input alignment objects.
            first = result[0]
            words = first.items if hasattr(first, 'items') and not isinstance(first, dict) else first
            if isinstance(words, dict):
                words = words.get('items', words.get('words', []))
            return {'timings': source_timings(body.text, words), 'timing': 'forced-alignment'}
    except Exception as exc:
        raise HTTPException(422, f'{type(exc).__name__}: {exc}') from exc


if __name__ == '__main__':
    import uvicorn
    uvicorn.run(app, host='127.0.0.1', port=int(os.getenv('CADENCE_ALIGNER_PORT', '8766')))
