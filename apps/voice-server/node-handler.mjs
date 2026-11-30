import { Readable } from 'node:stream';
import { handle } from './handler.mjs';

/** Node Request/Response adapter for the standalone HTTP service. */
export default async function nodeHandler(req, res) {
  const abort = new AbortController();
  const disconnected = () => {
    if (!res.writableEnded) abort.abort(new DOMException('Disconnected', 'AbortError'));
  };
  req.once('aborted', disconnected);
  res.once('close', disconnected);
  try {
    const method = req.method || 'GET';
    const headers = new Headers();
    for (const [name, values] of Object.entries(req.headers)) {
      if (Array.isArray(values)) for (const value of values) headers.append(name, value);
      else if (values !== undefined) headers.set(name, values);
    }
    const request = new Request(new URL(req.url || '/', 'http://cadence.internal'), {
      method,
      headers,
      signal: abort.signal,
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: Readable.toWeb(req), duplex: 'half' }),
    });
    const result = await handle(request);
    if (abort.signal.aborted) return;
    res.writeHead(result.status, Object.fromEntries(result.headers));
    res.end(Buffer.from(await result.arrayBuffer()));
  } catch {
    if (!res.headersSent)
      res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    if (!res.writableEnded)
      res.end('{"detail":"The voice server could not read this request.","code":"REQUEST_FAILED"}');
  } finally {
    req.off('aborted', disconnected);
    res.off('close', disconnected);
  }
}
