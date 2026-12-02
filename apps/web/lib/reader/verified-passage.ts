import type { NarrationAudio, PassageFallback } from './types';

const SHA256 = /^[a-f0-9]{64}$/;

/** Metadata is an explicit lower-granularity contract, never substitute word timings. */
export function validPassageFallback(
  value: unknown,
  sourceLength?: number,
): value is PassageFallback {
  if (!value || typeof value !== 'object') return false;
  const fallback = value as PassageFallback;
  const proof = fallback.verification;
  return (
    fallback.reason === 'word-alignment-unavailable' &&
    fallback.granularity === 'passage' &&
    fallback.charStart === 0 &&
    Number.isSafeInteger(fallback.charEnd) &&
    fallback.charEnd > 0 &&
    (sourceLength === undefined || fallback.charEnd === sourceLength) &&
    !!proof &&
    proof.method === 'independent-unprompted-asr-lexical-agreement' &&
    proof.sourcePromptUsed === false &&
    proof.completeLexicalAgreement === true &&
    Number.isSafeInteger(proof.wordCount) &&
    proof.wordCount > 0 &&
    [proof.sourceSha256, proof.pcmFloat32Sha256, proof.audioSha256].every(
      (value) => typeof value === 'string' && SHA256.test(value),
    )
  );
}

export async function sha256(bytes: ArrayBuffer): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

/** Bind the independent verification to the unchanged source and the exact WAV. */
export async function validateVerifiedPassage(
  result: NarrationAudio,
  source?: string,
): Promise<void> {
  if (result.timing !== 'verified-passage') return;
  if (
    !Array.isArray(result.timings) ||
    result.timings.length ||
    !validPassageFallback(result.passageFallback, source?.length)
  )
    throw new Error(
      'Passage audio has no complete independent speech verification. Playback was stopped.',
    );
  const proof = result.passageFallback.verification;
  if (
    source !== undefined &&
    (await sha256(new TextEncoder().encode(source).buffer)) !== proof.sourceSha256
  )
    throw new Error(
      'Verified passage audio does not match the exact source. Playback was stopped.',
    );
  if ((await sha256(await result.audio.arrayBuffer())) !== proof.audioSha256)
    throw new Error(
      'Verified passage audio changed after speech verification. Playback was stopped.',
    );
}
