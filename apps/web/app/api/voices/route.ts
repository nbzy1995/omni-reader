import { nativeCatalog, nativeConfiguration } from '../voice/native';

/** Public capabilities only. Credentials are read at request time and never returned. */
export async function GET(): Promise<Response> {
  const native = nativeConfiguration();
  if (native)
    return Response.json(
      { hosted: nativeCatalog(native) },
      { headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } },
    );
  const key = process.env.ELEVENLABS_API_KEY?.trim();
  const configuredVoice = process.env.ELEVENLABS_VOICE_ID?.trim();
  const voiceId = configuredVoice || 'JBFqnCBsd6RMkjVDRZzb';
  const validVoice = /^[A-Za-z0-9]{20,64}$/.test(voiceId);
  const label =
    (process.env.ELEVENLABS_VOICE_NAME || (configuredVoice ? 'Hosted narrator' : 'George'))
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim()
      .slice(0, 60) || 'Hosted narrator';
  return Response.json(
    {
      hosted: {
        provider: 'ElevenLabs',
        supportsWarmup: false,
        // Configured does not mean the account/key has passed a live synthesis test.
        available: Boolean(key && validVoice),
        models: [
          { id: 'eleven_flash_v2_5', label: 'ElevenLabs Flash v2.5' },
          { id: 'eleven_multilingual_v2', label: 'ElevenLabs Multilingual v2' },
        ],
        voices: validVoice ? [{ id: voiceId, label }] : [],
      },
    },
    { headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } },
  );
}
