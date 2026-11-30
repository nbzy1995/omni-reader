import assert from 'node:assert/strict';
import { POST } from '../app/api/article/route.ts';
const originalFetch = globalThis.fetch;
const results = [];
async function test(name, run) {
  try {
    await run();
    results.push({ name, pass: true });
  } catch (e) {
    results.push({ name, pass: false, error: String(e) });
  }
}
const request = (url) =>
  new Request('https://cadence.example/api/article', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
await test('Localhost, private numeric addresses, alternate numeric spellings and URL credentials are rejected', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw new Error('Unexpected network request');
  };
  for (const url of [
    'http://localhost/a',
    'http://127.0.0.1/a',
    'http://2130706433/a',
    'http://[::1]/a',
    'http://user:pass@example.com/',
    'https://example.com:8123/',
  ]) {
    const response = await POST(request(url));
    assert.equal(response.status, 422);
  }
  assert.equal(calls, 0);
});
await test('DNS answers resolving to private networks are rejected', async () => {
  globalThis.fetch = async () =>
    Response.json({ Status: 0, Answer: [{ type: 1, data: '10.1.2.3' }] });
  const response = await POST(request('https://news.example.org/article'));
  assert.equal(response.status, 422);
  assert.match((await response.json()).error, /public website/);
});
await test('A redirect cannot escape to localhost', async () => {
  globalThis.fetch = async (url) =>
    String(url).includes('dns-query')
      ? Response.json({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] })
      : new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } });
  const response = await POST(request('https://news.example.org/article'));
  assert.equal(response.status, 422);
});
await test('Public HTML returns exact fetched body and effective URL', async () => {
  const html = '<html><body><article><p>Exact words, unchanged.</p></article></body></html>';
  globalThis.fetch = async (url) =>
    String(url).includes('dns-query')
      ? Response.json({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] })
      : new Response(html, { headers: { 'content-type': 'text/html;charset=utf-8' } });
  const response = await POST(request('https://news.example.org/article#paragraph'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { html, url: 'https://news.example.org/article' });
});
await test('Public 192.0.66.161 address used by NASA is allowed, while private192.168 is rejected', async () => {
  globalThis.fetch = async (url) =>
    String(url).includes('dns-query')
      ? Response.json({ Status: 0, Answer: [{ type: 1, data: '192.0.66.161' }] })
      : new Response('<html><body>Public NASA host</body></html>', {
          headers: { 'content-type': 'text/html' },
        });
  assert.equal((await POST(request('https://science.nasa.gov/article'))).status, 200);
  globalThis.fetch = async () =>
    Response.json({ Status: 0, Answer: [{ type: 1, data: '192.168.1.5' }] });
  assert.equal((await POST(request('https://news.example.org/article'))).status, 422);
});
await test('Non-HTML and oversized responses report clear errors', async () => {
  globalThis.fetch = async (url) =>
    String(url).includes('dns-query')
      ? Response.json({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] })
      : new Response('pdf', { headers: { 'content-type': 'application/pdf' } });
  assert.equal((await POST(request('https://news.example.org/book.pdf'))).status, 422);
  globalThis.fetch = async (url) =>
    String(url).includes('dns-query')
      ? Response.json({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] })
      : new Response('big', {
          headers: { 'content-type': 'text/html', 'content-length': String(4 * 1024 * 1024) },
        });
  assert.equal((await POST(request('https://news.example.org/article'))).status, 422);
});
globalThis.fetch = originalFetch;
console.log(JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
if (results.some((r) => !r.pass)) process.exitCode = 1;
