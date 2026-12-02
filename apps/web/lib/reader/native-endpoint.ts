import type { PlayerSettings, VoiceMode } from './playback';

export const STANDALONE_NATIVE_ENDPOINT = 'http://127.0.0.1:8765';

/** The serve-only plugin declares this capability; the page port proves nothing. */
export function defaultNativeEndpoint(
  localBridge = import.meta.env?.CADENCE_LOCAL_BRIDGE === true,
) {
  return localBridge ? '/bridge' : STANDALONE_NATIVE_ENDPOINT;
}

export function restoreNativeEndpoint(value: unknown, fallback = defaultNativeEndpoint()): string {
  if (!value || typeof value !== 'object') return fallback;
  const stored = value as { endpoint?: unknown; nativeEndpoint?: unknown };
  if (typeof stored.nativeEndpoint === 'string') return stored.nativeEndpoint;
  // Legacy settings did not separately remember the native address. A saved
  // address, including an empty value, is a user preference; never auto-migrate it.
  if (typeof stored.endpoint === 'string' && stored.endpoint !== '/api/voice')
    return stored.endpoint;
  return fallback;
}

export function endpointsForMode(
  settings: Pick<PlayerSettings, 'mode' | 'endpoint' | 'nativeEndpoint'>,
  mode: VoiceMode,
) {
  const nativeEndpoint =
    settings.mode === 'bridge' ? settings.endpoint : restoreNativeEndpoint(settings);
  return {
    nativeEndpoint,
    endpoint:
      mode === 'hosted' ? '/api/voice' : mode === 'bridge' ? nativeEndpoint : settings.endpoint,
  };
}
