import http from 'node:http';
import handler from './node-handler.mjs';

const port = Number(process.env.PORT || 8766);
const host = process.env.CADENCE_BIND_HOST || '127.0.0.1';
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error('PORT must be a valid TCP port.');
const server = http.createServer(handler);
server.requestTimeout = 60_000;
server.headersTimeout = 15_000;
server.listen(port, host, () => console.log(`Cadence native voice listening on ${host}:${port}`));
process.on('SIGTERM', () => server.close());
