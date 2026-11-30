import { GET as getVoices } from '../../voices/route';
import { nativeConfiguration, nativeHealth } from '../native';

export async function GET(request?: Request): Promise<Response> {
  if (nativeConfiguration()) return nativeHealth(request);
  const { hosted } = (await (await getVoices()).json()) as { hosted: { available: boolean } };
  return Response.json(
    {
      ok: hosted.available,
      available: hosted.available,
      service: 'Cadence hosted voice',
      provider: 'ElevenLabs',
      ...(hosted.available
        ? {}
        : {
            detail:
              'Hosted voice is not configured. The site owner must add a server-side ELEVENLABS_API_KEY and a valid voice configuration.',
          }),
    },
    {
      status: hosted.available ? 200 : 503,
      headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    },
  );
}
