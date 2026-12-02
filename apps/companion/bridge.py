"""Lightweight loopback companion. Model compute lives in isolated child runtimes."""
from __future__ import annotations

from contextlib import asynccontextmanager
import os
import time

os.environ['ORT_DISABLE_TELEMETRY'] = '1'
os.environ['HF_HUB_DISABLE_TELEMETRY'] = '1'

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from model_manager import MANAGER, ManagerError
from diagnostics import runtime_facts

ALLOWED_ORIGINS = [value.strip() for value in os.getenv(
    'CADENCE_ALLOWED_ORIGINS',
    'http://localhost:3000,http://127.0.0.1:3000,http://localhost:5173,http://127.0.0.1:5173',
).split(',') if value.strip()]


@asynccontextmanager
async def lifespan(_app):
    yield
    MANAGER.close()


app = FastAPI(title='Cadence local speech', version='0.2.0', lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=ALLOWED_ORIGINS, allow_credentials=False,
                   allow_methods=['GET', 'POST'], allow_headers=['Content-Type', 'Authorization'])


@app.middleware('http')
async def require_allowed_origin(request: Request, call_next):
    origin = request.headers.get('origin')
    if origin and origin not in ALLOWED_ORIGINS:
        return JSONResponse({'detail': 'This reader origin is not allowed. Add its exact URL to CADENCE_ALLOWED_ORIGINS and restart the companion.'}, status_code=403)
    response = await call_next(request)
    if request.headers.get('access-control-request-private-network') == 'true' and origin in ALLOWED_ORIGINS:
        response.headers['Access-Control-Allow-Private-Network'] = 'true'
    response.headers['Cache-Control'] = 'no-store'
    return response


@app.exception_handler(ManagerError)
async def manager_error(_request: Request, exc: ManagerError):
    return JSONResponse({'detail': str(exc), 'error': exc.as_dict()},
                        status_code=exc.status, headers={'Retry-After': '1'} if exc.status == 429 else None)


class NarrateRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    text: str = Field(min_length=1, max_length=8000)
    model: str = 'kokoro'
    voice: str | None = Field(default=None, max_length=80)
    instruction: str = Field(default='', max_length=1000)
    language: str = Field(default='English', max_length=80)


class WarmupRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    model: str = 'kokoro'
    voice: str | None = Field(default=None, max_length=80)
    prime: bool = True


class ModelActionRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    voice: str | None = Field(default=None, max_length=80)
    precision: str | None = Field(default=None, max_length=24)
    jobId: str | None = Field(default=None, max_length=64)


@app.get('/health')
def health():
    return {'ok': True, 'service': 'Cadence local speech', 'version': '0.2.0',
            'allowedOrigins': ALLOWED_ORIGINS, 'modelManager': True,
            'managerVersion': 1, 'singleResidentModel': True, 'idleUnload': False,
            'environment': runtime_facts()}


@app.get('/v1/models')
def models():
    return MANAGER.catalog()


@app.get('/v1/models/{model_id}')
def model_state(model_id: str):
    return MANAGER.state(model_id)


@app.post('/v1/models/{model_id}/{action}')
def model_action(model_id: str, action: str, body: ModelActionRequest | None = None):
    options = body.model_dump(exclude_none=True) if body else {}
    result = MANAGER.action(model_id, action, **options)
    return JSONResponse(result, status_code=202 if result['state'] in ('installing', 'loading') else 200)


@app.post('/v1/warmup')
def warmup(body: WarmupRequest, response: Response = None):
    # Compatibility route: downloading is an explicit Install action, never a
    # side effect of Play. Both Load and Install always perform a real warmup.
    state = MANAGER.action(body.model, 'load', voice=body.voice)
    result = {'ok': True, 'ready': state['ready'], 'model': body.model,
              'voice': body.voice or state['voice'], 'primed': state['ready'],
              'state': state['state'], 'modelState': state}
    if response is not None and not state['ready']:
        response.status_code = 202
    return result


@app.post('/v1/narrate')
def narrate(body: NarrateRequest):
    if not body.text.strip():
        raise HTTPException(400, 'Select text that contains words.')
    began = time.monotonic()
    source = body.model_dump()
    if source['voice'] is None:
        source['voice'] = MANAGER.state(body.model)['voice']
    result = MANAGER.narrate(source)
    result['generationSeconds'] = round(time.monotonic() - began, 3)
    return result


if __name__ == '__main__':
    import uvicorn
    uvicorn.run(app, host='127.0.0.1', port=int(os.getenv('CADENCE_PORT', '8765')))
