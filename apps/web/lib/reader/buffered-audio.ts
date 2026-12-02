/// <reference types="vite/client" />
import { registerPlaybackEvidenceSource } from './playback-evidence';

/** A single audio clock for independently generated passages.
 * Sources are scheduled at their predecessor's exact end, never from onended.
 * Audio callbacks only wake the producer and release completed buffers.
 */
export interface BufferedPosition {
  id: number;
  time: number;
  started: boolean;
  audible: boolean;
}

interface Entry {
  id: number;
  buffer: AudioBuffer;
  offset: number;
  when?: number;
  end?: number;
  node?: AudioBufferSourceNode;
  rate: number;
  firstSignal: number;
}

export interface BufferSnapshot {
  position?: BufferedPosition;
  queuedSeconds: number;
  completed: number[];
  running: boolean;
}

interface AudioClockOptions {
  createContext?: () => AudioContext;
  scheduleLead?: number;
  createPitchStage?: (
    context: AudioContext,
    rate: number,
    reportPadding: (frames: number) => void,
  ) => Promise<PitchStageFactory>;
}

interface PitchStage {
  node: AudioNode;
  dispose(): void;
}
type PitchStageFactory = (rate: number, reportPadding: (frames: number) => void) => PitchStage;

/** SoundTouchJS 2.1.1, copyright Steve 'Cutter' Blades, MPL-2.0.
 * Upstream readable source: https://github.com/cutterbl/SoundTouchJS
 * The only modification below subclasses its processor to report padding;
 * this readable instrumentation is distributed in Cadence's source archive.
 *
 * Use the maintained SoundTouch processor, observing its real zero-padding
 * count so the source clock includes the processor's buffering delay.
 * This hook is checked against the installed, pinned 2.1.1 bundle.
 */
async function loadPitchStage(context: AudioContext): Promise<PitchStageFactory> {
  if (!context.audioWorklet)
    throw new Error(
      'Pitch-preserving speed control requires AudioWorklet support in a secure browser tab.',
    );
  const [{ SoundTouchNode }, { default: processor }] = await Promise.all([
    import('@soundtouchjs/audio-worklet'),
    import('@soundtouchjs/audio-worklet/processor?raw'),
  ]);
  const registration = 'registerProcessor(PROCESSOR_NAME, SoundTouchProcessor);';
  if (!processor.includes(registration))
    throw new Error('The speed processor changed. Reload the reader to update its audio engine.');
  const observed = processor.replace(
    registration,
    `
class CadenceClockedSoundTouch extends SoundTouchProcessor {
  cadencePadding = 0;
  onProcessComplete(result) {
    super.onProcessComplete(result);
    const missing = result.frameCount - result.toExtract;
    if (missing > 0) {
      this.cadencePadding += missing;
      this.port.postMessage({ type: 'cadence-clock', paddingFrames: this.cadencePadding });
    }
  }
}
registerProcessor(PROCESSOR_NAME, CadenceClockedSoundTouch);`,
  );
  const url = URL.createObjectURL(new Blob([observed], { type: 'text/javascript' }));
  try {
    await SoundTouchNode.register(context, url);
  } finally {
    URL.revokeObjectURL(url);
  }
  return (rate, reportPadding) => {
    const node = new SoundTouchNode({ context, outputChannelCount: 1 });
    node.playbackRate.value = rate;
    node.pitch.value = 1;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === 'cadence-clock' && Number.isFinite(event.data.paddingFrames))
        reportPadding(event.data.paddingFrames);
    };
    node.port.addEventListener('message', onMessage);
    node.port.start();
    // SoundTouch needs an active input bus to drain the final buffered words.
    const silence = context.createConstantSource();
    silence.offset.value = 0;
    silence.connect(node);
    silence.start();
    return {
      node,
      dispose() {
        node.port.removeEventListener('message', onMessage);
        node.port.close();
        silence.stop();
        silence.disconnect();
        node.disconnect();
      },
    };
  };
}

export class BufferedAudio {
  readonly context: AudioContext;
  private gain: GainNode;
  private entries: Entry[] = [];
  private completed: number[] = [];
  private running = false;
  private revision = 0;
  private closed = false;
  private wake: () => void;
  private lead: number;
  private pitchStage?: PitchStage;
  private pitchFactory?: PitchStageFactory;
  private pitchLoading?: Promise<PitchStageFactory>;
  private createPitchStage: AudioClockOptions['createPitchStage'];
  private paddingSeconds = 0;
  private rateRequest = 0;
  private tailTimer?: ReturnType<typeof setTimeout>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private startNotBefore = 0;
  private releaseEvidence?: () => void;
  rate = 1;

  constructor(wake: () => void, options: AudioClockOptions = {}) {
    const create =
      options.createContext ??
      (() => {
        const Ctor =
          globalThis.AudioContext ??
          (globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext })
            .webkitAudioContext;
        if (!Ctor)
          throw new Error(
            'This browser does not support buffered audio. Open Omni Reader in a current Safari, Chrome, Firefox, or Edge browser.',
          );
        return new Ctor({ latencyHint: 'interactive' });
      });
    this.context = create();
    this.gain = this.context.createGain();
    this.gain.connect(this.context.destination);
    if (process.env.NODE_ENV === 'development')
      this.releaseEvidence = registerPlaybackEvidenceSource(this.context, this.gain);
    this.wake = wake;
    this.lead = options.scheduleLead ?? 0.018;
    this.createPitchStage = options.createPitchStage;
  }

  get count() {
    this.collect();
    return this.entries.length;
  }

  async decode(audio: Blob): Promise<AudioBuffer> {
    const buffer = await this.context.decodeAudioData(await audio.arrayBuffer());
    if (!Number.isFinite(buffer.duration) || buffer.duration <= 0)
      throw new Error('The voice returned an empty audio passage.');
    return buffer;
  }

  fromPcm(pcm: Float32Array, sampleRate: number): AudioBuffer {
    if (!pcm.length || !Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000)
      throw new Error('The voice returned invalid PCM audio.');
    const buffer = this.context.createBuffer(1, pcm.length, sampleRate);
    buffer.getChannelData(0).set(pcm);
    return buffer;
  }

  async resume() {
    if (this.closed) throw new Error('The audio player has been closed.');
    this.running = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const revision = this.revision;
    // Called synchronously from Play before any model/download await, retaining
    // the browser's user-gesture permission to start an AudioContext.
    await this.context.resume();
    if (revision !== this.revision || !this.running) return;
    this.schedule();
    this.wake();
  }

  append(
    id: number,
    buffer: AudioBuffer,
    offset = 0,
    startReserve?: { reserveSeconds: number; maxAudibleDelaySeconds: number },
  ) {
    if (this.closed) return;
    if (this.entries.some((entry) => entry.id === id))
      throw new Error('An audio passage was queued twice.');
    if (!Number.isFinite(offset) || offset < 0 || offset >= buffer.duration)
      throw new Error('The selected audio position is outside its passage.');
    let firstSignal = offset;
    const channels = Array.from({ length: buffer.numberOfChannels || 1 }, (_, channel) =>
      buffer.getChannelData(channel),
    );
    const begin = Math.floor(offset * buffer.sampleRate);
    // This is measured PCM onset, not a fabricated word timer.
    let found = false;
    let nonzero = false;
    for (let i = begin; i < channels[0].length; i++) {
      let amplitude = 0;
      for (const channel of channels) {
        if (!Number.isFinite(channel[i]))
          throw new Error('The voice returned non-finite PCM samples.');
        amplitude = Math.max(amplitude, Math.abs(channel[i]));
      }
      if (amplitude > 0) nonzero = true;
      if (!found && amplitude > 0.0005) {
        firstSignal = i / buffer.sampleRate;
        found = true;
      }
    }
    if (!nonzero)
      throw new Error('The voice returned silent PCM for the selected source position.');
    if (!found) firstSignal = buffer.duration;
    if (!this.entries.length && startReserve && found) {
      const untilSignal = (firstSignal - offset) / this.rate;
      const available = Math.max(0, startReserve.maxAudibleDelaySeconds - untilSignal - this.lead);
      const extra = Math.max(0, Math.min(0.75, startReserve.reserveSeconds, available));
      this.startNotBefore = this.context.currentTime + this.lead + extra;
    }
    this.entries.push({ id, buffer, offset, rate: this.rate, firstSignal });
    this.schedule();
    this.wake();
  }

  setVolume(volume: number) {
    this.gain.gain.value = Math.max(0, Math.min(1, volume));
  }

  async setRate(rate: number) {
    if (!Number.isFinite(rate) || rate < 0.25 || rate > 4)
      throw new Error('Choose a playback speed between 0.25× and 4×.');
    const request = ++this.rateRequest;
    if (rate === this.rate) return;
    if (rate !== 1 && !this.pitchFactory) {
      this.pitchLoading ??= this.createPitchStage
        ? this.createPitchStage(this.context, rate, () => {})
        : loadPitchStage(this.context);
      this.pitchFactory = await this.pitchLoading;
      if (request !== this.rateRequest || this.closed) return;
    }
    this.freeze();
    this.rate = rate;
    this.schedule();
    this.wake();
  }

  pause() {
    this.freeze();
    this.running = false;
    void this.context.suspend().catch(() => {});
  }

  /** Leave a short render tail for the pitch processor, then release its CPU.
   * Native-duration PCM at 1× needs no extra DSP drain.
   */
  idle() {
    const revision = this.revision;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(
      () => {
        if (revision !== this.revision || this.entries.length || this.closed) return;
        this.running = false;
        this.releaseStage();
        void this.context.suspend().catch(() => {});
      },
      this.pitchStage ? 80 : 0,
    );
  }

  /** Seek in already decoded audio without another model request. */
  seekRelative(seconds: number): boolean {
    if (!Number.isFinite(seconds)) return false;
    this.collect();
    const first = this.entries[0];
    if (!first) return false;
    const now = this.context.currentTime;
    let time = this.positionTime(first, now) + seconds;
    if (time < 0) return false;
    let index = 0;
    while (index < this.entries.length && time >= this.entries[index].buffer.duration) {
      time -= this.entries[index].buffer.duration;
      index++;
    }
    if (index >= this.entries.length) return false;
    this.freeze();
    const removed = this.entries.splice(0, index);
    this.completed.push(...removed.map((entry) => entry.id));
    this.entries[0].offset = time;
    this.schedule();
    this.wake();
    return true;
  }

  snapshot(consumeCompleted = true): BufferSnapshot {
    this.collect();
    const now = this.context.currentTime;
    const first = this.entries[0];
    let queuedSeconds = 0;
    for (const entry of this.entries)
      queuedSeconds += Math.max(0, entry.buffer.duration - this.positionTime(entry, now));
    const time = first ? this.positionTime(first, now) : 0;
    const completed = consumeCompleted ? this.completed.splice(0) : [];
    return {
      position: first
        ? {
            id: first.id,
            time,
            started: first.when !== undefined && now >= first.when + this.paddingSeconds,
            audible:
              first.when !== undefined &&
              now >= first.when + this.paddingSeconds &&
              time >= first.firstSignal,
          }
        : undefined,
      queuedSeconds,
      completed,
      running: this.running && this.context.state === 'running',
    };
  }

  clear() {
    this.revision++;
    this.running = false;
    for (const entry of this.entries) this.detach(entry);
    this.entries = [];
    this.completed = [];
    this.startNotBefore = 0;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    this.releaseStage();
    void this.context.suspend().catch(() => {});
  }

  dispose() {
    this.clear();
    this.releaseEvidence?.();
    this.releaseEvidence = undefined;
    this.closed = true;
    this.wake = () => {};
    this.gain.disconnect();
    void this.context.close().catch(() => {});
  }

  private positionTime(entry: Entry, now: number) {
    return entry.when === undefined
      ? entry.offset
      : Math.min(
          entry.buffer.duration,
          entry.offset + Math.max(0, now - entry.when - this.paddingSeconds) * entry.rate,
        );
  }

  private collect() {
    const now = this.context.currentTime;
    while (
      this.entries[0]?.end !== undefined &&
      this.entries[0].end! + this.paddingSeconds <= now + 1e-8
    ) {
      const entry = this.entries.shift()!;
      this.completed.push(entry.id);
      this.detach(entry);
    }
  }

  private freeze() {
    this.collect();
    this.revision++;
    const now = this.context.currentTime;
    for (const entry of this.entries) {
      entry.offset = this.positionTime(entry, now);
      this.detach(entry);
    }
    this.releaseStage();
  }

  private releaseStage() {
    this.pitchStage?.dispose();
    this.pitchStage = undefined;
    this.paddingSeconds = 0;
    if (this.tailTimer) clearTimeout(this.tailTimer);
    this.tailTimer = undefined;
  }

  private detach(entry: Entry) {
    if (entry.node) {
      entry.node.onended = null;
      try {
        entry.node.stop();
      } catch {
        /* The native node may already be ended. */
      }
      entry.node.disconnect();
    }
    entry.node = undefined;
    entry.when = undefined;
    entry.end = undefined;
  }

  private schedule() {
    if (!this.running || this.closed) return;
    this.collect();
    // A non-default speed must not run DSP on silence while inference is pending.
    // Create the pitch stage only when there is actual audio to schedule.
    if (!this.entries.length) return;
    if (this.rate !== 1 && !this.pitchStage && this.pitchFactory) {
      const stage = this.pitchFactory(this.rate, (frames) => {
        if (this.pitchStage !== stage) return;
        this.paddingSeconds = frames / this.context.sampleRate;
        this.wake();
      });
      this.pitchStage = stage;
      stage.node.connect(this.gain);
    }
    const revision = this.revision;
    let next = Math.max(this.context.currentTime + this.lead, this.startNotBefore);
    for (const entry of this.entries) {
      if (entry.node && entry.end !== undefined) {
        next = entry.end;
        continue;
      }
      const node = this.context.createBufferSource();
      node.buffer = entry.buffer;
      node.playbackRate.value = this.rate;
      node.connect(this.pitchStage?.node ?? this.gain);
      entry.rate = this.rate;
      entry.node = node;
      entry.when = Math.max(next, this.context.currentTime);
      entry.end = entry.when + (entry.buffer.duration - entry.offset) / this.rate;
      node.onended = () => {
        if (revision !== this.revision || entry.node !== node) return;
        this.collect();
        this.wake();
        if (this.paddingSeconds > 0) {
          this.tailTimer = setTimeout(
            () => {
              if (revision === this.revision) {
                this.collect();
                this.wake();
              }
            },
            Math.ceil(this.paddingSeconds * 1000) + 10,
          );
        }
      };
      node.start(entry.when, entry.offset);
      next = entry.end;
    }
  }
}
