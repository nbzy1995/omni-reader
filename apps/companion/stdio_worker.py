"""Development transport for the same real model manager; JSON lines, no socket."""
from concurrent.futures import ThreadPoolExecutor
import contextlib
import json
import signal
import sys
import threading

with contextlib.redirect_stdout(sys.stderr):
    from bridge import NarrateRequest, WarmupRequest, ModelActionRequest, health, models, narrate, warmup
    from model_manager import MANAGER

output_lock = threading.Lock()
OUTPUT = sys.stdout
slots = threading.BoundedSemaphore(8)
pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix='cadence-stdio')


def write(message):
    with output_lock:
        OUTPUT.write(json.dumps(message, ensure_ascii=False) + '\n')
        OUTPUT.flush()


def handle(request):
    try:
        operation = request.get('operation', 'narrate')
        body = request.get('body') or {}
        if operation == 'health':
            result = health()
        elif operation == 'models':
            result = models()
        elif operation == 'model-state':
            result = MANAGER.state(body['model'])
        elif operation == 'model-action':
            options = ModelActionRequest(**body.get('options', {})).model_dump(exclude_none=True)
            result = MANAGER.action(body['model'], body['action'], **options)
        elif operation == 'warmup':
            result = warmup(WarmupRequest(**body))
        elif operation == 'narrate':
            result = narrate(NarrateRequest(**body))
        else:
            raise ValueError('Unknown development bridge operation.')
        pending = result.get('state') in ('installing', 'loading') if isinstance(result, dict) else False
        write({'id': request['id'], 'result': result, 'status': 202 if pending else 200})
    except Exception as exc:
        write({'id': request.get('id'), 'error': str(getattr(exc, 'detail', exc)),
               'code': getattr(exc, 'code', 'BRIDGE_ERROR'), 'status': getattr(exc, 'status', getattr(exc, 'status_code', 422))})
    finally:
        slots.release()


def stop(_signum=None, _frame=None):
    MANAGER.close()
    raise SystemExit(0)


signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
try:
    for line in sys.stdin:
        request = None
        try:
            if len(line) > 100_000:
                raise ValueError('The development bridge request is too large.')
            request = json.loads(line)
            if not isinstance(request, dict) or 'id' not in request:
                raise ValueError('A request ID is required.')
            if not slots.acquire(blocking=False):
                write({'id': request['id'], 'error': 'The model manager is busy.', 'code': 'MODEL_BUSY', 'status': 429})
                continue
            pool.submit(handle, request)
        except Exception as exc:
            write({'id': request.get('id') if isinstance(request, dict) else None, 'error': str(exc), 'status': 400})
finally:
    MANAGER.close()
    pool.shutdown(wait=True, cancel_futures=True)
