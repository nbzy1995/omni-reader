import type { ReadingDocument, DocumentIndex, NarrationAudio, ReadingUnit } from './types';
import { getReadingUnits, readingUnitAt } from './outline';
import { getTextRange } from './documents';
import { synthesize } from './provider';
import { getBrowserVoiceIdentity, synthesizeBrowserVoice } from './browser-voice';
import { BufferedAudio } from './buffered-audio';
import { audioInfo } from './audio-cache';
import { assertPcmSpeech, inspectPcm } from './audio-integrity';
import { recordNarrationEvidence } from './playback-evidence';
import {
  mergeSourceAudioRanges,
  sourceBufferState,
  type SourceAudioRange,
  type SourceBufferState,
} from './source-buffer';
import {
  preparedChapterKey,
  openPreparedChapter,
  readPreparedChapter,
  commitPreparedPart,
  readPreparedPart,
  validatePreparedChapter,
  validatePreparedPassage,
  removePreparedDocument,
  refreshPreparedChapter,
  protectPreparedSessionRange,
  preparedSessionRevision,
  type PreparedChapter,
  type PreparedChapterIdentity,
  type PreparedPart,
} from './prepared-audio';

export type VoiceMode = 'browser' | 'hosted' | 'system' | 'bridge';
export interface PlayerSettings {
  mode: VoiceMode;
  endpoint: string;
  /** Remember the native address while a hosted provider uses /api/voice. */
  nativeEndpoint?: string;
  model: string;
  voice: string;
  systemVoice: string;
  rate: number;
  volume: number;
  instruction: string;
}
export interface PlaybackState {
  status: 'idle' | 'loading' | 'playing' | 'paused' | 'ended' | 'error';
  word: number;
  timing: string;
  /** Passage fallback retains an anchor but provides no spoken-word cursor. */
  timingGranularity?: 'word' | 'passage';
  elapsed: number;
  chapterElapsed?: number;
  startupMs?: number;
  bufferedSeconds?: number;
  underflows?: number;
  generationRtf?: number;
  synthesisRequests?: number;
  storageWarning?: string;
  performanceWarning?: string;
  error?: string;
  buffer?: SourceBufferState;
  /** Origin of the measured elapsed clock when an uncached prefix has no audio time. */
  elapsedOriginWord?: number;
  cacheRecovery?: { start: number; end: number; reason: string };
}
export interface PreparationState {
  status: 'idle' | 'preparing' | 'ready' | 'error';
  section: number;
  completed: number;
  total: number;
  duration?: number;
  error?: string;
  persisted?: boolean;
  hasWordTiming?: boolean;
  scope?: 'chapter' | 'book';
  phase?: 'preparing' | 'saving';
  preparedWords?: number;
  totalWords?: number;
  completedSections?: number;
  totalSections?: number;
}
export interface UnitPreparationState extends ReadingUnit {
  status: 'idle' | 'queued' | 'preparing' | 'ready' | 'partial' | 'error';
  completed: number;
  total: number;
  persisted: boolean;
  duration?: number;
  error?: string;
  hasWordTiming?: boolean;
}
export interface PreparationQueueState {
  units: UnitPreparationState[];
  activeUnitId?: string;
}
interface PreparationJob {
  unit: ReadingUnit;
  controller: AbortController;
  promise: Promise<void>;
  resolve: () => void;
}
interface InferenceJob {
  priority: number;
  signal: AbortSignal;
  run: () => Promise<PreparedChapter>;
  resolve: (chapter: PreparedChapter) => void;
  reject: (error: unknown) => void;
}
interface Chunk {
  start: number;
  end: number;
  range: ReturnType<typeof getTextRange>;
  result: NarrationAudio;
  section: number;
  chapterTime: number;
  unitTime: number;
  chapterKey: string;
}
const DEFAULT: PlayerSettings = {
  mode: 'browser',
  endpoint: 'http://127.0.0.1:8765',
  model: 'kokoro-q8',
  voice: 'af_heart',
  systemVoice: '',
  rate: 1,
  volume: 1,
  instruction: '',
};
const SENTENCE_END = /[.!?][”’"')]*$/;
const CLAUSE_END = /[,;:—][”’"')]*$/;
const CACHE_MAX_BYTES = 8 * 1024 * 1024;
const CACHE_MAX_SECONDS = 60;
const abortError = () => new DOMException('Canceled', 'AbortError');
const selectionKey = (config: PlayerSettings) =>
  JSON.stringify([config.mode, config.endpoint, config.model, config.voice, config.instruction]);

/** Saved passages and progressive inference share one bounded audio clock.
 * Explicit unit preparation runs independently and yields inference priority to Play.
 */
export class ReaderPlayback {
  doc: ReadingDocument | null = null;
  index: DocumentIndex = { words: [], sectionStarts: [], blockWords: {} };
  settings: PlayerSettings = { ...DEFAULT };
  state: PlaybackState = {
    status: 'idle',
    word: 0,
    timing: 'Ready',
    elapsed: 0,
    bufferedSeconds: 0,
    underflows: 0,
  };
  private notify: (state: PlaybackState) => void;
  private prepareNotify: (state: PreparationState) => void;
  private generation = 0;
  private preparationGeneration = 0;
  private prepared = new Map<string, PreparedChapter>();
  private preparedEpoch = 0;
  private preparedRangesRevision = 0;
  private bufferSavedRanges?: {
    epoch: number;
    revision: number;
    session: number;
    start: number;
    end: number;
    ranges: SourceAudioRange[];
  };
  private playbackRevision?: string;
  private prepareState: PreparationState = { status: 'idle', section: 0, completed: 0, total: 0 };
  private clickedAt = 0;
  private controller?: AbortController;
  private audio?: BufferedAudio;
  private utterance?: SpeechSynthesisUtterance;
  private frame = 0;
  private timeout: ReturnType<typeof setTimeout> | null = null;
  private queue = new Map<number, Chunk>();
  private nextId = 1;
  private nextWord = 0;
  private playbackEnd = 0;
  private current?: Chunk;
  private cache = new Map<string, Chunk>();
  private pumpTask?: Promise<void>;
  private refillTimer?: ReturnType<typeof setTimeout>;
  private generationSamples: { seconds: number; audioSeconds: number; words: number }[] = [];
  private inferenceJobs: InferenceJob[] = [];
  private inferenceRunning = false;
  private units: ReadingUnit[] = [];
  private unitStates = new Map<string, UnitPreparationState>();
  private unitJobs = new Map<string, PreparationJob>();
  private preparationJobs: PreparationJob[] = [];
  private activePreparation?: PreparationJob;
  private queueNotify: (state: PreparationQueueState) => void;
  private legacyPreparation?: { scope: 'chapter' | 'book'; section: number; ids: string[] };
  private playbackUnit?: ReadingUnit;
  private playbackOrigin = 0;
  private playbackOriginTime = 0;
  private nextPlaybackTime = 0;
  private intentToPlay = false;
  private hasStarted = false;
  private waitingForAudio = false;
  private disposed = false;
  private initializingAudio = false;
  private legacyRuntimeSession = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  constructor(
    notify: (state: PlaybackState) => void,
    prepareNotify: (state: PreparationState) => void = () => {},
    queueNotify: (state: PreparationQueueState) => void = () => {},
  ) {
    this.notify = notify;
    this.prepareNotify = prepareNotify;
    this.queueNotify = queueNotify;
  }
  private emit(patch: Partial<PlaybackState>) {
    this.state = { ...this.state, ...patch };
    this.state.buffer = this.bufferState();
    this.notify({ ...this.state });
  }
  private bufferState(): SourceBufferState | undefined {
    if (!this.doc || !this.index.words.length) return;
    const unit = readingUnitAt(this.units, this.state.word);
    const bounds = unit ?? { start: 0, end: this.index.words.length };
    const session = preparedSessionRevision();
    let cached = this.bufferSavedRanges;
    if (
      !cached ||
      cached.epoch !== this.preparedEpoch ||
      cached.revision !== this.preparedRangesRevision ||
      cached.session !== session ||
      cached.start !== bounds.start ||
      cached.end !== bounds.end
    ) {
      cached = {
        epoch: this.preparedEpoch,
        revision: this.preparedRangesRevision,
        session,
        start: bounds.start,
        end: bounds.end,
        ranges: mergeSourceAudioRanges(
          [...this.prepared.values()].flatMap((chapter) => refreshPreparedChapter(chapter).parts),
          bounds,
        ),
      };
      this.bufferSavedRanges = cached;
    }
    return sourceBufferState({
      bounds,
      word: this.state.word,
      decoded: [...this.queue.values()],
      saved: cached.ranges,
      savedNormalized: true,
      pendingWord:
        this.state.status === 'loading' && this.state.timing !== 'Audio suspended'
          ? this.hasStarted && !this.queue.size
            ? this.nextWord
            : this.state.word
          : undefined,
      unavailable: this.settings.mode === 'system' || this.state.status === 'error',
    });
  }
  private attachChapter(signature: string, chapter?: PreparedChapter) {
    if (chapter) this.prepared.set(signature, chapter);
    else this.prepared.delete(signature);
    this.preparedRangesRevision++;
  }
  private recoveredPart(part: PreparedPart, error: unknown) {
    this.emit({
      cacheRecovery: {
        start: part.start,
        end: part.end,
        reason: error instanceof Error ? error.message : String(error),
      },
      performanceWarning: `Rebuilding damaged saved audio for words ${part.start + 1}–${part.end}. Your source position is unchanged.`,
    });
  }

  load(doc: ReadingDocument, index: DocumentIndex, word = 0) {
    this.stop();
    this.preparedEpoch++;
    this.prepared.clear();
    this.doc = doc;
    this.index = index;
    this.cache.clear();
    this.units = getReadingUnits(doc, index);
    this.unitStates.clear();
    for (const unit of this.units)
      this.unitStates.set(unit.id, {
        ...unit,
        status: 'idle',
        completed: 0,
        total: unit.end - unit.start,
        persisted: true,
      });
    this.emitQueue();
    this.emit({
      word: Math.max(0, Math.min(word, index.words.length - 1)),
      status: 'idle',
      timing: 'Ready',
      timingGranularity: 'word',
      elapsed: 0,
      chapterElapsed: undefined,
      elapsedOriginWord: undefined,
      storageWarning: undefined,
      error: undefined,
      cacheRecovery: undefined,
    });
  }
  configure(settings: Partial<PlayerSettings>) {
    const previous = this.settings,
      next = { ...previous, ...settings };
    const changed = ['mode', 'endpoint', 'model', 'voice', 'systemVoice', 'instruction'].some(
      (key) => previous[key as keyof PlayerSettings] !== next[key as keyof PlayerSettings],
    );
    const restart =
      changed ||
      (next.mode === 'system' && (previous.rate !== next.rate || previous.volume !== next.volume));
    const running = this.intentToPlay,
      at = this.state.word;
    if (restart) {
      this.stop();
      this.preparedEpoch++;
      this.prepared.clear();
      this.cache.clear();
      this.unitStates.clear();
    }
    this.settings = next;
    if (restart) {
      for (const unit of this.units)
        this.unitStates.set(unit.id, {
          ...unit,
          status: 'idle',
          completed: 0,
          total: unit.end - unit.start,
          persisted: true,
        });
      this.emitQueue();
    }
    if (changed) {
      this.generationSamples = [];
      this.emit({
        generationRtf: undefined,
        performanceWarning: undefined,
        storageWarning: undefined,
        chapterElapsed: undefined,
      });
    }
    if (previous.rate !== next.rate) this.clearRefill();
    if (this.audio) {
      this.audio.setVolume(next.volume);
      const g = this.generation;
      void this.audio
        .setRate(next.rate)
        .then(() => this.refresh())
        .catch((error) => this.fail(error, g));
    }
    if (restart && running) void this.play(at);
    else if (this.intentToPlay) this.ensurePump();
  }
  stop(cancelPreparation = true) {
    protectPreparedSessionRange(this);
    this.intentToPlay = false;
    this.generation++;
    this.clearRefill();
    this.controller?.abort();
    this.controller = undefined;
    if (cancelPreparation) this.cancelPreparation();
    this.audio?.clear();
    this.queue.clear();
    this.current = undefined;
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
    this.utterance = undefined;
    cancelAnimationFrame(this.frame);
    if (this.timeout) clearTimeout(this.timeout);
    this.timeout = null;
    this.hasStarted = false;
    this.waitingForAudio = false;
    this.initializingAudio = false;
    this.playbackRevision = undefined;
    if (this.state.status !== 'idle') this.emit({ status: 'idle', bufferedSeconds: 0 });
  }
  async toggle() {
    if (this.intentToPlay) {
      this.pause();
      return;
    }
    await this.play();
  }
  pause() {
    this.intentToPlay = false;
    this.generation++;
    this.clearRefill();
    this.controller?.abort();
    this.controller = undefined;
    this.audio?.pause();
    this.refresh();
    cancelAnimationFrame(this.frame);
    if (this.settings.mode === 'system' && typeof speechSynthesis !== 'undefined')
      speechSynthesis.pause();
    this.emit({ status: 'paused' });
    this.runInference();
  }

  async play(word?: number) {
    this.clickedAt = performance.now();
    if (!this.doc || !this.index.words.length || this.disposed) return;
    if (
      word === undefined &&
      this.state.status === 'paused' &&
      this.settings.mode === 'system' &&
      this.utterance
    )
      word = this.state.word;
    const matchingQueue = [...this.queue.values()].every(
      (chunk) => this.savedChapter(chunk.section)?.key === chunk.chapterKey,
    );
    if (
      word === undefined &&
      this.state.status === 'paused' &&
      this.audio?.count &&
      !this.initializingAudio &&
      matchingQueue
    ) {
      this.intentToPlay = true;
      this.controller = new AbortController();
      const g = this.generation;
      try {
        await this.audio.resume();
        if (g !== this.generation) return;
        this.emit({
          status: this.audio.snapshot(false).running ? 'playing' : 'loading',
          error: undefined,
        });
        this.tick();
        this.ensurePump();
      } catch (error) {
        this.fail(error, g);
      }
      return;
    }
    let target = word ?? this.state.word;
    if (this.state.status === 'ended' && word === undefined)
      target = this.state.word + 1 < this.index.words.length ? this.state.word + 1 : 0;
    target = Math.max(0, Math.min(Math.trunc(target), this.index.words.length - 1));
    this.stop(false);
    const g = this.generation;
    this.intentToPlay = true;
    const controller = new AbortController(),
      signal = controller.signal,
      config = { ...this.settings };
    this.controller = controller;
    this.nextWord = target;
    this.playbackUnit = readingUnitAt(this.units, target);
    this.playbackOrigin = target;
    this.playbackOriginTime = 0;
    this.playbackEnd =
      this.playbackUnit?.end ?? this.sectionRange(this.index.words[target].section).end;
    protectPreparedSessionRange(this, this.doc.id, target, this.playbackEnd);
    this.emit({
      word: target,
      status: 'loading',
      error: undefined,
      elapsed: 0,
      chapterElapsed: this.chapterTimeAtWord(target),
      elapsedOriginWord:
        this.chapterTimeAtWord(target) === undefined ? target : this.playbackUnit?.start,
      startupMs: undefined,
      bufferedSeconds: 0,
      underflows: 0,
      timing: 'Buffering…',
      timingGranularity: 'word',
    });
    if (this.settings.mode === 'system') {
      this.speakSystem(target, g);
      return;
    }
    try {
      this.initializingAudio = true;
      if (!this.audio) this.audio = new BufferedAudio(() => this.onAudioChange());
      this.audio.setVolume(this.settings.volume);
      // Unlock on the actual Play gesture, before model/storage awaits.
      await Promise.all([this.audio.resume(), this.audio.setRate(this.settings.rate)]);
      if (g !== this.generation) return;
      this.audio.pause();
      const section = this.index.words[target].section;
      const attached = this.savedChapter(section);
      const revision =
        attached?.synthesisIdentity ?? (await this.synthesisIdentity(config, signal));
      if (
        g !== this.generation ||
        signal.aborted ||
        selectionKey(config) !== selectionKey(this.settings)
      )
        return;
      this.playbackRevision = revision;
      await this.inspectChapter(section, signal, revision);
      if (g !== this.generation || !this.intentToPlay) return;
      const sourceTime = this.chapterTimeAtWord(target);
      this.playbackOriginTime = sourceTime ?? 0;
      this.emit({
        chapterElapsed: sourceTime,
        elapsedOriginWord: sourceTime === undefined ? target : this.playbackUnit?.start,
      });
      this.nextPlaybackTime = this.playbackOriginTime;
      if (this.savedChapter(section)?.persisted === false)
        this.emit({
          storageWarning: 'Audio is buffered for this session; browser storage is unavailable.',
        });
      // A saved unit can start without its synthesis runtime. Missing passages
      // are generated only as the bounded playback window requests them.
      const priming = this.pump(
        g,
        !this.playbackUnit || !this.unitProgress(this.playbackUnit).ready,
      );
      this.pumpTask = priming;
      await priming;
      if (this.pumpTask === priming) this.pumpTask = undefined;
      if (g !== this.generation || !this.intentToPlay || !this.audio.count) return;
      this.initializingAudio = false;
      await this.audio.resume();
      if (g !== this.generation) return;
      this.emit({
        status: this.audio.snapshot(false).running ? 'playing' : 'loading',
        timing: this.current ? this.timingLabel(this.current) : 'Model word timing',
      });
      this.tick();
      this.ensurePump();
    } catch (error) {
      this.fail(error, g);
    }
  }

  seek(word: number, play = false) {
    const target = Math.max(0, Math.min(Math.trunc(word), this.index.words.length - 1));
    this.stop(false);
    this.emit({
      word: target,
      status: 'paused',
      timingGranularity: 'word',
      elapsed: 0,
      chapterElapsed: this.chapterTimeAtWord(target),
      elapsedOriginWord:
        this.chapterTimeAtWord(target) === undefined
          ? target
          : readingUnitAt(this.units, target)?.start,
      error: undefined,
    });
    if (play) void this.play(target);
  }
  skip(seconds: number) {
    if (!Number.isFinite(seconds)) return;
    const running = this.intentToPlay;
    if (this.audio?.seekRelative(seconds)) {
      this.refresh();
      if (running) this.ensurePump();
      return;
    }
    const saved =
      this.doc?.sections.flatMap((_, section) => {
        const chapter = this.savedChapter(section);
        return chapter ? chapter.parts.map((part) => ({ chapter, part })) : [];
      }) ?? [];
    let cursor = saved.findIndex(
      ({ part }) => this.state.word >= part.start && this.state.word < part.end,
    );
    if (cursor >= 0) {
      const current = saved[cursor].part;
      if (current.timing === 'verified-passage') {
        // Exact second jumps are available only in the decoded clip above. No
        // conversion of a passage's seconds into source words is possible.
        this.emit({
          performanceWarning:
            'Word timing is unavailable for this passage. Play it to seek by audio time, or select a word to generate fresh audio.',
        });
        return;
      }
      const range = getTextRange(this.doc!, this.index, current.start, current.end);
      const sourceWord = range.wordOffsets[this.state.word - current.start];
      let time = current.timings.find((t) => t.charEnd > (sourceWord?.start ?? 0))?.start ?? 0;
      if (
        this.current &&
        this.state.word >= this.current.start &&
        this.state.word < this.current.end
      ) {
        const first = range.wordOffsets[this.current.start - current.start];
        time =
          (this.current.start === current.start
            ? 0
            : (current.timings.find((t) => t.charEnd > first.start)?.start ?? 0)) +
          this.state.elapsed;
      }
      time += seconds;
      while (time < 0 && cursor > 0 && saved[cursor - 1].part.end === saved[cursor].part.start) {
        cursor--;
        time += saved[cursor].part.duration;
      }
      while (
        time >= saved[cursor].part.duration &&
        cursor + 1 < saved.length &&
        saved[cursor].part.end === saved[cursor + 1].part.start
      ) {
        time -= saved[cursor].part.duration;
        cursor++;
      }
      const part = saved[cursor].part,
        targetRange = getTextRange(this.doc!, this.index, part.start, part.end);
      if (part.timing === 'verified-passage') {
        this.seek(part.start, running);
        this.emit({ performanceWarning: 'Moved to the start of a passage without word timing.' });
        return;
      }
      const timing = this.timingAt(part.timings, Math.max(0, Math.min(time, part.duration)));
      const selected = timing
        ? [...targetRange.wordOffsets].reverse().find((word) => word.start <= timing.charStart)
            ?.index
        : part.start;
      this.seek(selected ?? part.start, running);
      return;
    }
    // Before measured speech exists, arrows still navigate the source. This
    // estimate never drives highlighting during speech or claims audio time.
    this.seek(this.state.word + Math.round(seconds * 3 * this.settings.rate), running);
  }
  sentence(direction: number) {
    let i = this.state.word;
    if (direction < 0) {
      i = Math.max(0, i - 2);
      while (i > 0 && !SENTENCE_END.test(this.index.words[i - 1].text)) i--;
    } else {
      while (i < this.index.words.length - 1 && !SENTENCE_END.test(this.index.words[i++].text)) {}
    }
    this.seek(i, this.intentToPlay);
  }
  private chunkEnd(start: number, budget = 60) {
    const words = this.index.words,
      section = words[start]?.section;
    let end = start,
      boundary = start;
    while (end < words.length && words[end].section === section && end < start + budget) {
      end++;
      const blockEnd =
        end === words.length ||
        words[end].section !== section ||
        words[end].block !== words[end - 1].block;
      if (
        SENTENCE_END.test(words[end - 1].text) ||
        CLAUSE_END.test(words[end - 1].text) ||
        blockEnd
      )
        boundary = end;
    }
    if (boundary >= start + Math.min(4, Math.floor(budget / 2))) end = boundary;
    return Math.max(start + 1, end);
  }
  private cacheKey(start: number, end: number) {
    return `${this.doc?.id}|${selectionKey(this.settings)}|${start}|${end}`;
  }
  private remember(chunk: Chunk) {
    const key = this.cacheKey(chunk.start, chunk.end);
    this.cache.delete(key);
    this.cache.set(key, chunk);
    let bytes = 0,
      seconds = 0;
    for (const item of this.cache.values()) {
      bytes += item.result.audio.size;
      seconds += item.result.duration;
    }
    while (this.cache.size > 1 && (bytes > CACHE_MAX_BYTES || seconds > CACHE_MAX_SECONDS)) {
      const key = this.cache.keys().next().value!,
        old = this.cache.get(key)!;
      this.cache.delete(key);
      bytes -= old.result.audio.size;
      seconds -= old.result.duration;
    }
  }
  private preparationIdentity(section: number) {
    return JSON.stringify([
      this.doc?.id,
      section,
      this.doc?.sections[section]?.id,
      selectionKey(this.settings),
    ]);
  }
  private sectionRange(section: number) {
    const start = this.index.sectionStarts[section] ?? this.index.words.length,
      end = this.index.sectionStarts[section + 1] ?? this.index.words.length;
    return { start, end, range: getTextRange(this.doc!, this.index, start, end) };
  }
  private savedChapter(section: number): PreparedChapter | undefined {
    const stored = this.prepared.get(this.preparationIdentity(section));
    const chapter = stored && refreshPreparedChapter(stored);
    if (!chapter || !this.doc) return;
    const { start, end, range } = this.sectionRange(section);
    return chapter.start === start && chapter.end === end && chapter.sourceText === range.text
      ? chapter
      : undefined;
  }
  private readyChapter(section: number) {
    const chapter = this.savedChapter(section);
    return chapter?.complete ? chapter : undefined;
  }
  private chapterDuration(chapter: PreparedChapter) {
    return chapter.parts.reduce((sum, part) => sum + part.duration, 0);
  }
  private chapterTimeAtWord(word: number): number | undefined {
    const unit = readingUnitAt(this.units, word);
    if (!unit) return;
    if (word === unit.start) return 0;
    const prefix = this.unitProgress({ ...unit, end: word });
    return prefix.ready && prefix.durationKnown ? prefix.duration : undefined;
  }

  private playbackTimeAt(word: number): number {
    if (!this.playbackUnit || word <= this.playbackOrigin) return this.playbackOriginTime;
    return (
      this.playbackOriginTime +
      this.unitProgress({ ...this.playbackUnit, start: this.playbackOrigin, end: word }).duration
    );
  }

  private extendPlaybackHorizon() {
    // A direct Play belongs to the selected natural outline unit. It does not
    // silently begin another unrequested unit merely because it became ready.
    if (this.intentToPlay && !this.initializingAudio) this.ensurePump();
  }

  private async synthesisIdentity(config: PlayerSettings, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    let revision: string;
    if (config.mode === 'browser') revision = await getBrowserVoiceIdentity(config);
    else {
      revision = `unversioned-session:${this.legacyRuntimeSession}`;
      if (config.mode === 'bridge') {
        try {
          const response = await fetch(
            `${config.endpoint.replace(/\/$/, '')}/v1/models/${encodeURIComponent(config.model)}`,
            { signal },
          );
          const body = (await response.json()) as { synthesisIdentity?: string };
          if (
            response.ok &&
            typeof body.synthesisIdentity === 'string' &&
            body.synthesisIdentity.length
          )
            revision = body.synthesisIdentity;
        } catch {
          signal?.throwIfAborted();
        }
      }
    }
    signal?.throwIfAborted();
    return JSON.stringify([
      'cadence-chapter-phrases-v1',
      selectionKey(config),
      revision,
      'synthesis-speed-1',
    ]);
  }
  private identity(section: number, synthesisIdentity: string): PreparedChapterIdentity {
    const { start, end, range } = this.sectionRange(section);
    return {
      documentId: this.doc!.id,
      sectionId: this.doc!.sections[section].id,
      sourceText: range.text,
      start,
      end,
      synthesisIdentity,
    };
  }
  private async inspectChapter(
    section: number,
    signal?: AbortSignal,
    revision?: string,
  ): Promise<PreparedChapter | null> {
    if (!this.doc || this.settings.mode === 'system' || !this.doc.sections[section]) return null;
    const doc = this.doc,
      config = { ...this.settings },
      epoch = this.preparedEpoch,
      range = this.sectionRange(section);
    if (range.start === range.end) return null;
    const signature = this.preparationIdentity(section);
    const priorAttachment = this.prepared.get(signature);
    const identity = this.identity(
      section,
      revision ?? (await this.synthesisIdentity(config, signal)),
    );
    const key = await preparedChapterKey(identity);
    signal?.throwIfAborted();
    let chapter = await readPreparedChapter(key, signal);
    if (chapter)
      chapter = await validatePreparedChapter(chapter, signal, (part, error) => {
        if (
          doc === this.doc &&
          epoch === this.preparedEpoch &&
          selectionKey(config) === selectionKey(this.settings)
        )
          this.recoveredPart(part, error);
      });
    if (
      epoch !== this.preparedEpoch ||
      doc !== this.doc ||
      selectionKey(config) !== selectionKey(this.settings)
    )
      throw abortError();
    // An older inspection must not overwrite a chapter that preparation or
    // another successful inspection has attached while these reads awaited.
    if (this.prepared.get(signature) === priorAttachment) {
      this.attachChapter(signature, chapter ?? undefined);
    }
    return chapter;
  }
  async inspectPrepared(section: number) {
    const pg = this.preparationGeneration;
    try {
      const chapter = await this.inspectChapter(section);
      this.updateUnitStates();
      if (
        !chapter?.complete ||
        pg !== this.preparationGeneration ||
        this.prepareState.status === 'preparing'
      )
        return;
      const words = chapter.end - chapter.start;
      this.prepareState = {
        status: 'ready',
        section,
        scope: 'chapter',
        completed: words,
        total: words,
        preparedWords: words,
        totalWords: words,
        completedSections: 1,
        totalSections: 1,
        duration: this.chapterDuration(chapter),
        persisted: chapter.persisted !== false,
        hasWordTiming: chapter.parts.every((part) => part.timing !== 'verified-passage'),
      };
      this.prepareNotify({ ...this.prepareState });
    } catch {
      /* Inspection cannot claim readiness. Play reports concrete storage failures. */
    }
  }
  private unitProgress(unit: ReadingUnit) {
    let completed = 0,
      duration = 0,
      cursor = unit.start,
      persisted = true,
      hasWordTiming = true,
      durationKnown = true;
    for (
      let section = this.index.words[unit.start]?.section ?? 0;
      section <= (this.index.words[unit.end - 1]?.section ?? -1);
      section++
    ) {
      const chapter = this.savedChapter(section);
      if (!chapter) continue;
      for (const part of chapter.parts) {
        const start = Math.max(unit.start, part.start),
          end = Math.min(unit.end, part.end);
        if (end <= start) continue;
        if (part.timing === 'verified-passage') {
          hasWordTiming = false;
          if (start !== part.start || end !== part.end) durationKnown = false;
        }
        completed += end - start;
        if (part.storage === 'session') persisted = false;
        if (start <= cursor) cursor = Math.max(cursor, end);
        const range = getTextRange(this.doc!, this.index, part.start, part.end);
        const fromChar = range.wordOffsets[start - part.start]?.start ?? 0;
        const toChar = range.wordOffsets[end - part.start]?.start ?? part.text.length;
        const from =
          start === part.start ? 0 : (part.timings.find((t) => t.charEnd > fromChar)?.start ?? 0);
        const to =
          end === part.end
            ? part.duration
            : (part.timings.find((t) => t.charEnd > toChar)?.start ?? part.duration);
        duration += Math.max(0, to - from);
      }
    }
    return {
      completed,
      total: unit.end - unit.start,
      duration,
      durationKnown,
      hasWordTiming,
      persisted,
      ready: cursor >= unit.end && durationKnown,
    };
  }
  private updateUnitStates() {
    for (const [id, state] of this.unitStates) {
      const progress = this.unitProgress(state),
        job = this.unitJobs.get(id);
      const status = progress.ready
        ? 'ready'
        : job
          ? this.activePreparation === job
            ? 'preparing'
            : 'queued'
          : state.status === 'error'
            ? 'error'
            : progress.completed
              ? 'partial'
              : 'idle';
      this.unitStates.set(id, {
        ...state,
        ...progress,
        duration: progress.durationKnown ? progress.duration : undefined,
        status,
        error: progress.ready ? undefined : state.error,
      });
    }
    this.emitQueue();
    this.emit({});
  }
  private emitQueue() {
    this.queueNotify({
      units: [...this.unitStates.values()].map((state) => ({ ...state })),
      activeUnitId: this.activePreparation?.controller.signal.aborted
        ? undefined
        : this.activePreparation?.unit.id,
    });
    const job = this.legacyPreparation;
    if (!job) return;
    const states = job.ids.flatMap((id) => this.unitStates.get(id) ?? []);
    const completed = states.reduce((n, state) => n + state.completed, 0),
      total = states.reduce((n, state) => n + state.total, 0);
    const failure = states.find((state) => state.status === 'error');
    this.prepareState = {
      status: failure
        ? 'error'
        : states.length && states.every((state) => state.status === 'ready')
          ? 'ready'
          : 'preparing',
      scope: job.scope,
      section: this.activePreparation?.unit.section ?? job.section,
      completed,
      total,
      preparedWords: completed,
      totalWords: total,
      completedSections: states.filter((state) => state.status === 'ready').length,
      totalSections: states.length,
      duration: states.reduce((n, state) => n + (state.duration ?? 0), 0),
      persisted: states.every((state) => state.persisted),
      hasWordTiming: states.every((state) => state.hasWordTiming !== false),
      error: failure?.error,
    };
    this.prepareNotify({ ...this.prepareState });
  }
  async inspectUnits(units: ReadingUnit[]) {
    if (!this.doc || this.settings.mode === 'system') return;
    const doc = this.doc,
      epoch = this.preparedEpoch,
      config = { ...this.settings };
    for (const unit of units)
      if (!this.unitStates.has(unit.id))
        this.unitStates.set(unit.id, {
          ...unit,
          status: 'idle',
          completed: 0,
          total: unit.end - unit.start,
          persisted: true,
        });
    try {
      const revision = await this.synthesisIdentity(config);
      if (
        epoch !== this.preparedEpoch ||
        doc !== this.doc ||
        selectionKey(config) !== selectionKey(this.settings)
      )
        return;
      for (let section = 0; section < doc.sections.length; section++) {
        if (
          epoch !== this.preparedEpoch ||
          doc !== this.doc ||
          selectionKey(config) !== selectionKey(this.settings)
        )
          return;
        if (this.sectionRange(section).start === this.sectionRange(section).end) continue;
        await this.inspectChapter(section, undefined, revision);
        if (
          epoch !== this.preparedEpoch ||
          doc !== this.doc ||
          selectionKey(config) !== selectionKey(this.settings)
        )
          return;
        this.updateUnitStates();
      }
    } catch {
      /* A failed inspection remains unready; Play/Prepare show actionable errors. */
    }
  }
  canPlayPrepared(word: number): boolean {
    if (
      this.disposed ||
      !this.doc ||
      this.settings.mode === 'system' ||
      !Number.isSafeInteger(word)
    )
      return false;
    const selected = this.index.words[word];
    if (!selected) return false;
    const unit = readingUnitAt(this.units, word);
    if (!unit || !this.unitProgress(unit).ready) return false;
    const chapter = this.savedChapter(selected.section);
    if (!chapter) return false;
    const part = chapter.parts.find((item) => word >= item.start && word < item.end);
    if (!part) return false;
    if (part.timing === 'verified-passage') return word === part.start && part.end <= unit.end;
    const range = getTextRange(this.doc, this.index, part.start, part.end),
      target = range.wordOffsets[word - part.start];
    if (!target) return false;
    return (
      part.timings.some(
        (timing) =>
          timing.charStart >= target.start &&
          timing.charStart < target.end &&
          timing.end > timing.start,
      ) ||
      (!/[\p{L}\p{N}]/u.test(range.text.slice(target.start, target.end)) &&
        part.timings.some((timing) => timing.charStart >= target.end && timing.end > timing.start))
    );
  }
  queueUnit(unit: ReadingUnit): Promise<void> {
    if (!this.doc || this.settings.mode === 'system' || this.disposed) return Promise.resolve();
    if (
      !unit.id ||
      !Number.isSafeInteger(unit.start) ||
      !Number.isSafeInteger(unit.end) ||
      unit.start < 0 ||
      unit.end > this.index.words.length ||
      unit.end <= unit.start
    )
      return Promise.reject(new Error('Choose a section from this book.'));
    const existing = this.unitJobs.get(unit.id);
    if (existing) return existing.promise;
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    const job: PreparationJob = { unit, controller: new AbortController(), promise, resolve };
    this.unitStates.set(unit.id, {
      ...unit,
      ...this.unitProgress(unit),
      status: 'queued',
      error: undefined,
    });
    this.unitJobs.set(unit.id, job);
    this.preparationJobs.push(job);
    this.emitQueue();
    this.runPreparationQueue();
    return promise;
  }
  cancelUnit(id: string) {
    const job = this.unitJobs.get(id);
    if (!job) return;
    job.controller.abort();
    this.unitJobs.delete(id);
    this.preparationJobs = this.preparationJobs.filter((item) => item !== job);
    job.resolve();
    this.updateUnitStates();
  }
  cancelPreparation() {
    this.preparationGeneration++;
    this.legacyPreparation = undefined;
    for (const id of [...this.unitJobs.keys()]) this.cancelUnit(id);
    this.prepareState = { status: 'idle', section: 0, completed: 0, total: 0 };
    this.prepareNotify({ ...this.prepareState });
  }
  private runPreparationQueue() {
    if (this.activePreparation || this.disposed) return;
    const job = this.preparationJobs.shift();
    if (!job) return;
    this.activePreparation = job;
    this.updateUnitStates();
    const doc = this.doc,
      config = { ...this.settings },
      epoch = this.preparedEpoch,
      signal = job.controller.signal;
    protectPreparedSessionRange(job, doc?.id, job.unit.start, job.unit.end);
    void (async () => {
      try {
        const revision = await this.synthesisIdentity(config, signal);
        for (let word = job.unit.start; word < job.unit.end;) {
          signal.throwIfAborted();
          if (
            doc !== this.doc ||
            epoch !== this.preparedEpoch ||
            selectionKey(config) !== selectionKey(this.settings)
          )
            throw abortError();
          const chapter = await this.ensurePreparedPassage(
            word,
            job.unit.end,
            60,
            revision,
            config,
            signal,
            0,
          );
          const part = chapter.parts.find((part) => word >= part.start && word < part.end);
          if (!part) throw new Error('A prepared source interval is missing.');
          word = part.end;
          this.updateUnitStates();
        }
      } catch (error) {
        if (!signal.aborted) {
          const prior = this.unitStates.get(job.unit.id);
          if (prior)
            this.unitStates.set(job.unit.id, {
              ...prior,
              status: 'error',
              error: error instanceof Error ? error.message : String(error),
            });
        }
      } finally {
        protectPreparedSessionRange(job);
        if (this.unitJobs.get(job.unit.id) === job) this.unitJobs.delete(job.unit.id);
        if (this.activePreparation === job) this.activePreparation = undefined;
        job.resolve();
        this.updateUnitStates();
        this.runPreparationQueue();
      }
    })();
  }
  async prepareChapter(section: number) {
    await this.runPreparation('chapter', section);
  }
  async prepareBook(startSection = 0) {
    await this.runPreparation('book', startSection);
  }
  private async runPreparation(scope: 'chapter' | 'book', startSection: number) {
    if (!this.doc || this.settings.mode === 'system' || this.disposed) return;
    let sections = (
      scope === 'book'
        ? Array.from(
            { length: this.doc.sections.length - startSection },
            (_, i) => startSection + i,
          )
        : [startSection]
    ).filter((section) => this.sectionRange(section).start < this.sectionRange(section).end);
    if (scope === 'book' && this.intentToPlay) {
      const current = this.index.words[this.state.word]?.section ?? startSection;
      sections = [
        ...sections.filter((section) => section >= current),
        ...sections.filter((section) => section < current),
      ];
    }
    const units = sections.map((section) => ({
      id: `physical:${this.doc!.id}:${section}`,
      title: this.doc!.sections[section].title,
      ...this.sectionRange(section),
      section,
      depth: 0,
    }));
    this.legacyPreparation = { scope, section: startSection, ids: units.map((unit) => unit.id) };
    await Promise.all(units.map((unit) => this.queueUnit(unit)));
    this.emitQueue();
  }
  private inference(priority: number, signal: AbortSignal, run: () => Promise<PreparedChapter>) {
    return new Promise<PreparedChapter>((resolve, reject) => {
      this.inferenceJobs.push({ priority, signal, run, resolve, reject });
      this.runInference();
    });
  }
  private runInference() {
    if (this.inferenceRunning) return;
    this.inferenceJobs.sort((a, b) => b.priority - a.priority);
    // Reserve the lane for imminent playback demand, including the short
    // decode/schedule interval between two foreground requests. An already
    // running bounded phrase may finish; background work yields afterward.
    const next = this.inferenceJobs[0];
    if (
      next?.priority === 0 &&
      this.intentToPlay &&
      this.nextWord < this.playbackEnd &&
      (this.audio?.snapshot(false).queuedSeconds ?? 0) < this.bufferTarget()
    )
      return;
    const job = this.inferenceJobs.shift();
    if (!job) return;
    if (job.signal.aborted) {
      job.reject(job.signal.reason ?? abortError());
      this.runInference();
      return;
    }
    this.inferenceRunning = true;
    void job
      .run()
      .then(job.resolve, job.reject)
      .finally(() => {
        this.inferenceRunning = false;
        this.runInference();
      });
  }
  private ensurePreparedPassage(
    position: number,
    limit: number,
    budget: number,
    revision: string,
    config: PlayerSettings,
    signal: AbortSignal,
    priority: number,
  ) {
    const doc = this.doc!,
      index = this.index,
      epoch = this.preparedEpoch;
    return this.inference(priority, signal, async () => {
      signal.throwIfAborted();
      if (
        doc !== this.doc ||
        epoch !== this.preparedEpoch ||
        selectionKey(config) !== selectionKey(this.settings)
      )
        throw abortError();
      const section = index.words[position].section,
        whole = this.sectionRange(section),
        signature = this.preparationIdentity(section);
      let chapter = await openPreparedChapter(this.identity(section, revision), signal);
      if (this.savedChapter(section)?.key !== chapter.key)
        chapter = await validatePreparedChapter(chapter, signal, (part, error) =>
          this.recoveredPart(part, error),
        );
      const cached = chapter.parts.find((part) => position >= part.start && position < part.end);
      if (cached) {
        this.attachChapter(signature, chapter);
        return chapter;
      }
      // Re-check runtime identity only when inference is actually required. A
      // complete saved replay never contacts or loads its voice runtime.
      const actual = await this.synthesisIdentity(config, signal);
      signal.throwIfAborted();
      if (
        doc !== this.doc ||
        epoch !== this.preparedEpoch ||
        selectionKey(config) !== selectionKey(this.settings)
      )
        throw abortError();
      if (actual !== revision) {
        this.attachChapter(signature);
        throw new Error(
          'The selected model changed its runtime revision. Restart Play or preparation to use its current revision.',
        );
      }
      const nextSaved = chapter.parts.find((part) => part.start > position)?.start ?? whole.end;
      let end = Math.min(limit, nextSaved, this.chunkEnd(position, budget));
      if (
        Math.min(limit, nextSaved) === whole.end &&
        !/[\p{L}\p{N}]/u.test(getTextRange(doc, index, end, whole.end).text)
      )
        end = whole.end;
      let range = getTextRange(doc, index, position, end),
        result: NarrationAudio;
      const began = performance.now();
      while (true) {
        try {
          this.emit({ synthesisRequests: (this.state.synthesisRequests ?? 0) + 1 });
          result =
            config.mode === 'browser'
              ? await synthesizeBrowserVoice(
                  range.text,
                  { model: config.model, voice: config.voice },
                  signal,
                )
              : await synthesize(
                  range.text,
                  {
                    endpoint: config.mode === 'hosted' ? '/api/voice' : config.endpoint,
                    model: config.model,
                    voice: config.voice,
                    instruction: config.instruction,
                  },
                  signal,
                );
          signal.throwIfAborted();
          const actualRevision = JSON.parse(revision)[2] as string;
          if (
            config.mode === 'bridge' &&
            actualRevision.startsWith('cadence-native-v1:') &&
            result.synthesisIdentity !== actualRevision
          )
            throw new Error(
              'The local model changed during preparation. No mismatched audio was saved.',
            );
          if (result.duration > 60 && end - position > 1)
            throw new Error('PREPARATION_PHRASE_LIMIT');
          break;
        } catch (error) {
          signal.throwIfAborted();
          const message = error instanceof Error ? error.message : String(error);
          if (
            end - position <= 1 ||
            !/(PHONEME_LIMIT|model accepts at most \d+|PREPARATION_PHRASE_LIMIT)/.test(message)
          )
            throw error;
          end = Math.min(
            limit,
            nextSaved,
            this.chunkEnd(position, Math.max(1, Math.floor((end - position) / 2))),
          );
          range = getTextRange(doc, index, position, end);
        }
      }
      const charOffset =
        whole.range.wordOffsets[position - whole.start].start - (range.wordOffsets[0]?.start || 0);
      if (whole.range.text.slice(charOffset, charOffset + range.text.length) !== range.text)
        throw new Error('The source changed during preparation. Reopen the book.');
      const seconds = (performance.now() - began) / 1000;
      chapter = await commitPreparedPart(
        chapter,
        {
          start: position,
          end,
          charOffset,
          text: range.text,
          wordOffsets: range.wordOffsets,
          result,
        },
        signal,
      );
      signal.throwIfAborted();
      // Failed/silent output has no usable speech duration and must not improve
      // the generation metric or steer the next refill budget.
      this.generationSamples.push({
        seconds,
        audioSeconds: result.duration,
        words: end - position,
      });
      if (this.generationSamples.length > 6) this.generationSamples.shift();
      this.emit({
        generationRtf:
          this.generationSamples.reduce((n, sample) => n + sample.seconds, 0) /
          this.generationSamples.reduce((n, sample) => n + sample.audioSeconds, 0),
        performanceWarning: undefined,
      });
      this.attachChapter(signature, chapter);
      this.updateUnitStates();
      if (chapter.persisted === false)
        this.emit({
          storageWarning: 'Audio is buffered for this session; browser storage is unavailable.',
        });
      return chapter;
    });
  }

  async clearPreparedAudio() {
    const id = this.doc?.id;
    this.stop();
    this.preparedEpoch++;
    this.prepared.clear();
    this.cache.clear();
    if (id) await removePreparedDocument(id);
    this.updateUnitStates();
  }
  private async generateChunk(start: number, g: number): Promise<Chunk> {
    if (!this.doc) throw new Error('Open a book first.');
    const section = this.index.words[start].section;
    let chapter = this.savedChapter(section);
    if (!chapter && this.playbackRevision) {
      chapter =
        (await this.inspectChapter(section, this.controller?.signal, this.playbackRevision)) ??
        undefined;
      if (g !== this.generation) throw abortError();
    }
    if (!chapter?.parts.some((part) => start >= part.start && start < part.end)) {
      const config = { ...this.settings },
        signal = this.controller!.signal;
      const revision = this.playbackRevision ?? (await this.synthesisIdentity(config, signal));
      if (
        g !== this.generation ||
        signal.aborted ||
        selectionKey(config) !== selectionKey(this.settings)
      )
        throw abortError();
      this.playbackRevision = revision;
      chapter = await this.ensurePreparedPassage(
        start,
        this.playbackEnd,
        this.hasStarted || start > this.playbackOrigin ? this.refillWordBudget() : 16,
        this.playbackRevision,
        config,
        signal,
        10,
      );
      if (g !== this.generation) throw abortError();
    }
    for (const cached of this.cache.values())
      if (
        cached.chapterKey === chapter.key &&
        start >= cached.start &&
        start < cached.end &&
        ((cached.result.timing === 'verified-passage' &&
          start === cached.start &&
          cached.end <= this.playbackEnd) ||
          cached.result.timings.some(
            (timing) =>
              timing.charEnd >
              (cached.range.wordOffsets.find((word) => word.index === start)?.start ?? Infinity),
          ))
      )
        return cached;
    const part = chapter.parts.find((item) => start >= item.start && start < item.end);
    if (!part) throw new Error('A prepared source interval is missing. Prepare the chapter again.');
    if (part.timing === 'verified-passage' && (start !== part.start || part.end > this.playbackEnd))
      return this.generatePassageSeek(start, chapter, part, g);
    const result = await readPreparedPart(chapter, part, this.controller?.signal);
    if (g !== this.generation) throw abortError();
    if (result.timing === 'verified-passage') {
      const chunk: Chunk = {
        start: part.start,
        end: part.end,
        range: getTextRange(this.doc, this.index, part.start, part.end),
        result,
        section,
        chapterTime: chapter.parts
          .slice(0, chapter.parts.indexOf(part))
          .reduce((sum, item) => sum + item.duration, 0),
        unitTime: this.playbackTimeAt(start),
        chapterKey: chapter.key,
      };
      this.remember(chunk);
      return chunk;
    }
    const fullRange = getTextRange(this.doc, this.index, part.start, part.end),
      first = fullRange.wordOffsets[start - part.start];
    const exact = (word: { start: number; end: number }) =>
      result.timings.find(
        (t) => t.charStart >= word.start && t.charStart < word.end && t.end > t.start,
      );
    const begins =
      exact(first) ||
      (!/[\p{L}\p{N}]/u.test(fullRange.text.slice(first.start, first.end))
        ? result.timings.find(
            (timing) => timing.charStart >= first.end && timing.end > timing.start,
          )
        : undefined);
    if (start > part.start && !begins)
      throw new Error(
        'This word has no independent speech timestamp. Choose the beginning of its spoken phrase.',
      );
    const from = start === part.start ? 0 : Math.floor(begins!.start * part.sampleRate);
    let end = Math.min(part.end, this.playbackEnd),
      to = part.frames;
    if (end < part.end) {
      const boundary = exact(fullRange.wordOffsets[end - part.start]);
      if (!boundary) throw new Error('This section boundary has no independent speech timestamp.');
      to = Math.floor(boundary.start * part.sampleRate);
    }
    for (let word = start + 1; word < end; word++) {
      const boundary = exact(fullRange.wordOffsets[word - part.start]);
      if (boundary && boundary.start - from / part.sampleRate >= 12) {
        end = word;
        to = Math.floor(boundary.start * part.sampleRate);
        break;
      }
    }
    const range = getTextRange(this.doc, this.index, start, end),
      charOffset = first.start - (range.wordOffsets[0]?.start || 0);
    if (fullRange.text.slice(charOffset, charOffset + range.text.length) !== range.text)
      throw new Error('Saved audio no longer matches the reader source.');
    const info = await audioInfo(result.audio),
      header = await result.audio.slice(0, 44).arrayBuffer();
    if (g !== this.generation) throw abortError();
    const view = new DataView(header),
      bytes = (to - from) * info.blockAlign;
    if (to <= from || String.fromCharCode(...new Uint8Array(header, 36, 4)) !== 'data')
      throw new Error('Saved audio has an invalid PCM boundary.');
    const padding = bytes % 2;
    view.setUint32(4, 36 + bytes + padding, true);
    view.setUint32(40, bytes, true);
    const duration = (to - from) / part.sampleRate,
      offset = from / part.sampleRate;
    const timings = result.timings
      .filter((t) => t.charStart >= charOffset && t.charEnd <= charOffset + range.text.length)
      .map((t) => ({
        start: Math.max(0, t.start - offset),
        end: Math.min(duration, t.end - offset),
        charStart: t.charStart - charOffset,
        charEnd: t.charEnd - charOffset,
      }))
      .filter((t) => t.end >= t.start);
    const audio = new Blob(
      [
        header,
        result.audio.slice(44 + from * info.blockAlign, 44 + to * info.blockAlign),
        ...(padding ? [new Uint8Array(1)] : []),
      ],
      { type: 'audio/wav' },
    );
    const chapterTime =
      chapter.parts
        .slice(0, chapter.parts.indexOf(part))
        .reduce((sum, item) => sum + item.duration, 0) + offset;
    const chunk: Chunk = {
      start,
      end,
      range,
      section,
      chapterTime,
      unitTime: this.playbackTimeAt(start),
      chapterKey: chapter.key,
      result: { ...result, audio, duration, timings },
    };
    this.remember(chunk);
    return chunk;
  }
  private async generatePassageSeek(
    start: number,
    chapter: PreparedChapter,
    part: PreparedPart,
    g: number,
  ): Promise<Chunk> {
    const config = { ...this.settings },
      signal = this.controller!.signal;
    const doc = this.doc!,
      index = this.index,
      revision = chapter.synthesisIdentity;
    let generated: Chunk | undefined;
    await this.inference(10, signal, async () => {
      signal.throwIfAborted();
      if (
        g !== this.generation ||
        doc !== this.doc ||
        selectionKey(config) !== selectionKey(this.settings)
      )
        throw abortError();
      const actual = await this.synthesisIdentity(config, signal);
      if (actual !== revision)
        throw new Error(
          'Load the same model to generate audio from this word. The saved passage has no word timing.',
        );
      let end = Math.min(part.end, this.playbackEnd, this.chunkEnd(start, 16));
      let range = getTextRange(doc, index, start, end),
        result: NarrationAudio;
      const began = performance.now();
      while (true) {
        this.emit({ synthesisRequests: (this.state.synthesisRequests ?? 0) + 1 });
        try {
          result = await synthesize(
            range.text,
            {
              endpoint: config.mode === 'hosted' ? '/api/voice' : config.endpoint,
              model: config.model,
              voice: config.voice,
              instruction: config.instruction,
            },
            signal,
          );
          signal.throwIfAborted();
          const runtime = JSON.parse(revision)[2] as string;
          if (
            config.mode === 'bridge' &&
            runtime.startsWith('cadence-native-v1:') &&
            result.synthesisIdentity !== runtime
          )
            throw new Error(
              'The local model changed during preparation. No mismatched audio was saved.',
            );
          if (result.duration > 60 && end - start > 1) throw new Error('PREPARATION_PHRASE_LIMIT');
          break;
        } catch (error) {
          signal.throwIfAborted();
          if (
            end - start <= 1 ||
            !/PREPARATION_PHRASE_LIMIT/.test(error instanceof Error ? error.message : String(error))
          )
            throw error;
          end = Math.min(
            part.end,
            this.playbackEnd,
            this.chunkEnd(start, Math.max(1, Math.floor((end - start) / 2))),
          );
          range = getTextRange(doc, index, start, end);
        }
      }
      const { normalized } = await validatePreparedPassage(
        { start, end, charOffset: 0, text: range.text, wordOffsets: range.wordOffsets, result },
        signal,
      );
      if (
        g !== this.generation ||
        doc !== this.doc ||
        selectionKey(config) !== selectionKey(this.settings)
      )
        throw abortError();
      generated = {
        start,
        end,
        range,
        result: normalized,
        section: index.words[start].section,
        chapterTime: 0,
        unitTime: this.nextPlaybackTime,
        chapterKey: chapter.key,
      };
      this.generationSamples.push({
        seconds: (performance.now() - began) / 1000,
        audioSeconds: normalized.duration,
        words: end - start,
      });
      if (this.generationSamples.length > 6) this.generationSamples.shift();
      this.emit({
        generationRtf:
          this.generationSamples.reduce((sum, sample) => sum + sample.seconds, 0) /
          this.generationSamples.reduce((sum, sample) => sum + sample.audioSeconds, 0),
        performanceWarning: undefined,
      });
      this.remember(generated);
      return chapter;
    });
    if (!generated || g !== this.generation) throw abortError();
    return generated;
  }
  private clearRefill() {
    if (this.refillTimer !== undefined) clearTimeout(this.refillTimer);
    this.refillTimer = undefined;
  }
  private bufferTarget() {
    return Math.min(30, 18 * this.settings.rate);
  }
  private refillWordBudget() {
    const lead = (this.audio?.snapshot(false).queuedSeconds ?? 0) / this.settings.rate;
    const samples = this.generationSamples;
    const words = samples.reduce((sum, sample) => sum + sample.words, 0);
    const seconds = samples.reduce((sum, sample) => sum + sample.seconds, 0);
    if (!words || seconds <= 0) return 16;
    // A 4-second first phrase must not immediately request a 13-second phrase.
    // Fit the next inference to measured remaining audio, with a scheduling margin.
    // A model slower than real time still reports an honest underrun; this does
    // not fabricate capacity or change the selected voice, precision or speed.
    if (lead <= 0) return 16;
    return Math.max(6, Math.min(45, Math.floor((lead * 0.75 * words) / seconds)));
  }
  private scheduleRefill(lead: number) {
    if (this.refillTimer !== undefined) return;
    const g = this.generation;
    const delay = Math.min(
      1000,
      Math.max(25, ((lead - this.bufferTarget()) / this.settings.rate) * 1000 + 25),
    );
    this.refillTimer = setTimeout(() => {
      this.refillTimer = undefined;
      if (g !== this.generation || !this.intentToPlay || this.disposed) return;
      this.refresh();
      this.ensurePump();
    }, delay);
  }
  private ensurePump() {
    if (
      this.pumpTask ||
      !this.intentToPlay ||
      this.settings.mode === 'system' ||
      this.disposed ||
      this.initializingAudio ||
      this.nextWord >= this.playbackEnd
    )
      return;
    const lead = this.audio?.snapshot(false).queuedSeconds ?? 0;
    if (lead >= this.bufferTarget()) {
      this.scheduleRefill(lead);
      return;
    }
    this.clearRefill();
    const g = this.generation,
      task = this.pump(g);
    this.pumpTask = task;
    void task.finally(() => {
      if (this.pumpTask === task) this.pumpTask = undefined;
      this.refresh();
      if (this.intentToPlay) this.ensurePump();
      this.runInference();
    });
  }
  private async pump(g: number, firstOnly = false) {
    try {
      while (
        g === this.generation &&
        this.intentToPlay &&
        this.audio &&
        this.nextWord < this.playbackEnd
      ) {
        if (this.audio.snapshot(false).queuedSeconds >= this.bufferTarget()) break;
        const start = this.nextWord,
          loaded = await this.generateChunk(start, g);
        const chunk = { ...loaded };
        if (g !== this.generation || !this.intentToPlay) return;
        const buffer = await this.audio.decode(chunk.result.audio);
        if (g !== this.generation || !this.intentToPlay) return;
        const channels = Array.from({ length: buffer.numberOfChannels }, (_, channel) =>
          buffer.getChannelData(channel),
        );
        const pcm = inspectPcm(
          {
            frames: buffer.length,
            channels: buffer.numberOfChannels,
            sampleRate: buffer.sampleRate,
            sample: (frame, channel) => channels[channel][frame],
          },
          chunk.range.text,
          chunk.result.timings,
        );
        recordNarrationEvidence(
          {
            stage: 'decoded-playback',
            sourceText: chunk.range.text,
            sourceStart: chunk.start,
            sourceEnd: chunk.end,
            model: chunk.result.model,
            timing: chunk.result.timing,
            timings: chunk.result.timings,
            pcm,
          },
          chunk.result.audio,
        );
        assertPcmSpeech(pcm, chunk.range.text);
        const sourceOffset =
          chunk.range.wordOffsets.find((word) => word.index === start)?.start ?? 0;
        const timing = chunk.result.timings.find((item) => item.charEnd > sourceOffset);
        const offset =
          start > chunk.start && timing
            ? Math.max(0, Math.min(timing.start, buffer.duration - 1 / buffer.sampleRate))
            : 0;
        chunk.unitTime = this.nextPlaybackTime - offset;
        const id = this.nextId++;
        this.queue.set(id, chunk);
        this.nextWord = chunk.end;
        this.nextPlaybackTime += buffer.duration - offset;
        this.audio.append(id, buffer, offset);
        protectPreparedSessionRange(this, this.doc?.id, this.nextWord, this.playbackEnd);
        if (firstOnly) break;
        if (!this.initializingAudio) {
          this.emit({
            status: this.audio.snapshot(false).running ? 'playing' : 'loading',
            timing: this.timingLabel(chunk),
          });
          this.tick();
        }
      }
      this.refresh();
    } catch (error) {
      this.fail(error, g);
    }
  }
  private timingLabel(chunk: Chunk) {
    return chunk.result.timing === 'verified-passage'
      ? 'Passage audio · no word timing'
      : chunk.result.timing === 'forced-alignment'
        ? 'Forced-aligned words'
        : 'Model word timing';
  }
  private onAudioChange() {
    this.refresh();
    if (this.intentToPlay) this.ensurePump();
  }
  private refresh() {
    if (!this.audio) return;
    const snapshot = this.audio.snapshot();
    for (const id of snapshot.completed) this.queue.delete(id);
    const current = snapshot.position ? this.queue.get(snapshot.position.id) : undefined;
    if (current && snapshot.position) {
      this.current = current;
      const time = snapshot.position.time,
        word = this.wordAt(current, time),
        patch: Partial<PlaybackState> = {};
      const granularity = current.result.timing === 'verified-passage' ? 'passage' : 'word';
      if (this.state.timingGranularity !== granularity) patch.timingGranularity = granularity;
      if (this.state.timing !== this.timingLabel(current) && snapshot.running)
        patch.timing = this.timingLabel(current);
      if (word !== this.state.word) patch.word = word;
      if (Math.abs(time - this.state.elapsed) > 0.08) patch.elapsed = time;
      const chapterElapsed = current.unitTime + time;
      if (
        this.state.chapterElapsed === undefined ||
        Math.abs(chapterElapsed - this.state.chapterElapsed) > 0.08
      )
        patch.chapterElapsed = chapterElapsed;
      if (Math.abs(snapshot.queuedSeconds - (this.state.bufferedSeconds ?? 0)) > 0.2)
        patch.bufferedSeconds = snapshot.queuedSeconds;
      if (snapshot.position.audible && snapshot.running && this.intentToPlay) {
        if (this.state.startupMs === undefined)
          patch.startupMs = performance.now() - this.clickedAt;
        this.hasStarted = true;
        this.waitingForAudio = false;
      }
      if (
        this.intentToPlay &&
        !this.initializingAudio &&
        this.state.status === 'loading' &&
        snapshot.position.started
      ) {
        patch.status = 'playing';
        patch.timing = this.timingLabel(current);
      }
      if (this.intentToPlay && !this.initializingAudio && !snapshot.running) {
        patch.status = 'loading';
        patch.timing = 'Audio suspended';
      }
      if (Object.keys(patch).length) this.emit(patch);
    } else if (this.intentToPlay && !this.initializingAudio && this.settings.mode !== 'system') {
      if (this.nextWord >= this.playbackEnd && !this.pumpTask) {
        this.intentToPlay = false;
        this.clearRefill();
        this.audio.idle();
        protectPreparedSessionRange(this);
        this.runInference();
        this.emit({
          status: 'ended',
          timingGranularity: 'word',
          word: Math.max(0, this.playbackEnd - 1),
          bufferedSeconds: 0,
          chapterElapsed: this.nextPlaybackTime,
          timing: this.playbackEnd >= this.index.words.length ? 'Finished' : 'Section finished',
        });
        cancelAnimationFrame(this.frame);
      } else if (!this.waitingForAudio) {
        this.waitingForAudio = true;
        this.emit({
          status: 'loading',
          bufferedSeconds: 0,
          underflows: (this.state.underflows ?? 0) + (this.hasStarted ? 1 : 0),
          timing: 'Buffering…',
        });
      }
    }
  }
  private timingAt(timings: NarrationAudio['timings'], time: number) {
    let lo = 0,
      hi = timings.length - 1,
      found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (timings[mid].start <= time) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return timings[Math.max(0, found)];
  }
  private wordAt(chunk: Chunk, time: number) {
    const timing = this.timingAt(chunk.result.timings, time);
    if (!timing) return chunk.start;
    let word = chunk.range.wordOffsets[0]?.index ?? chunk.start;
    for (const item of chunk.range.wordOffsets) {
      if (item.start <= timing.charStart) word = item.index;
      else break;
    }
    return word;
  }
  private tick() {
    cancelAnimationFrame(this.frame);
    if (!this.intentToPlay || this.settings.mode === 'system') return;
    this.refresh();
    this.frame = requestAnimationFrame(() => {
      this.refresh();
      this.ensurePump();
      this.tick();
    });
  }
  private speakSystem(start: number, g: number) {
    if (!this.doc) return;
    if (start >= this.playbackEnd) {
      this.intentToPlay = false;
      this.emit({
        status: 'ended',
        word: this.playbackEnd - 1,
        timing: this.playbackEnd >= this.index.words.length ? 'Finished' : 'Section finished',
      });
      return;
    }
    if (typeof speechSynthesis === 'undefined') {
      this.fail(
        new Error(
          'This browser does not support system speech. Choose an in-browser voice or connect a local model.',
        ),
        g,
      );
      return;
    }
    const voices = speechSynthesis.getVoices();
    if (!voices.length) {
      this.fail(
        new Error(
          'No system voices are available in this browser. Choose an in-browser voice, or use a downloaded Mac voice in Safari or Chrome.',
        ),
        g,
      );
      return;
    }
    const end = Math.min(this.playbackEnd, this.chunkEnd(start, 60)),
      range = getTextRange(this.doc, this.index, start, end);
    const utterance = new SpeechSynthesisUtterance(range.text);
    this.utterance = utterance;
    utterance.voice =
      voices.find((voice) => voice.voiceURI === this.settings.systemVoice) ||
      voices.find((voice) => voice.lang.startsWith('en') && voice.localService) ||
      voices[0];
    utterance.lang = utterance.voice.lang;
    utterance.rate = this.settings.rate;
    utterance.volume = this.settings.volume;
    let boundaries = 0;
    utterance.onstart = () => {
      if (g !== this.generation) return;
      this.emit({
        status: 'playing',
        startupMs: this.state.startupMs ?? performance.now() - this.clickedAt,
        timing: 'Waiting for voice boundaries…',
      });
      this.timeout = setTimeout(() => {
        if (g === this.generation && !boundaries)
          this.emit({ timing: 'This voice provides no word timing' });
      }, 2500);
    };
    utterance.onboundary = (event) => {
      if (g !== this.generation || event.name !== 'word') return;
      boundaries++;
      let word = start;
      for (const item of range.wordOffsets) {
        if (item.start <= event.charIndex) word = item.index;
        else break;
      }
      this.emit({ word, timing: 'Voice word boundaries', elapsed: event.elapsedTime });
    };
    utterance.onend = () => {
      if (g !== this.generation) return;
      if (this.timeout) clearTimeout(this.timeout);
      this.utterance = undefined;
      this.speakSystem(end, g);
    };
    utterance.onerror = (event) => {
      if (g !== this.generation || ['interrupted', 'canceled'].includes(event.error)) return;
      this.fail(
        new Error(`System voice could not play (${event.error}). Choose another voice.`),
        g,
      );
    };
    speechSynthesis.resume();
    speechSynthesis.speak(utterance);
  }
  private fail(error: unknown, g: number) {
    if (g !== this.generation || (error instanceof DOMException && error.name === 'AbortError'))
      return;
    const message = error instanceof Error ? error.message : String(error);
    const preparation = this.prepareState;
    this.stop(false);
    if (preparation.status === 'error') {
      this.prepareState = preparation;
      this.prepareNotify({ ...preparation });
    }
    this.emit({ status: 'error', error: message, timing: 'Playback stopped' });
  }
  dispose() {
    this.disposed = true;
    this.stop();
    this.preparedEpoch++;
    this.audio?.dispose();
    this.audio = undefined;
    this.cache.clear();
    this.prepared.clear();
  }
}
