import type { WordTiming } from './types';

export class AudioIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AudioIntegrityError';
  }
}

export interface PcmProbe {
  frames: number;
  channels: number;
  sampleRate: number;
  sample(frame: number, channel: number): number;
}
export interface PcmEvidence {
  frames: number;
  sampleRate: number;
  channels: number;
  duration: number;
  peak: number;
  rms: number;
  nonFiniteSamples: number;
  firstSignal?: number;
  lastSignal?: number;
  /** Low-energy spans are diagnostic candidates, not proof of omitted speech. */
  quietSpans: { start: number; end: number }[];
  /** Timed lexical source ranges with exactly zero PCM samples in every channel. */
  silentTimings: { charStart: number; charEnd: number; start: number; end: number }[];
}

/** Scan supplied PCM. This never estimates timing, changes samples, or recognizes speech. */
export function inspectPcm(
  probe: PcmProbe,
  sourceText = '',
  timings: WordTiming[] = [],
): PcmEvidence {
  const { frames, channels, sampleRate } = probe;
  if (
    !Number.isSafeInteger(frames) ||
    frames <= 0 ||
    !Number.isSafeInteger(channels) ||
    channels <= 0 ||
    !Number.isFinite(sampleRate) ||
    sampleRate <= 0
  )
    throw new Error('The voice returned invalid PCM audio.');
  let peak = 0,
    sum = 0,
    nonFiniteSamples = 0;
  let firstSignal: number | undefined, lastSignal: number | undefined;
  let quietStart = 0;
  const quietSpans: PcmEvidence['quietSpans'] = [];
  const minimumQuietFrames = Math.ceil(0.25 * sampleRate);
  for (let frame = 0; frame < frames; frame++) {
    let magnitude = 0;
    for (let channel = 0; channel < channels; channel++) {
      const sample = probe.sample(frame, channel);
      if (!Number.isFinite(sample)) {
        nonFiniteSamples++;
        continue;
      }
      const absolute = Math.abs(sample);
      peak = Math.max(peak, absolute);
      magnitude = Math.max(magnitude, absolute);
      sum += sample * sample;
    }
    if (magnitude > 0.0005) {
      firstSignal ??= frame / sampleRate;
      lastSignal = frame / sampleRate;
      if (frame - quietStart >= minimumQuietFrames && quietSpans.length < 32)
        quietSpans.push({ start: quietStart / sampleRate, end: frame / sampleRate });
      quietStart = frame + 1;
    }
  }
  if (frames - quietStart >= minimumQuietFrames && quietSpans.length < 32)
    quietSpans.push({ start: quietStart / sampleRate, end: frames / sampleRate });
  const silentTimings: PcmEvidence['silentTimings'] = [];
  for (const timing of timings) {
    if (!/[\p{L}\p{N}]/u.test(sourceText.slice(timing.charStart, timing.charEnd))) continue;
    if (timing.end <= timing.start) {
      silentTimings.push({ ...timing });
      continue;
    }
    const from = Math.max(0, Math.floor(timing.start * sampleRate));
    const to = Math.min(frames, Math.ceil(timing.end * sampleRate));
    let hasSignal = false;
    for (let frame = from; frame < to && !hasSignal; frame++)
      for (let channel = 0; channel < channels; channel++)
        if (probe.sample(frame, channel) !== 0) {
          hasSignal = true;
          break;
        }
    if (!hasSignal) silentTimings.push({ ...timing });
  }
  return {
    frames,
    channels,
    sampleRate,
    duration: frames / sampleRate,
    peak,
    rms: Math.sqrt(sum / (frames * channels)),
    nonFiniteSamples,
    firstSignal,
    lastSignal,
    quietSpans,
    silentTimings,
  };
}

export function assertPcmSpeech(evidence: PcmEvidence, sourceText: string) {
  if (evidence.nonFiniteSamples)
    throw new AudioIntegrityError(
      'The voice returned non-finite PCM samples. No audio was scheduled.',
    );
  if (!/[\p{L}\p{N}]/u.test(sourceText))
    throw new AudioIntegrityError(
      'This passage contains no spoken words. Select adjacent text to read its punctuation in context.',
    );
  if (evidence.peak === 0)
    throw new AudioIntegrityError(
      'The voice returned silent PCM for this source passage. Your reading position was kept; retry this passage.',
    );
  if (evidence.silentTimings.length) {
    const first = evidence.silentTimings[0];
    throw new AudioIntegrityError(
      `The voice returned no PCM signal for source characters ${first.charStart}–${first.charEnd}. Your reading position was kept; retry this passage.`,
    );
  }
}
