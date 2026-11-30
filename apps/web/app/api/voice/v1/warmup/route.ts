import { nativeConfiguration, proxyNativeVoice } from '../../native';

export async function POST(request: Request): Promise<Response> {
  if (nativeConfiguration()) return proxyNativeVoice(request, 'warmup');
  return Response.json(
    {
      code: 'VOICE_WARMUP_UNAVAILABLE',
      detail: 'The configured hosted provider does not support model warmup.',
    },
    { status: 503, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } },
  );
}
