const MAX_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 4;

class ArticleNetworkError extends Error {
  constructor(
    readonly code: 'ARTICLE_DNS_UNAVAILABLE' | 'ARTICLE_HOST_UNAVAILABLE',
    message: string,
  ) {
    super(message);
    this.name = 'ArticleNetworkError';
  }
}
async function fetchPublicResource(
  url: string,
  init: RequestInit,
  stage: 'dns' | 'article',
): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (init.signal?.aborted) throw error;
    if (stage === 'dns')
      throw new ArticleNetworkError(
        'ARTICLE_DNS_UNAVAILABLE',
        'The server could not verify the website’s public address. Try again later or paste the article text.',
      );
    throw new ArticleNetworkError(
      'ARTICLE_HOST_UNAVAILABLE',
      'The server could not connect to this website. Try another article or paste its text.',
    );
  }
}

function publicURL(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Enter a valid public article URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Only public HTTP or HTTPS article URLs are supported.');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  // Disallow literals and reserved/local hostnames. URL canonicalization resolves odd numeric IPv4 spellings.
  if (
    !host.includes('.') ||
    /^[\d.]+$/.test(host) ||
    host.includes(':') ||
    host.startsWith('[') ||
    /(?:^|\.)(?:localhost|local|internal|home|lan|test|invalid|example|onion)$/.test(host) ||
    /(?:^|\.)metadata\.google\.internal$/.test(host) ||
    (url.port && !['80', '443'].includes(url.port))
  )
    throw new Error('Only public website addresses on standard HTTP or HTTPS ports are supported.');
  url.hash = '';
  return url;
}
function privateAddress(address: string): boolean {
  const a = address.toLowerCase();
  if (a.includes(':'))
    return a === '::' || a === '::1' || /^(?:f[cd]|fe[89ab]|ff)/.test(a) || a.startsWith('::ffff:');
  const n = a.split('.').map(Number);
  if (n.length !== 4 || n.some((v) => !Number.isInteger(v) || v < 0 || v > 255)) return true;
  return (
    n[0] === 0 ||
    n[0] === 10 ||
    n[0] === 127 ||
    n[0] >= 224 ||
    (n[0] === 100 && n[1] >= 64 && n[1] <= 127) ||
    (n[0] === 169 && n[1] === 254) ||
    (n[0] === 172 && n[1] >= 16 && n[1] <= 31) ||
    (n[0] === 192 && (n[1] === 168 || (n[1] === 0 && (n[2] === 0 || n[2] === 2)))) ||
    (n[0] === 198 && (n[1] === 18 || n[1] === 19))
  );
}
async function verifyPublicHost(hostname: string, signal: AbortSignal): Promise<void> {
  // Check A and AAAA records, including CNAME-resolved answers, before every fetch/redirect.
  const answers = await Promise.all(
    ['A', 'AAAA'].map(async (type) => {
      const response = await fetchPublicResource(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`,
        { headers: { accept: 'application/dns-json' }, signal },
        'dns',
      );
      if (!response.ok)
        throw new Error('The article hostname could not be verified. Please try again.');
      const data = (await response.json()) as {
        Status?: number;
        Answer?: { type: number; data: string }[];
      };
      if (data.Status && data.Status !== 0)
        throw new Error('The article website could not be found.');
      return (data.Answer || []).filter((a) => a.type === 1 || a.type === 28).map((a) => a.data);
    }),
  );
  const records = answers.flat();
  if (!records.length || records.some(privateAddress))
    throw new Error('The article address does not resolve to a public website.');
}
export async function POST(request: Request): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const body = (await request.json()) as { url?: unknown };
    if (typeof body.url !== 'string' || body.url.length > 4096)
      return Response.json({ error: 'Enter a public article URL.' }, { status: 400 });
    let url = publicURL(body.url);
    for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
      await verifyPublicHost(url.hostname, controller.signal);
      const response = await fetchPublicResource(
        url.href,
        {
          redirect: 'manual',
          headers: {
            Accept: 'text/html,application/xhtml+xml',
            'User-Agent': 'CadenceReader/0.1 (user-requested article import)',
          },
          signal: controller.signal,
        },
        'article',
      );
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) throw new Error('The article returned an invalid redirect.');
        if (redirect === MAX_REDIRECTS) throw new Error('The article redirected too many times.');
        url = publicURL(new URL(location, url).href);
        continue;
      }
      if (!response.ok)
        throw new Error(
          `The website returned ${response.status}. It may block imports or require a login. You can save its text as a .txt file and open that instead.`,
        );
      const type = response.headers.get('content-type') || '';
      if (!/text\/html|application\/xhtml\+xml/i.test(type))
        throw new Error(
          'This URL does not return an HTML article. Download EPUBs or PDFs and open them as files.',
        );
      const length = Number(response.headers.get('content-length') || 0);
      if (length > MAX_BYTES) throw new Error('This article is too large to import (3 MB limit).');
      if (!response.body) throw new Error('The website returned no article content.');
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) {
          await reader.cancel();
          throw new Error('This article is too large to import (3 MB limit).');
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const charset = /charset\s*=\s*['"]?([^;\s'"]+)/i.exec(type)?.[1] || 'utf-8';
      let html: string;
      try {
        html = new TextDecoder(charset).decode(bytes);
      } catch {
        html = new TextDecoder().decode(bytes);
      }
      return Response.json(
        { html, url: url.href },
        { headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } },
      );
    }
    throw new Error('The article could not be fetched.');
  } catch (error) {
    const message = controller.signal.aborted
      ? 'The website took too long to respond. Try another article or import its saved text.'
      : error instanceof Error
        ? error.message
        : 'The article could not be imported.';
    return Response.json(
      { error: message, ...(error instanceof ArticleNetworkError ? { code: error.code } : {}) },
      { status: 422, headers: { 'Cache-Control': 'no-store' } },
    );
  } finally {
    clearTimeout(timeout);
  }
}
