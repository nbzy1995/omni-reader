/** Development-only transport for the real native manager. Never deployed. */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const companionRoot = fileURLToPath(new URL('../../companion/', import.meta.url));
import type { Plugin } from 'vite';

type Operation = 'health' | 'models' | 'model-state' | 'model-action' | 'warmup' | 'narrate';
type Reply = { result: unknown; status: number };
type BridgeError = Error & { status?: number; code?: string };
const executeFile = promisify(execFile);
type BootstrapCommand = { command: string[]; python: string };

/** Same read-only selection policy as the launcher; this route never installs or migrates. */
export async function resolveCompanionPython(
  directory = companionRoot,
  env: NodeJS.ProcessEnv = process.env,
  execute = executeFile,
): Promise<BootstrapCommand> {
  try {
    const result = await execute(
      '/bin/bash',
      [resolve(directory, 'start-mac.command'), '--resolve-json'],
      {
        cwd: directory,
        env,
        timeout: 30_000,
        maxBuffer: 128 * 1024,
      },
    );
    const data = JSON.parse(String(result.stdout));
    if (
      !data.interpreter?.valid ||
      typeof data.python !== 'string' ||
      !Array.isArray(data.command) ||
      !data.command.every((part: unknown) => typeof part === 'string') ||
      data.command.at(-1) !== data.python ||
      !(
        data.command.length === 1 ||
        (data.command.length === 3 &&
          data.command[0] === '/usr/bin/arch' &&
          data.command[1] === '-arm64')
      )
    )
      throw new Error('The companion bootstrap returned an invalid interpreter command.');
    return { command: data.command, python: data.python };
  } catch (error) {
    const detail =
      error && typeof error === 'object' && 'stderr' in error ? String(error.stderr).trim() : '';
    throw Object.assign(
      new Error(detail || (error instanceof Error ? error.message : String(error))),
      {
        status: 503,
        code: 'BOOTSTRAP_UNAVAILABLE',
      },
    );
  }
}

export function localSpeechBridge(): Plugin {
  let worker: ChildProcessWithoutNullStreams | null = null;
  let starting: Promise<ChildProcessWithoutNullStreams> | null = null;
  let closed = false;
  let output = '';
  let nextId = 1;
  const pending = new Map<
    number,
    {
      resolve: (reply: Reply) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const failAll = (message: string) => {
    for (const task of pending.values()) {
      clearTimeout(task.timer);
      task.reject(new Error(message));
    }
    pending.clear();
  };
  async function start() {
    if (closed) throw new Error('The development server stopped.');
    if (worker) return worker;
    if (starting) return starting;
    starting = launch();
    try {
      return await starting;
    } finally {
      starting = null;
    }
  }
  async function launch() {
    const selected = await resolveCompanionPython();
    if (closed) throw new Error('The development server stopped.');
    output = '';
    const [executable, ...prefix] = selected.command;
    const child = spawn(
      executable,
      [...prefix, '-E', '-s', '-B', '-u', resolve(companionRoot, 'stdio_worker.py')],
      {
        cwd: companionRoot,
        env: {
          ...process.env,
          CADENCE_PYTHON: selected.python,
          PYTHONUNBUFFERED: '1',
          PYTHONDONTWRITEBYTECODE: '1',
          ORT_DISABLE_TELEMETRY: '1',
          HF_HUB_DISABLE_TELEMETRY: '1',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    worker = child;
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      let end: number;
      while ((end = output.indexOf('\n')) !== -1) {
        const line = output.slice(0, end);
        output = output.slice(end + 1);
        try {
          const data = JSON.parse(line);
          const task = pending.get(data.id);
          if (!task) continue;
          clearTimeout(task.timer);
          pending.delete(data.id);
          if (data.error)
            task.reject(
              Object.assign(new Error(String(data.error)), {
                status: Number(data.status) || 503,
                code: data.code,
              }),
            );
          else task.resolve({ result: data.result, status: Number(data.status) || 200 });
        } catch {
          /* Only complete protocol lines are responses. */
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      process.stderr.write(`[Cadence companion] ${chunk.toString()}`);
    });
    child.on('error', (error) => {
      if (worker === child) {
        worker = null;
        failAll(error.message);
      }
    });
    child.on('exit', (code) => {
      if (worker === child) {
        worker = null;
        failAll(`The native companion exited (${code}).`);
      }
    });
    return child;
  }
  async function invoke(body: unknown, operation: Operation): Promise<Reply> {
    const child = await start();
    return new Promise((resolveReply, reject) => {
      if (pending.size >= 8) {
        reject(
          Object.assign(new Error('The native model manager is busy.'), {
            status: 429,
            code: 'MODEL_BUSY',
          }),
        );
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            'The native operation exceeded its ten-minute response limit. Check the selected model state.',
          ),
        );
      }, 600_000);
      pending.set(id, { resolve: resolveReply, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, body, operation })}\n`);
    });
  }
  function close() {
    closed = true;
    const child = worker;
    worker = null;
    child?.kill('SIGTERM');
    failAll('The development server stopped.');
  }
  return {
    name: 'cadence-local-speech-bridge',
    apply: 'serve',
    config() {
      return { define: { 'import.meta.env.CADENCE_LOCAL_BRIDGE': 'true' } };
    },
    configureServer(server) {
      server.httpServer?.once('close', close);
      server.middlewares.use('/bridge', async (request, response, next) => {
        const path = (request.url || '').split('?')[0];
        const managed = /^\/v1\/models\/([^/]+)(?:\/(install|load|unload|remove|cancel))?$/.exec(
          path,
        );
        if (!managed && !['/health', '/v1/models', '/v1/narrate', '/v1/warmup'].includes(path)) {
          next();
          return;
        }
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.setHeader('Cache-Control', 'no-store');
        try {
          // This proxy has the same exact-origin rule as the loopback HTTP bridge.
          const origin = request.headers.origin;
          const hosts = [request.headers.host, request.headers['x-forwarded-host']].flatMap(
            (value) =>
              typeof value === 'string' ? value.split(',').map((host) => host.trim()) : [],
          );
          const allowedOrigin =
            !origin ||
            hosts.some((host) => origin === `http://${host}` || origin === `https://${host}`);
          if (!allowedOrigin) {
            response.statusCode = 403;
            response.end(
              JSON.stringify({
                detail: 'Use the same reader origin for this development companion.',
              }),
            );
            return;
          }
          const readOnly =
            path === '/health' || path === '/v1/models' || Boolean(managed && !managed[2]);
          if (request.method !== (readOnly ? 'GET' : 'POST')) {
            response.statusCode = 405;
            response.end(JSON.stringify({ detail: readOnly ? 'GET required.' : 'POST required.' }));
            return;
          }
          let body: Record<string, unknown> = {};
          if (!readOnly) {
            let input = '';
            for await (const chunk of request) {
              input += chunk.toString();
              if (input.length > 100_000) {
                response.statusCode = 413;
                response.end(JSON.stringify({ detail: 'Speech request is too large.' }));
                return;
              }
            }
            body = input ? JSON.parse(input) : {};
          }
          let operation: Operation;
          if (managed) {
            operation = managed[2] ? 'model-action' : 'model-state';
            body = {
              model: decodeURIComponent(managed[1]),
              ...(managed[2] ? { action: managed[2], options: body } : {}),
            };
          } else {
            operation =
              path === '/health'
                ? 'health'
                : path === '/v1/models'
                  ? 'models'
                  : path === '/v1/warmup'
                    ? 'warmup'
                    : 'narrate';
          }
          const reply = await invoke(body, operation);
          response.statusCode = reply.status;
          response.end(JSON.stringify(reply.result));
        } catch (error) {
          const failure = error as BridgeError;
          response.statusCode = failure.status || 503;
          if (response.statusCode === 429) response.setHeader('Retry-After', '1');
          const message = failure instanceof Error ? failure.message : String(error);
          response.end(
            JSON.stringify({
              detail: message,
              error: { code: failure.code || 'BRIDGE_UNAVAILABLE', message },
            }),
          );
        }
      });
    },
    closeBundle: close,
  };
}
