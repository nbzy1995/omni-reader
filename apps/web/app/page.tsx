'use client';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Plus,
  Search,
  Settings2,
  ChevronLeft,
  ChevronRight,
  X,
  Play,
  Pause,
  Volume2,
  VolumeX,
  SkipBack,
  SkipForward,
  RotateCcw,
  RotateCw,
  CornerUpLeft,
  Bookmark,
  Headphones,
  Upload,
  Link as LinkIcon,
  FileText,
  List,
  Keyboard,
  PanelLeftClose,
  PanelLeftOpen,
  LoaderCircle,
  Sun,
  Moon,
  Trash2,
  Download,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';
import { importFile, importArticle, indexDocument } from '@/lib/reader/documents';
import { listRecords, saveRecord, savePosition, deleteRecord } from '@/lib/reader/storage';
import {
  ReaderPlayback,
  type PlaybackState,
  type PlayerSettings,
  type PreparationState,
  type PreparationQueueState,
} from '@/lib/reader/playback';
import { getReadingUnits, readingUnitAt } from '@/lib/reader/outline';
import { prepareHostedVoice } from '@/lib/reader/provider';
import { ModelControls } from '@/components/model-controls';
import { PlaybackEvidence } from '@/components/playback-evidence';
import { ReadingOutline } from '@/components/reading-outline';
import { PaneResizeHandle } from '@/components/pane-resize-handle';
import { AudioBufferTrack } from '@/components/audio-buffer-track';
import {
  buildPages,
  pageForWord,
  readingAnchor,
  isSectionStart,
  blockPageSlice,
  pageForUnindexedBlock,
  sourceTitleBlock,
  type ReaderPage,
} from '@/lib/reader/presentation';
import {
  DEFAULT_READER_PREFERENCES,
  READER_PREFERENCES_KEY,
  READING_FONTS,
  readReaderPreferences,
  type ReaderPreferences,
  type PaneName,
  type ReadingFont,
} from '@/lib/reader/preferences';
import { newPageGesture, pageWheelGesture } from '@/lib/reader/page-gestures';
import { removePreparedDocument } from '@/lib/reader/prepared-audio';
import { NativeModelManager, type ModelAction, type ModelState } from '@/lib/reader/model-manager';
import {
  defaultNativeEndpoint,
  endpointsForMode,
  restoreNativeEndpoint,
} from '@/lib/reader/native-endpoint';
import {
  BROWSER_VOICE_MODELS,
  browserVoicesForModel,
  subscribeBrowserVoice,
  inspectBrowserVoice,
  installBrowserVoice,
  loadBrowserVoice,
  unloadBrowserVoice,
  removeBrowserVoice,
  cancelBrowserVoiceInstallation,
  type BrowserVoiceState,
} from '@/lib/reader/browser-voice';
import type { ReadingDocument, LibraryRecord, ReadingBlock, ReadingUnit } from '@/lib/reader/types';

const DEFAULT_SETTINGS: PlayerSettings = {
  mode: 'browser',
  endpoint: 'http://127.0.0.1:8765',
  nativeEndpoint: defaultNativeEndpoint(),
  model: 'kokoro-q8',
  voice: 'af_heart',
  systemVoice: '',
  rate: 1,
  volume: 1,
  instruction: '',
};
const BASE_STATE: PlaybackState = { status: 'idle', word: 0, timing: 'Ready', elapsed: 0 };
interface HostedVoices {
  available: boolean;
  models: { id: string; label: string }[];
  voices: { id: string; label: string }[];
}
function emptyVoiceState(model: string): BrowserVoiceState {
  return {
    model,
    status: 'not-installed',
    progress: 0,
    downloadedBytes: 0,
    totalBytes: BROWSER_VOICE_MODELS.find((item) => item.id === model)?.bytes || 0,
  };
}
function readableTime(s: number) {
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}
function modelLabel(s: PlayerSettings, hostedModels: HostedVoices['models']) {
  return s.mode === 'system'
    ? 'System voice'
    : s.mode === 'hosted'
      ? hostedModels.find((model) => model.id === s.model)?.label || s.model
      : s.mode === 'browser'
        ? BROWSER_VOICE_MODELS.find((model) => model.id === s.model)?.label || s.model
        : s.model === 'qwen3-0.6b'
          ? 'Qwen3-TTS 0.6B'
          : s.model === 'qwen3-1.7b'
            ? 'Qwen3-TTS 1.7B'
            : 'Kokoro · local server';
}

export default function ReaderApp() {
  const [qaMode, setQaMode] = useState(false);
  const [preparation, setPreparation] = useState<PreparationState>({
    status: 'idle',
    scope: 'chapter',
    section: 0,
    completed: 0,
    total: 0,
  });
  const [preparationQueue, setPreparationQueue] = useState<PreparationQueueState>({ units: [] });
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [readerPreferences, setReaderPreferences] = useState<ReaderPreferences>(
    DEFAULT_READER_PREFERENCES,
  );
  const [typographyOpen, setTypographyOpen] = useState(false);
  const [epubAvailable, setEpubAvailable] = useState<boolean | null>(null);
  const [pageDirection, setPageDirection] = useState(1);
  const typographyControl = useRef<HTMLDivElement>(null);
  const typographyButton = useRef<HTMLButtonElement>(null);
  const smallerTypeButton = useRef<HTMLButtonElement>(null);
  const [ready, setReady] = useState(false),
    [records, setRecords] = useState<LibraryRecord[]>([]),
    [activeId, setActiveId] = useState('alice-sample');
  const [state, setState] = useState<PlaybackState>(BASE_STATE),
    [settings, setSettings] = useState<PlayerSettings>(DEFAULT_SETTINGS),
    [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [viewPage, setViewPage] = useState(0),
    [budget, setBudget] = useState(160),
    [follow, setFollow] = useState(true),
    [dark, setDark] = useState(false),
    [focus, setFocus] = useState(false);
  const [modal, setModal] = useState<'import' | 'help' | null>(null),
    [importTab, setImportTab] = useState<'file' | 'url' | 'text'>('file'),
    [url, setUrl] = useState(''),
    [paste, setPaste] = useState('');
  const [busy, setBusy] = useState(''),
    [notice, setNotice] = useState(''),
    [error, setError] = useState(''),
    [voiceOpen, setVoiceOpen] = useState(true);
  const [history, setHistory] = useState<number[]>([]),
    [searchOpen, setSearchOpen] = useState(false),
    [query, setQuery] = useState(''),
    [connectionText, setConnectionText] = useState('');
  const [menu, setMenu] = useState<{ x: number; y: number; word: number } | null>(null),
    [drag, setDrag] = useState(false),
    [displaySection, setDisplaySection] = useState<number | null>(null);
  const [browserVoice, setBrowserVoice] = useState<BrowserVoiceState>(() =>
    emptyVoiceState(DEFAULT_SETTINGS.model),
  );
  const [nativeVoice, setNativeVoice] = useState<ModelState>({
    model: '',
    status: 'checking',
    progress: 0,
  });
  const nativeStateRef = useRef(nativeVoice);
  nativeStateRef.current = nativeVoice;
  const nativeManager = useRef<NativeModelManager | null>(null);
  if (!nativeManager.current) nativeManager.current = new NativeModelManager();
  const [hosted, setHosted] = useState<HostedVoices>({ available: false, models: [], voices: [] });
  const [hostedChecked, setHostedChecked] = useState(false);
  const browserModelRef = useRef(DEFAULT_SETTINGS.model);
  const browserStateSequence = useRef(0);
  const browserActionSequence = useRef(0);
  browserModelRef.current = settings.mode === 'browser' ? settings.model : '';
  const player = useRef<ReaderPlayback | null>(null),
    fileInput = useRef<HTMLInputElement>(null),
    sheet = useRef<HTMLDivElement>(null),
    searchInput = useRef<HTMLInputElement>(null),
    activeRef = useRef<LibraryRecord | undefined>(undefined),
    stateRef = useRef(state);
  const active = records.find((r) => r.document.id === activeId);
  activeRef.current = active;
  stateRef.current = state;
  const doc = active?.document;
  const index = useMemo(
    () => (doc ? indexDocument(doc) : { words: [], sectionStarts: [], blockWords: {} }),
    [doc],
  );
  const units = useMemo(() => (doc ? getReadingUnits(doc, index) : []), [doc, index]);
  const pages = useMemo(() => (doc ? buildPages(doc, index, budget) : []), [doc, index, budget]);
  const page = pages[viewPage] || pages[0];
  const section = doc && page ? doc.sections[page.section] : undefined;
  const fontSize = readerPreferences.fontSize;
  const readingFont = READING_FONTS.find((font) => font.id === readerPreferences.fontFamily)!;
  const titleBlock = doc && page ? sourceTitleBlock(doc, page.section) : undefined;
  const presentation = useRef<{
    doc?: string;
    pages: ReaderPage[];
    viewPage: number;
    word: number;
  }>({ pages: [], viewPage: 0, word: 0 });
  const wheelGesture = useRef(newPageGesture());
  const pageTurn = useRef<(direction: number) => void>(() => {});
  const readingUnit = readingUnitAt(units, state.word);
  const visibleUnit = readingUnitAt(
    units,
    page && state.word >= page.start && state.word < page.end
      ? state.word
      : (page?.start ?? state.word),
  );
  const activePreparation = preparationQueue.units.find(
    (unit) => unit.id === preparationQueue.activeUnitId,
  );
  const queuedUnits = preparationQueue.units.filter((unit) => unit.status === 'queued');
  const readyUnits = preparationQueue.units.filter((unit) => unit.status === 'ready');
  const isPlaying = state.status === 'playing' || state.status === 'loading';
  const progress = index.words.length > 1 ? (state.word / (index.words.length - 1)) * 100 : 0;
  const searchHits = useMemo(() => {
    if (!doc || query.trim().length < 2) return [];
    const hits: { word: number; preview: string; section: string }[] = [];
    const q = query.toLocaleLowerCase();
    doc.sections.forEach((s, si) =>
      s.blocks.forEach((b, bi) => {
        let at = -1;
        while ((at = b.text.toLocaleLowerCase().indexOf(q, at + 1)) >= 0 && hits.length < 40) {
          const ws = index.blockWords[`${si}:${bi}`] || [];
          const w = ws.find((w) => w.end > at);
          if (w)
            hits.push({
              word: w.index,
              preview: b.text.slice(Math.max(0, at - 35), at + q.length + 65),
              section: s.title,
            });
        }
      }),
    );
    return hits;
  }, [doc, index, query]);
  const toast = useCallback((msg: string) => {
    setNotice(msg);
  }, []);
  const hostedUnavailable =
    settings.mode === 'hosted' &&
    hostedChecked &&
    (!hosted.available || !hosted.models.some((model) => model.id === settings.model));
  const browserUnavailable =
    settings.mode === 'browser' &&
    !BROWSER_VOICE_MODELS.some((model) => model.id === settings.model);
  const nativeVoices =
    nativeVoice.model === settings.model && nativeVoice.voices?.length
      ? nativeVoice.voices
      : settings.model.startsWith('qwen')
        ? ['Ryan', 'Aiden', 'Vivian', 'Serena', 'Dylan', 'Eric', 'Uncle_Fu', 'Ono_Anna', 'Sohee']
        : ['af_heart', 'af_bella', 'af_nicole', 'am_michael', 'am_fenrir', 'bf_emma', 'bm_george'];
  const browserReady =
    !hostedUnavailable &&
    !browserUnavailable &&
    (settings.mode === 'bridge'
      ? nativeVoice.model === settings.model && nativeVoice.status === 'ready'
      : settings.mode !== 'browser' ||
        (browserVoice.model === settings.model && browserVoice.status === 'ready'));
  const canStartAt = (word: number) => {
    if (browserUnavailable) return false;
    if (
      browserReady ||
      (settings.mode === 'browser' &&
        browserVoice.model === settings.model &&
        browserVoice.status === 'installed')
    )
      return true;
    const p = player.current;
    const prepared =
      settings.mode !== 'system' &&
      p?.doc?.id === doc?.id &&
      (['mode', 'endpoint', 'model', 'voice', 'instruction'] as const).every(
        (key) => p?.settings[key] === settings[key],
      ) &&
      p?.canPlayPrepared(word);
    return !!prepared;
  };
  const browserCanStart = canStartAt(state.word);
  const reportVoiceError = (model: string, cause: unknown) => {
    if (cause && typeof cause === 'object' && 'name' in cause && cause.name === 'AbortError')
      return;
    if (browserModelRef.current === model)
      setBrowserVoice((current) => ({
        ...current,
        model,
        status: 'error',
        error: cause instanceof Error ? cause.message : String(cause),
      }));
  };
  const runBrowserAction = (action: 'install' | 'load' | 'remove') => {
    if (
      settings.mode !== 'browser' ||
      !BROWSER_VOICE_MODELS.some((model) => model.id === settings.model)
    ) {
      setVoiceOpen(true);
      return;
    }
    const { model, voice } = settings,
      sequence = ++browserActionSequence.current;
    if (action === 'remove') {
      player.current?.stop();
      unloadBrowserVoice();
    }
    const task =
      action === 'install'
        ? installBrowserVoice(model, voice)
        : action === 'load'
          ? loadBrowserVoice(model, voice)
          : removeBrowserVoice(model);
    void task.catch((cause) => {
      if (sequence === browserActionSequence.current) reportVoiceError(model, cause);
    });
  };
  const cancelBrowserAction = () => {
    browserActionSequence.current++;
    player.current?.stop();
    cancelBrowserVoiceInstallation();
    unloadBrowserVoice();
    const model = settings.model,
      sequence = browserStateSequence.current;
    void inspectBrowserVoice(model)
      .then((next) => {
        if (browserModelRef.current === model && sequence === browserStateSequence.current)
          setBrowserVoice(next);
      })
      .catch((cause) => {
        if (sequence === browserStateSequence.current) reportVoiceError(model, cause);
      });
  };
  const selectModel = (value: string) => {
    nativeManager.current?.detach(true);
    browserActionSequence.current++;
    player.current?.stop();
    cancelBrowserVoiceInstallation();
    unloadBrowserVoice();
    setConnectionText('');
    if (value === 'system') {
      setSettings((current) => ({ ...current, mode: 'system' }));
      return;
    }
    const [mode, model] = value.split(':');
    const nextMode = mode as 'browser' | 'bridge' | 'hosted';
    if (nextMode === 'browser') setBrowserVoice(emptyVoiceState(model));
    setSettings((current) => ({
      ...current,
      mode: nextMode,
      model,
      voice:
        nextMode === 'hosted'
          ? hosted.voices[0]?.id || 'af_heart'
          : nextMode === 'browser'
            ? browserVoicesForModel(model)[0].id
            : model.startsWith('qwen')
              ? 'Ryan'
              : 'af_heart',
      ...endpointsForMode(current, nextMode),
    }));
  };
  const runModelAction = (action: ModelAction) => {
    if (settings.mode === 'bridge') {
      if (action !== 'retry' || nativeVoice.retryAction) player.current?.stop();
      void nativeManager.current?.act(action);
      return;
    }
    if (action === 'cancel') {
      cancelBrowserAction();
      return;
    }
    if (action === 'unload') {
      player.current?.stop();
      unloadBrowserVoice();
      return;
    }
    if (action === 'retry') {
      void inspectBrowserVoice(settings.model)
        .then(setBrowserVoice)
        .catch((cause) => reportVoiceError(settings.model, cause));
      return;
    }
    runBrowserAction(action);
  };
  const togglePlayback = () => {
    if (!isPlaying && !browserCanStart) {
      setVoiceOpen(true);
      return;
    }
    void player.current?.toggle();
  };
  useEffect(
    () =>
      subscribeBrowserVoice((next) => {
        if (next.model === browserModelRef.current) {
          browserStateSequence.current++;
          setBrowserVoice(next);
        }
      }),
    [],
  );
  useEffect(() => {
    if (
      settings.mode !== 'browser' ||
      !BROWSER_VOICE_MODELS.some((model) => model.id === settings.model)
    )
      return;
    const model = settings.model,
      sequence = browserStateSequence.current;
    let alive = true;
    setBrowserVoice(emptyVoiceState(model));
    void inspectBrowserVoice(model)
      .then((next) => {
        if (alive && browserModelRef.current === model && sequence === browserStateSequence.current)
          setBrowserVoice(next);
      })
      .catch((cause) => {
        if (alive && sequence === browserStateSequence.current) reportVoiceError(model, cause);
      });
    return () => {
      alive = false;
    };
  }, [settings.mode, settings.model]);
  useEffect(() => {
    if (settings.mode !== 'bridge') return;
    void nativeManager.current?.inspect(
      { endpoint: settings.endpoint, model: settings.model, voice: settings.voice },
      setNativeVoice,
    );
    return () => nativeManager.current?.detach(true);
  }, [settings.mode, settings.model, settings.endpoint]);
  useEffect(() => {
    nativeManager.current?.setVoice(settings.voice);
  }, [settings.voice]);
  useEffect(() => {
    if (
      settings.mode === 'bridge' &&
      state.status === 'error' &&
      nativeStateRef.current.status === 'ready'
    )
      void nativeManager.current?.refresh();
  }, [state.status, state.error, settings.mode, settings.model, settings.endpoint]);
  useEffect(() => {
    if (settings.mode !== 'bridge') return;
    const refresh = () => {
      if (
        document.visibilityState === 'visible' &&
        !['checking', 'installing', 'loading'].includes(nativeStateRef.current.status)
      )
        void nativeManager.current?.refresh();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [settings.mode]);
  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/voices', { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const data = (await response.json()) as {
          hosted?: { available?: unknown; models?: unknown[]; voices?: unknown[] };
        };
        const next = data?.hosted;
        if (next?.available === true && Array.isArray(next.models) && Array.isArray(next.voices)) {
          const valid = (items: unknown[]) =>
            items.filter(
              (item): item is { id: string; label: string } =>
                !!item &&
                typeof item === 'object' &&
                typeof (item as { id?: unknown }).id === 'string' &&
                typeof (item as { label?: unknown }).label === 'string',
            );
          setHosted({ available: true, models: valid(next.models), voices: valid(next.voices) });
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted) setHostedChecked(true);
      });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (settings.mode !== 'hosted' || settings.model !== 'kokoro' || !hosted.available) return;
    const controller = new AbortController();
    setConnectionText('Loading voice…');
    void prepareHostedVoice(
      { endpoint: '/api/voice', model: settings.model, voice: settings.voice },
      controller.signal,
    )
      .then(() => {
        if (!controller.signal.aborted) setConnectionText('Ready');
      })
      .catch((cause) => {
        if (!controller.signal.aborted)
          setConnectionText(cause instanceof Error ? cause.message : 'Could not load the voice.');
      });
    return () => controller.abort();
  }, [settings.mode, settings.model, settings.voice, hosted.available]);
  useEffect(() => {
    if (notice) {
      const t = setTimeout(() => setNotice(''), 4500);
      return () => clearTimeout(t);
    }
  }, [notice]);
  useEffect(() => {
    if (process.env.NODE_ENV === 'development')
      setQaMode(new URLSearchParams(location.search).has('qa'));
    const p = new ReaderPlayback(setState, setPreparation, setPreparationQueue);
    player.current = p;
    const loadVoices = () =>
      setVoices(typeof speechSynthesis === 'undefined' ? [] : speechSynthesis.getVoices());
    loadVoices();
    if (typeof speechSynthesis !== 'undefined')
      speechSynthesis.addEventListener('voiceschanged', loadVoices);
    let alive = true;
    (async () => {
      let saved: LibraryRecord[] = [];
      try {
        saved = await listRecords();
      } catch {
        setNotice(
          'Browser storage is unavailable. Keep this tab open to keep your imported books.',
        );
      }
      const oldSample = saved.find((r) => r.document.id === 'alice-demo');
      let sampleRemoved = false;
      try {
        sampleRemoved = localStorage.getItem('cadence:sample-removed') === 'true';
      } catch {}
      if (!sampleRemoved && !saved.some((r) => r.document.id === 'alice-sample')) {
        try {
          const response = await fetch('/samples/alice-excerpt.txt');
          if (!response.ok) throw new Error('Sample unavailable');
          const text = await response.text();
          const sample: ReadingDocument = {
            id: 'alice-sample',
            title: 'Alice’s Adventures in Wonderland',
            author: 'Lewis Carroll',
            format: 'text',
            importedAt: Date.now(),
            warnings: [],
            sections: [
              {
                id: 'chapter-1',
                title: 'Down the Rabbit-Hole',
                blocks: text
                  .split(/\n\n/)
                  .filter(Boolean)
                  .map((text, i) => ({ id: `sample-${i}`, kind: 'paragraph', text })),
              },
            ],
          };
          let position = oldSample?.position || 0;
          try {
            position = Number(localStorage.getItem('cadence:pos:alice-demo')) || position;
          } catch {}
          const r: LibraryRecord = {
            document: sample,
            position,
            updatedAt: Date.now(),
            bookmarks: oldSample?.bookmarks || [],
          };
          saved.unshift(r);
          await saveRecord(r).catch(() => {});
        } catch {
          /* An unavailable sample must not prevent opening the user's library. */
        }
      }
      saved = saved.filter((r) => r.document.id !== 'alice-demo');
      if (oldSample) await deleteRecord('alice-demo').catch(() => {});
      if (!alive) return;
      let activeId = 'alice-sample';
      try {
        activeId = localStorage.getItem('cadence:active') || activeId;
        if (activeId === 'alice-demo') activeId = 'alice-sample';
        const stored = localStorage.getItem('cadence:settings');
        if (stored) {
          const parsed = JSON.parse(stored);
          const restored = {
            ...DEFAULT_SETTINGS,
            ...parsed,
            nativeEndpoint: restoreNativeEndpoint(parsed),
          };
          if (restored.mode === 'bridge' && typeof parsed?.endpoint !== 'string')
            restored.endpoint = restored.nativeEndpoint;
          if (!['browser', 'hosted', 'system', 'bridge'].includes(restored.mode))
            restored.mode = 'browser';
          if (typeof restored.model !== 'string' || !restored.model.trim())
            restored.model = 'Unknown model';
          setSettings(restored);
        }
        const presentationSettings = readReaderPreferences(localStorage);
        setReaderPreferences(presentationSettings);
        setFocus(presentationSettings.sidebarHidden);
        setVoiceOpen(!presentationSettings.voiceHidden);
        setDark(localStorage.getItem('cadence:theme') === 'dark');
      } catch {}
      saved = saved.map((r) => {
        try {
          return {
            ...r,
            position:
              localStorage.getItem(`cadence:pos:${r.document.id}`) !== null
                ? Number(localStorage.getItem(`cadence:pos:${r.document.id}`))
                : r.position,
          };
        } catch {
          return r;
        }
      });
      setRecords(saved);
      setActiveId(
        saved.some((r) => r.document.id === activeId) ? activeId : saved[0]?.document.id || '',
      );
      setReady(true);
    })();
    return () => {
      alive = false;
      nativeManager.current?.detach(true);
      p.dispose();
      cancelBrowserVoiceInstallation();
      unloadBrowserVoice();
      if (typeof speechSynthesis !== 'undefined')
        speechSynthesis.removeEventListener('voiceschanged', loadVoices);
    };
  }, []);
  useEffect(() => {
    if (!player.current) return;
    if (!doc) {
      player.current.cancelPreparation();
      player.current.stop();
      player.current.doc = null;
      player.current.index = { words: [], sectionStarts: [], blockWords: {} };
      setState(BASE_STATE);
      return;
    }
    const restoredWord = active?.position || 0;
    const restoredPage = pageForWord(pages, restoredWord);
    // A document load and its first measured reflow can commit together. Seed the
    // anchor from the saved source position before the resize effect runs.
    presentation.current = { doc: doc.id, pages, viewPage: restoredPage, word: restoredWord };
    player.current.load(doc, index, restoredWord);
    setHistory([]);
    setDisplaySection(null);
    setViewPage(restoredPage);
    try {
      localStorage.setItem('cadence:active', doc.id);
    } catch {}
  }, [doc, index]); // Position updates preserve the document; reimport refreshes its outline.
  useEffect(() => {
    player.current?.configure(settings);
    if (ready)
      try {
        localStorage.setItem('cadence:settings', JSON.stringify(settings));
      } catch {}
  }, [settings, ready]);
  useEffect(() => {
    if (!doc) return;
    if (
      (follow && state.status === 'playing') ||
      ((state.status === 'paused' || state.status === 'loading') && displaySection === null)
    ) {
      setDisplaySection(null);
      setViewPage(pageForWord(pages, state.word));
    }
  }, [state.word, state.status, doc?.id, follow]);
  useLayoutEffect(() => {
    const previous = presentation.current;
    let nextPage = viewPage;
    if (previous.doc === doc?.id && previous.pages !== pages) {
      const anchor = readingAnchor(previous.pages[previous.viewPage], previous.word);
      nextPage = pageForWord(pages, anchor.word, anchor.section);
      setViewPage(nextPage);
    }
    presentation.current = { doc: doc?.id, pages, viewPage: nextPage, word: state.word };
  }, [pages, viewPage, doc?.id, state.word]);
  useEffect(() => {
    sheet.current?.scrollTo({ top: 0, behavior: 'instant' });
  }, [viewPage, doc?.id]);
  useEffect(() => {
    const el = sheet.current;
    if (!el) return;
    const update = () => {
      const r = el.getBoundingClientRect();
      const lines = Math.max(3, (r.height - 150) / (fontSize * 1.8));
      const chars = Math.max(22, (Math.min(r.width, 760) - 100) / (fontSize * readingFont.width));
      setBudget(Math.max(35, Math.min(270, Math.floor((lines * chars) / 6.5))));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ready, fontSize, readingFont.id, focus, voiceOpen]);
  useEffect(() => {
    if (!ready) return;
    try {
      localStorage.setItem('cadence:font', String(fontSize));
      localStorage.setItem('cadence:theme', dark ? 'dark' : 'light');
      localStorage.setItem(
        READER_PREFERENCES_KEY,
        JSON.stringify({
          ...readerPreferences,
          sidebarHidden: focus,
          voiceHidden: !voiceOpen,
        }),
      );
    } catch {}
  }, [readerPreferences, dark, focus, voiceOpen, ready]);
  useEffect(() => {
    let active = true;
    void fetch('/samples/availability.json', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) return;
        const availability = await response.json();
        if (active && typeof availability.epub?.available === 'boolean')
          setEpubAvailable(availability.epub.available);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    if (!typographyOpen) return;
    smallerTypeButton.current?.focus();
    const outside = (event: PointerEvent) => {
      if (!typographyControl.current?.contains(event.target as Node)) setTypographyOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [typographyOpen]);
  useEffect(() => {
    const surface = sheet.current;
    if (!surface) return;
    const onWheel = (event: WheelEvent) => {
      const selection = window.getSelection();
      const result = pageWheelGesture(wheelGesture.current, {
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        deltaMode: event.deltaMode,
        at: performance.now(),
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        selecting: Boolean(selection && !selection.isCollapsed),
        interactive: Boolean(
          (event.target as HTMLElement)?.closest(
            'input, textarea, select, a, button, [contenteditable="true"]',
          ),
        ),
      });
      wheelGesture.current = result.state;
      if (result.consume) event.preventDefault();
      if (result.turn) pageTurn.current(result.turn);
    };
    surface.addEventListener('wheel', onWheel, { passive: false });
    return () => surface.removeEventListener('wheel', onWheel);
  }, [ready]);
  useEffect(() => {
    if (state.status === 'playing' && follow) {
      const el = sheet.current?.querySelector(`[data-word="${state.word}"]`);
      if (el) {
        const bounds = el.getBoundingClientRect(),
          container = sheet.current!.getBoundingClientRect();
        if (bounds.bottom > container.bottom - 30 || bounds.top < container.top + 20)
          el.scrollIntoView({
            block: 'center',
            behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
              ? 'instant'
              : 'smooth',
          });
      }
    }
  }, [state.word, follow, viewPage]);
  useEffect(() => {
    let lastSaved = '';
    const persist = () => {
      const r = activeRef.current;
      if (!r) return;
      const word = stateRef.current.word,
        key = `${r.document.id}:${word}`;
      if (key === lastSaved) return;
      lastSaved = key;
      try {
        localStorage.setItem(`cadence:pos:${r.document.id}`, String(word));
      } catch {}
      void savePosition(r.document.id, word, Date.now()).catch(() => {
        if (lastSaved === key) lastSaved = '';
      });
    };
    const t = setInterval(persist, 3000);
    window.addEventListener('pagehide', persist);
    return () => {
      clearInterval(t);
      window.removeEventListener('pagehide', persist);
      persist();
    };
  }, []);
  useEffect(() => {
    if (doc && settings.mode !== 'system') void player.current?.inspectUnits(units);
    else setPreparationQueue({ units: [] });
  }, [
    doc?.id,
    units,
    settings.mode,
    settings.model,
    settings.voice,
    settings.endpoint,
    settings.instruction,
  ]);
  const changeSetting = (patch: Partial<PlayerSettings>) => {
    if (
      (['mode', 'endpoint', 'model'] as const).some(
        (key) => patch[key] !== undefined && patch[key] !== settings[key],
      )
    )
      nativeManager.current?.detach(true);
    if (patch.voice !== undefined && patch.voice !== settings.voice) setConnectionText('');
    setSettings((s) => ({
      ...s,
      ...patch,
      ...(s.mode === 'bridge' && patch.endpoint !== undefined
        ? { nativeEndpoint: patch.endpoint }
        : {}),
    }));
  };
  const goTo = (word: number, play = isPlaying, saveHistory = true) => {
    if (saveHistory && word !== state.word) setHistory((h) => [...h.slice(-49), state.word]);
    setDisplaySection(null);
    const canStart = canStartAt(word);
    player.current?.seek(word, play && canStart);
    if (play && !canStart) setVoiceOpen(true);
    setViewPage(pageForWord(pages, Math.max(0, Math.min(word, index.words.length - 1))));
  };
  const requestPreparation = (unit?: ReadingUnit) => {
    if (!browserReady && !(settings.mode === 'browser' && browserVoice.status === 'installed')) {
      setVoiceOpen(true);
      toast('Install the selected model to prepare audio.');
      return;
    }
    const selected = unit ? [unit] : units;
    for (const target of selected)
      void player.current
        ?.queueUnit(target)
        .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  };
  const cancelQueuedPreparation = () => {
    for (const unit of preparationQueue.units)
      if (unit.status === 'queued' || unit.status === 'preparing')
        player.current?.cancelUnit(unit.id);
  };
  const goPage = (n: number) => {
    const target = pages[Math.max(0, Math.min(n, pages.length - 1))];
    if (!target) return;
    if (Math.max(0, Math.min(n, pages.length - 1)) === viewPage) return;
    setMenu(null);
    setPageDirection(n > viewPage ? 1 : -1);
    setHistory((h) => [...h.slice(-49), state.word]);
    const canStart = canStartAt(target.start);
    player.current?.seek(target.start, isPlaying && target.end > target.start && canStart);
    if (isPlaying && !canStart) setVoiceOpen(true);
    setDisplaySection(target.section);
    setViewPage(Math.max(0, Math.min(n, pages.length - 1)));
  };
  pageTurn.current = (direction) => goPage(viewPage + direction);
  const changePresentation = (patch: Partial<ReaderPreferences>) =>
    setReaderPreferences((current) => ({ ...current, ...patch }));
  const togglePane = (name: PaneName) =>
    setReaderPreferences((current) => ({
      ...current,
      collapsed: { ...current.collapsed, [name]: !current.collapsed[name] },
    }));
  const jumpBack = () => {
    const prev = history.at(-1);
    if (prev === undefined) return;
    setHistory((h) => h.slice(0, -1));
    goTo(prev, isPlaying, false);
  };
  const addBookmark = () => {
    if (!active) return;
    const word = state.word;
    const exists = active.bookmarks.some((b) => b.word === word);
    const bookmarks = exists
      ? active.bookmarks.filter((b) => b.word !== word)
      : [
          ...active.bookmarks,
          {
            word,
            label: index.words
              .slice(word, word + 9)
              .map((w) => w.text)
              .join(' '),
          },
        ];
    const r = { ...active, bookmarks, position: word, updatedAt: Date.now() };
    setRecords((old) => old.map((x) => (x.document.id === doc!.id ? r : x)));
    void saveRecord(r)
      .then(() => toast(exists ? 'Bookmark removed' : 'Bookmark saved'))
      .catch(() => toast('Bookmark change kept for this session.'));
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        if (typographyOpen) {
          setTypographyOpen(false);
          typographyButton.current?.focus();
        } else if (modal) setModal(null);
        else {
          setMenu(null);
          setVoiceOpen(false);
          setSearchOpen(false);
          setLibraryOpen(false);
        }
        return;
      }
      if (e.key === ' ' && (e.target as HTMLElement)?.closest('button')) return;
      if (
        (e.target as HTMLElement)?.closest(
          'input, textarea, select, [contenteditable="true"], [role="separator"], .typography-popover',
        ) ||
        modal
      )
        return;
      if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault();
        jumpBack();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      switch (e.key) {
        case ' ':
        case 'k':
          e.preventDefault();
          togglePlayback();
          break;
        case 'ArrowLeft':
        case 'j':
          e.preventDefault();
          setHistory((h) => [...h.slice(-49), state.word]);
          setDisplaySection(null);
          player.current?.skip(e.key === 'j' ? -10 : -5);
          setDisplaySection(null);
          break;
        case 'ArrowRight':
        case 'l':
          e.preventDefault();
          setHistory((h) => [...h.slice(-49), state.word]);
          setDisplaySection(null);
          player.current?.skip(e.key === 'l' ? 10 : 5);
          setDisplaySection(null);
          break;
        case 'PageUp':
          e.preventDefault();
          goPage(viewPage - 1);
          break;
        case 'PageDown':
          e.preventDefault();
          goPage(viewPage + 1);
          break;
        case '[':
          e.preventDefault();
          setHistory((h) => [...h.slice(-49), state.word]);
          setDisplaySection(null);
          player.current?.sentence(-1);
          break;
        case ']':
          e.preventDefault();
          setHistory((h) => [...h.slice(-49), state.word]);
          setDisplaySection(null);
          player.current?.sentence(1);
          break;
        case 'b':
          addBookmark();
          break;
        case '/':
          e.preventDefault();
          setSearchOpen(true);
          setTimeout(() => searchInput.current?.focus(), 50);
          break;
        case 'Escape':
          setMenu(null);
          setVoiceOpen(false);
          setSearchOpen(false);
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  useEffect(() => {
    const close = () => setMenu(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, []);
  useEffect(() => {
    if (!modal) return;
    const previous = document.activeElement as HTMLElement | null;
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement | null;
    const focusables = () =>
      Array.from(
        dialog?.querySelectorAll<HTMLElement>(
          'button:not(:disabled),input:not([hidden]),select,textarea,a[href],[tabindex="0"]',
        ) || [],
      );
    const timer = setTimeout(() => focusables()[0]?.focus(), 0);
    const trap = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const items = focusables();
      if (!items.length) return;
      const first = items[0],
        last = items[items.length - 1];
      if (
        e.shiftKey &&
        (document.activeElement === first || !dialog?.contains(document.activeElement))
      ) {
        e.preventDefault();
        last.focus();
      } else if (
        !e.shiftKey &&
        (document.activeElement === last || !dialog?.contains(document.activeElement))
      ) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', trap);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', trap);
      previous?.focus();
    };
  }, [modal]);

  const addDoc = async (d: ReadingDocument) => {
    player.current?.stop();
    const r: LibraryRecord = { document: d, position: 0, updatedAt: Date.now(), bookmarks: [] };
    setRecords((old) => [r, ...old.filter((x) => x.document.id !== d.id)]);
    await saveRecord(r).catch(() =>
      toast('Imported for this session. Browser storage is full or unavailable.'),
    );
    setActiveId(d.id);
    setModal(null);
    setViewPage(0);
    setDisplaySection(null);
  };
  const openFiles = async (files: FileList | File[]) => {
    setError('');
    for (const f of Array.from(files)) {
      setBusy(`Opening ${f.name}…`);
      try {
        await addDoc(await importFile(f));
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not open this file.');
      } finally {
        setBusy('');
      }
    }
  };
  const openUrl = async () => {
    setError('');
    setBusy('Extracting the article…');
    try {
      await addDoc(await importArticle(url));
      setUrl('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the article.');
    } finally {
      setBusy('');
    }
  };
  const openPasted = async () => {
    if (!paste.trim()) return;
    await addDoc({
      id: crypto.randomUUID(),
      title: paste.trim().split('\n')[0].slice(0, 90),
      author: 'Pasted text',
      format: 'text',
      sections: [
        {
          id: 'text',
          title: 'Text',
          blocks: paste
            .trim()
            .split(/\n\s*\n/)
            .map((text, i) => ({ id: `p${i}`, kind: 'paragraph', text })),
        },
      ],
      importedAt: Date.now(),
      warnings: [],
    });
    setPaste('');
  };
  const optionalEpubNotice =
    'Optional EPUB fixture unavailable. Use Sample PDF or open your own EPUB.';
  const openSample = async (kind: 'epub' | 'pdf') => {
    setBusy(`Opening the sample ${kind.toUpperCase()}…`);
    setError('');
    try {
      const r = await fetch(`/samples/alice.${kind}`);
      if (!r.ok)
        throw new Error(
          kind === 'epub' ? optionalEpubNotice : 'The sample PDF could not be loaded.',
        );
      await addDoc(
        await importFile(
          new File([await r.blob()], `Alice in Wonderland.${kind}`, {
            type: kind === 'pdf' ? 'application/pdf' : 'application/epub+zip',
          }),
        ),
      );
    } catch (e) {
      setError(
        kind === 'epub'
          ? `${optionalEpubNotice}${e instanceof Error && e.message !== optionalEpubNotice ? ` ${e.message}` : ''}`
          : e instanceof Error
            ? e.message
            : 'Could not open the sample PDF.',
      );
    } finally {
      setBusy('');
    }
  };
  const selectRecord = (id: string) => {
    if (id === activeId) return;
    player.current?.stop();
    const r = activeRef.current;
    if (r) {
      const next = { ...r, position: stateRef.current.word, updatedAt: Date.now() };
      try {
        localStorage.setItem(`cadence:pos:${r.document.id}`, String(next.position));
      } catch {}
      void savePosition(r.document.id, next.position, next.updatedAt).catch(() => {});
      setRecords((old) => old.map((x) => (x.document.id === r.document.id ? next : x)));
    }
    setActiveId(id);
    setError('');
  };
  const removeBook = async (id: string) => {
    if (id === activeId) player.current?.stop();
    await removePreparedDocument(id);
    await deleteRecord(id);
    if (id === 'alice-sample')
      try {
        localStorage.setItem('cadence:sample-removed', 'true');
      } catch {}
    setRecords((old) => old.filter((r) => r.document.id !== id));
    if (id === activeId) setActiveId(records.find((r) => r.document.id !== id)?.document.id || '');
    toast('Book removed from the library');
  };
  const renderBlock = (b: ReadingBlock, bi: number) => {
    if (!page) return null;
    const all = index.blockWords[`${page.section}:${bi}`] || [];
    if (!all.length) {
      const blockPage = pageForUnindexedBlock(
        pages,
        index,
        page.section,
        bi,
        section?.blocks.length ?? 0,
      );
      if (viewPage !== blockPage) return null;
      if (b.kind !== 'image') return <p key={b.id}>{b.text}</p>;
      return (
        <figure key={b.id} className="book-figure">
          <img src={b.src} alt={b.alt || 'Illustration from the book'} />
          {b.alt && !/^(image|img|picture|figure)$/i.test(b.alt.trim()) && (
            <figcaption>{b.alt}</figcaption>
          )}
        </figure>
      );
    }
    const fragment = blockPageSlice(b, all, page);
    if (!fragment) return null;
    const ws = fragment.words;
    const nodes: React.ReactNode[] = [];
    let pos = fragment.start;
    for (const w of ws) {
      if (w.start > pos) nodes.push(b.text.slice(pos, w.start));
      nodes.push(
        <span
          key={w.index}
          data-word={w.index}
          className={`word ${w.index === state.word && state.timingGranularity !== 'passage' ? 'current-word' : ''} ${query && w.text.toLocaleLowerCase().includes(query.toLocaleLowerCase()) ? 'search-word' : ''}`}
          role="button"
          tabIndex={w.index === state.word ? 0 : -1}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              goTo(w.index, true);
            }
          }}
          aria-label={`Read from ${w.text}`}
          aria-current={
            w.index === state.word && state.timingGranularity !== 'passage' ? 'location' : undefined
          }
          title="Click to select · double-click to play"
          onClick={() => {
            const selection = window.getSelection();
            if (selection && !selection.isCollapsed) return;
            goTo(w.index, false);
          }}
          onDoubleClick={() => goTo(w.index, true)}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu({
              x: Math.min(e.clientX, window.innerWidth - 230),
              y: Math.min(e.clientY, window.innerHeight - 140),
              word: w.index,
            });
          }}
        >
          {b.text.slice(w.start, w.end)}
        </span>,
      );
      pos = w.end;
    }
    nodes.push(b.text.slice(pos, fragment.end));
    if (b.kind === 'heading') {
      if (bi === titleBlock && isSectionStart(page, index))
        return (
          <h1 key={b.id} className="chapter-title">
            {nodes}
          </h1>
        );
      return <h3 key={b.id}>{nodes}</h3>;
    }
    if (b.kind === 'quote') return <blockquote key={b.id}>{nodes}</blockquote>;
    return (
      <p key={b.id} className={b.kind === 'list' ? 'list-paragraph' : undefined}>
        {nodes}
      </p>
    );
  };

  return (
    <div
      className={`cadence ${dark ? 'dark' : ''} ${focus ? 'focus-mode' : ''} ${voiceOpen ? 'voice-visible' : ''} ${libraryOpen ? 'library-open' : ''}`}
      style={
        {
          '--library-width': `${readerPreferences.libraryWidth}px`,
          '--voice-width': `${readerPreferences.voiceWidth}px`,
        } as React.CSSProperties
      }
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setDrag(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrag(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDrag(false);
        if (e.dataTransfer.files.length) void openFiles(e.dataTransfer.files);
      }}
    >
      <input
        ref={fileInput}
        type="file"
        accept=".epub,.pdf,.txt,.html,.htm"
        multiple
        hidden
        aria-label="Choose books"
        onChange={(e) => {
          if (e.target.files) void openFiles(e.target.files);
          e.target.value = '';
        }}
      />
      <aside className="sidebar" id="library-sidebar" aria-label="Library and book navigation">
        <PaneResizeHandle
          label="Library panel width"
          controls="library-sidebar"
          orientation="vertical"
          value={readerPreferences.libraryWidth}
          min={220}
          max={440}
          onChange={(libraryWidth) => changePresentation({ libraryWidth })}
        />
        <button
          className="icon-button mobile-library-close"
          aria-label="Close contents"
          onClick={() => setLibraryOpen(false)}
        >
          <X size={19} />
        </button>
        <div className="brand">
          <span className="brand-mark">
            <i />
            <i />
            <i />
            <i />
          </span>
          <span>
            Omni Reader<span className="brand-dot">.</span>
          </span>
        </div>
        <button
          className="add-book"
          onClick={() => {
            setError('');
            setModal('import');
          }}
        >
          <Plus size={18} /> Open a book
        </button>
        <section className="navigation-pane">
          <button
            className="pane-heading"
            aria-expanded={!readerPreferences.collapsed.library}
            aria-controls="library-books"
            onClick={() => togglePane('library')}
          >
            <BookOpen size={15} />
            <span>Library</span>
            <small>{records.length}</small>
            <ChevronRight
              size={15}
              className={readerPreferences.collapsed.library ? '' : 'expanded'}
            />
          </button>
          {!readerPreferences.collapsed.library && (
            <>
              <div
                className="book-list pane-body"
                id="library-books"
                style={{ height: readerPreferences.libraryHeight }}
              >
                {records.map((r) => (
                  <div
                    className={`library-item ${r.document.id === activeId ? 'active' : ''}`}
                    key={r.document.id}
                  >
                    <button className="book-open" onClick={() => selectRecord(r.document.id)}>
                      <span className={`mini-cover ${r.document.format}`}>
                        <BookOpen size={20} />
                      </span>
                      <span className="library-item-copy">
                        <strong>{r.document.title}</strong>
                        <small>
                          {r.document.id === 'alice-sample'
                            ? 'Sample'
                            : r.document.format.toUpperCase()}
                          {r.document.author && (
                            <>
                              {' '}
                              <span>·</span> {r.document.author}
                            </>
                          )}
                        </small>
                      </span>
                    </button>
                    <button
                      className="delete-book icon-button"
                      aria-label={`Remove ${r.document.title}`}
                      title="Remove from library"
                      onClick={() => void removeBook(r.document.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
              <PaneResizeHandle
                label="Library list height"
                controls="library-books"
                orientation="horizontal"
                value={readerPreferences.libraryHeight}
                min={88}
                max={480}
                onChange={(libraryHeight) => changePresentation({ libraryHeight })}
              />
            </>
          )}
        </section>
        <section className="navigation-pane">
          <button
            className="pane-heading"
            aria-expanded={!readerPreferences.collapsed.contents}
            aria-controls="book-contents"
            onClick={() => togglePane('contents')}
          >
            <List size={15} />
            <span>Contents</span>
            <ChevronRight
              size={15}
              className={readerPreferences.collapsed.contents ? '' : 'expanded'}
            />
          </button>
          {!readerPreferences.collapsed.contents && (
            <>
              <div
                className="toc-list pane-body"
                id="book-contents"
                style={{ height: readerPreferences.contentsHeight }}
              >
                <ReadingOutline
                  units={units}
                  preparation={preparationQueue.units}
                  activeUnitId={visibleUnit?.id}
                  canPrepare={settings.mode !== 'system'}
                  onSelect={(unit) => {
                    goTo(unit.start, isPlaying);
                    setLibraryOpen(false);
                  }}
                  onPrepare={requestPreparation}
                  onCancel={(id) => player.current?.cancelUnit(id)}
                  onPlay={(unit) => {
                    goTo(unit.start, true);
                    setLibraryOpen(false);
                  }}
                />
              </div>
              <PaneResizeHandle
                label="Contents list height"
                controls="book-contents"
                orientation="horizontal"
                value={readerPreferences.contentsHeight}
                min={140}
                max={680}
                onChange={(contentsHeight) => changePresentation({ contentsHeight })}
              />
            </>
          )}
        </section>
        <section className="navigation-pane">
          <button
            className="pane-heading"
            aria-expanded={!readerPreferences.collapsed.saved}
            aria-controls="saved-positions"
            onClick={() => togglePane('saved')}
          >
            <Bookmark size={14} />
            <span>Saved</span>
            <small>{active?.bookmarks.length ?? 0}</small>
            <ChevronRight
              size={15}
              className={readerPreferences.collapsed.saved ? '' : 'expanded'}
            />
          </button>
          {!readerPreferences.collapsed.saved && (
            <>
              <div
                className="toc-list pane-body"
                id="saved-positions"
                style={{ height: readerPreferences.savedHeight }}
              >
                {active?.bookmarks.length ? (
                  active.bookmarks.map((b, i) => (
                    <button
                      key={`${b.word}-${i}`}
                      onClick={() => {
                        goTo(b.word, false);
                        setLibraryOpen(false);
                      }}
                    >
                      <Bookmark size={14} />
                      <span>{b.label}</span>
                    </button>
                  ))
                ) : (
                  <p className="empty-saved">No bookmarks</p>
                )}
              </div>
              <PaneResizeHandle
                label="Saved list height"
                controls="saved-positions"
                orientation="horizontal"
                value={readerPreferences.savedHeight}
                min={80}
                max={480}
                onChange={(savedHeight) => changePresentation({ savedHeight })}
              />
            </>
          )}
        </section>
      </aside>
      {libraryOpen && (
        <button
          className="library-backdrop"
          aria-label="Close contents panel"
          onClick={() => setLibraryOpen(false)}
        />
      )}
      <div className="workspace">
        <header className="topbar">
          <div className="topbar-leading">
            <button
              className="icon-button mobile-contents"
              aria-label="Open contents"
              onClick={() => {
                setLibraryOpen(true);
                setVoiceOpen(false);
              }}
            >
              <List size={19} />
            </button>
            <button
              className="icon-button"
              aria-label={focus ? 'Show library' : 'Focus mode'}
              title={focus ? 'Show library' : 'Focus mode'}
              aria-expanded={!focus}
              aria-controls="library-sidebar"
              onClick={() => setFocus(!focus)}
            >
              {focus ? <PanelLeftOpen size={19} /> : <PanelLeftClose size={19} />}
            </button>
            <span className="topbar-divider" />
            <span className="document-breadcrumb">
              {doc?.format?.toUpperCase() || 'READER'}
              <span>/</span>
              <strong>{doc?.title || 'Reader'}</strong>
            </span>
          </div>
          <div className="topbar-actions">
            <button
              className="icon-button mobile-open"
              aria-label="Open a book"
              onClick={() => setModal('import')}
            >
              <Plus size={18} />
            </button>
            <button
              className={`icon-button ${searchOpen ? 'on' : ''}`}
              aria-label="Search in book"
              title="Search in book /"
              onClick={() => {
                setSearchOpen(!searchOpen);
                setTimeout(() => searchInput.current?.focus(), 50);
              }}
            >
              <Search size={18} />
            </button>
            <div className="typography-control" ref={typographyControl}>
              <button
                ref={typographyButton}
                className={`type-button ${typographyOpen ? 'on' : ''}`}
                onClick={() => setTypographyOpen(!typographyOpen)}
                title="Appearance"
                aria-label="Reading appearance"
                aria-expanded={typographyOpen}
                aria-controls="typography-popover"
                aria-haspopup="dialog"
              >
                Aa
              </button>
              {typographyOpen && (
                <div
                  className="typography-popover"
                  id="typography-popover"
                  role="dialog"
                  aria-label="Reading appearance"
                  onBlur={(event) => {
                    if (
                      event.relatedTarget &&
                      !event.currentTarget.parentElement?.contains(event.relatedTarget as Node)
                    )
                      setTypographyOpen(false);
                  }}
                >
                  <div className="type-size-controls">
                    <button
                      ref={smallerTypeButton}
                      aria-label="Smaller text"
                      disabled={fontSize <= 14}
                      onClick={() => changePresentation({ fontSize: Math.max(14, fontSize - 1) })}
                    >
                      A
                    </button>
                    <output aria-label="Text size" aria-live="polite">
                      {fontSize} px
                    </output>
                    <button
                      aria-label="Larger text"
                      disabled={fontSize >= 40}
                      onClick={() => changePresentation({ fontSize: Math.min(40, fontSize + 1) })}
                    >
                      A
                    </button>
                  </div>
                  <label htmlFor="reading-font">Font</label>
                  <select
                    id="reading-font"
                    value={readerPreferences.fontFamily}
                    onChange={(event) =>
                      changePresentation({ fontFamily: event.target.value as ReadingFont })
                    }
                  >
                    {READING_FONTS.map((font) => (
                      <option key={font.id} value={font.id}>
                        {font.label}
                      </option>
                    ))}
                  </select>
                  <button
                    className="type-reset"
                    onClick={() => changePresentation({ fontSize: 21, fontFamily: 'georgia' })}
                  >
                    Reset appearance
                  </button>
                </div>
              )}
            </div>
            <button
              className="icon-button"
              aria-label={dark ? 'Light theme' : 'Dark theme'}
              title="Change theme"
              onClick={() => setDark(!dark)}
            >
              {dark ? <Sun size={18} /> : <Moon size={18} />}
            </button>
            <span className="topbar-divider" />
            <button
              className={`voice-toggle ${voiceOpen ? 'on' : ''}`}
              onClick={() => setVoiceOpen(!voiceOpen)}
              aria-expanded={voiceOpen}
              aria-controls="voice-panel"
            >
              <Settings2 size={16} />
              <span>Voice settings</span>
            </button>
          </div>
        </header>
        {searchOpen && (
          <div className="search-panel">
            <div className="search-box">
              <Search size={18} />
              <input
                ref={searchInput}
                placeholder="Search this book"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Search book text"
              />
              <span>
                {searchHits.length}
                {searchHits.length === 40 ? '+' : ''} matches
              </span>
              <button
                className="icon-button"
                onClick={() => {
                  setSearchOpen(false);
                  setQuery('');
                }}
                aria-label="Close search"
              >
                <X size={16} />
              </button>
            </div>
            {query.length > 1 && (
              <div className="search-results">
                {searchHits.length ? (
                  searchHits.map((h, i) => (
                    <button
                      key={i}
                      onClick={() => {
                        goTo(h.word, false);
                        setSearchOpen(false);
                      }}
                    >
                      <small>{h.section}</small>
                      <span>…{h.preview}…</span>
                    </button>
                  ))
                ) : (
                  <p>No matches.</p>
                )}
              </div>
            )}
          </div>
        )}
        <div className="reader-toolbar">
          <button
            className="icon-button"
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts"
            onClick={() => setModal('help')}
          >
            <Keyboard size={17} />
          </button>
          <div className="page-controls">
            <button
              className="icon-button"
              aria-label="Previous page"
              title="Previous page · Page Up"
              disabled={viewPage <= 0}
              onClick={() => goPage(viewPage - 1)}
            >
              <ChevronLeft size={18} />
            </button>
            <span>
              Page <strong>{pages.length ? viewPage + 1 : 0}</strong> of {pages.length}
            </span>
            <button
              className="icon-button"
              aria-label="Next page"
              title="Next page · Page Down"
              disabled={viewPage >= pages.length - 1}
              onClick={() => goPage(viewPage + 1)}
            >
              <ChevronRight size={18} />
            </button>
          </div>
          <button
            className={`bookmark-top icon-button ${active?.bookmarks.some((b) => b.word === state.word) ? 'on' : ''}`}
            aria-label="Bookmark this position"
            title="Bookmark this position · B"
            onClick={addBookmark}
          >
            <Bookmark size={18} />
          </button>
        </div>
        <main
          className="reader-sheet"
          ref={sheet}
          aria-label="Reading surface"
          style={
            {
              '--reading-size': `${fontSize}px`,
              '--reading-font': readingFont.family,
              '--page-enter-x': `${pageDirection * 14}px`,
            } as React.CSSProperties
          }
        >
          {ready && doc && (
            <div className="page-edge-controls">
              <button
                className="page-edge previous"
                aria-label="Turn to previous page"
                title="Previous page"
                disabled={viewPage <= 0}
                onClick={() => goPage(viewPage - 1)}
              >
                <ChevronLeft size={19} />
              </button>
              <button
                className="page-edge next"
                aria-label="Turn to next page"
                title="Next page"
                disabled={viewPage >= pages.length - 1}
                onClick={() => goPage(viewPage + 1)}
              >
                <ChevronRight size={19} />
              </button>
            </div>
          )}
          {!ready ? (
            <div className="reader-loading">
              <LoaderCircle className="spin" />
              <span>Opening library…</span>
            </div>
          ) : !doc ? (
            <div className="empty-reader">
              <BookOpen size={46} />
              <h1>Open a book</h1>
              <button className="primary-button" onClick={() => setModal('import')}>
                <Plus size={18} />
                Choose a file or URL
              </button>
              {epubAvailable === false && (
                <p className="sample-unavailable">{optionalEpubNotice}</p>
              )}
              <div className="sample-actions">
                <button
                  disabled={epubAvailable === false}
                  title={epubAvailable === false ? optionalEpubNotice : undefined}
                  onClick={() => void openSample('epub')}
                >
                  Sample EPUB
                </button>
                <button onClick={() => void openSample('pdf')}>Sample PDF</button>
              </div>
            </div>
          ) : (
            <article
              key={`${doc.id}:${page?.section}:${page?.start}`}
              className="book-page"
              data-testid="reader-page"
              data-page-start={page?.start}
              data-page-end={page?.end}
              data-section={page?.section}
            >
              {page && isSectionStart(page, index) && (
                <div className="chapter-eyebrow">
                  {doc.format === 'pdf'
                    ? `PDF · ${section?.title}`
                    : doc.author || doc.format.toUpperCase()}
                  <span className="eyebrow-rule" />
                </div>
              )}
              {page && isSectionStart(page, index) && titleBlock === undefined && (
                <h1 className="chapter-title">{section?.title}</h1>
              )}

              <div className="source-text" data-testid="source-text">
                {section?.blocks.map(renderBlock)}
              </div>
              {doc.id === 'alice-sample' && viewPage === pages.length - 1 && (
                <div className="sample-ending">
                  {epubAvailable === false && (
                    <p className="sample-unavailable">{optionalEpubNotice}</p>
                  )}
                  <button
                    disabled={epubAvailable === false}
                    title={epubAvailable === false ? optionalEpubNotice : undefined}
                    onClick={() => void openSample('epub')}
                  >
                    Open full EPUB
                    <ChevronRight size={15} />
                  </button>
                </div>
              )}
              {page && page.start === page.end && (
                <p className="non-text-page">No readable text in this section.</p>
              )}
            </article>
          )}
        </main>

        {doc?.warnings.length ? (
          <details className="source-warnings">
            <summary>
              <AlertCircle size={14} />
              {doc.format === 'pdf'
                ? 'PDF extraction'
                : doc.format === 'article'
                  ? 'Article extraction'
                  : 'Import notes'}{' '}
              · {doc.warnings.length} {doc.warnings.length === 1 ? 'note' : 'notes'}
            </summary>
            {doc.warnings.map((w, i) => (
              <p key={i}>{w}</p>
            ))}
          </details>
        ) : null}
      </div>
      {voiceOpen && (
        <aside className="voice-panel" id="voice-panel" aria-label="Voice settings">
          <PaneResizeHandle
            label="Voice panel width"
            controls="voice-panel"
            orientation="vertical"
            reverse
            value={readerPreferences.voiceWidth}
            min={250}
            max={440}
            onChange={(voiceWidth) => changePresentation({ voiceWidth })}
          />
          <div className="panel-heading">
            <span>
              <Headphones size={18} />
              Voice
            </span>
            <button
              className="icon-button"
              aria-label="Close voice settings"
              onClick={() => setVoiceOpen(false)}
            >
              <X size={18} />
            </button>
          </div>
          <label className="field-label" htmlFor="model-select">
            MODEL
          </label>
          <div className="select-wrap">
            <select
              id="model-select"
              value={settings.mode === 'system' ? 'system' : `${settings.mode}:${settings.model}`}
              onChange={(e) => selectModel(e.target.value)}
            >
              <optgroup label="Local models">
                {BROWSER_VOICE_MODELS.map((model) => (
                  <option value={`browser:${model.id}`} key={model.id}>
                    {model.label}
                  </option>
                ))}
                <option value="bridge:qwen3-0.6b">Qwen3-TTS 0.6B</option>
                <option value="bridge:qwen3-1.7b">Qwen3-TTS 1.7B</option>
                <option value="bridge:kokoro">Kokoro · native FP32</option>
              </optgroup>
              <option value="system">System voices</option>
              {hosted.available && hosted.models.length > 0 && (
                <optgroup label="Hosted">
                  {hosted.models.map((model) => (
                    <option key={model.id} value={`hosted:${model.id}`}>
                      {model.label}
                    </option>
                  ))}
                </optgroup>
              )}
              {hostedUnavailable && (
                <option value={`hosted:${settings.model}`}>{settings.model} · unavailable</option>
              )}
              {browserUnavailable && (
                <option value={`browser:${settings.model}`}>{settings.model} · unavailable</option>
              )}
            </select>
            <ChevronRight size={14} />
          </div>
          {hostedUnavailable && (
            <p className="connection-result" role="alert">
              The selected hosted model is unavailable.
            </p>
          )}
          {browserUnavailable && (
            <p className="connection-result" role="alert">
              The selected browser model is unavailable. Choose an available model to continue.
            </p>
          )}
          {settings.mode === 'hosted' &&
            settings.model === 'kokoro' &&
            !hostedUnavailable &&
            connectionText && (
              <p className="connection-result" role="status">
                {connectionText}
              </p>
            )}
          {settings.mode === 'browser' && !browserUnavailable && (
            <ModelControls
              state={browserVoice}
              location="This browser"
              testId="browser-model"
              onAction={runModelAction}
            />
          )}
          {settings.mode === 'bridge' && (
            <ModelControls
              state={
                nativeVoice.model === settings.model
                  ? nativeVoice
                  : { model: settings.model, status: 'checking', progress: 0 }
              }
              location="This device"
              onAction={runModelAction}
            />
          )}
          {settings.mode === 'system' ? (
            <>
              <label className="field-label" htmlFor="system-voice">
                VOICE
              </label>
              <div className="select-wrap">
                <select
                  id="system-voice"
                  value={settings.systemVoice}
                  onChange={(e) => changeSetting({ systemVoice: e.target.value })}
                >
                  <option value="">Default voice</option>
                  {voices.map((v) => (
                    <option key={v.voiceURI} value={v.voiceURI}>
                      {v.name} · {v.lang}
                    </option>
                  ))}
                </select>
                <ChevronRight size={14} />
              </div>
              {!voices.length && (
                <p className="inline-warning">No system voices available. Choose another model.</p>
              )}
            </>
          ) : (
            <>
              <label className="field-label" htmlFor="voice-id">
                VOICE
              </label>
              <div className="select-wrap">
                <select
                  id="voice-id"
                  disabled={
                    browserUnavailable ||
                    (settings.mode === 'browser' &&
                      (browserVoice.status === 'installing' ||
                        browserVoice.status === 'loading')) ||
                    (settings.mode === 'bridge' &&
                      ['checking', 'installing', 'loading'].includes(nativeVoice.status))
                  }
                  value={settings.voice}
                  onChange={(e) => changeSetting({ voice: e.target.value })}
                >
                  {browserUnavailable ? (
                    <option value={settings.voice}>{settings.voice || 'Unavailable'}</option>
                  ) : settings.mode === 'hosted' ? (
                    hosted.voices.map((voice) => (
                      <option key={voice.id} value={voice.id}>
                        {voice.label}
                      </option>
                    ))
                  ) : settings.mode === 'browser' ? (
                    browserVoicesForModel(settings.model).map((voice) => (
                      <option key={voice.id} value={voice.id}>
                        {voice.label}
                      </option>
                    ))
                  ) : (
                    <>
                      {!nativeVoices.includes(settings.voice) && (
                        <option value={settings.voice} disabled>
                          {settings.voice} · Unavailable
                        </option>
                      )}
                      {nativeVoices.map((v) => (
                        <option key={v} value={v}>
                          {v.replaceAll('_', ' ')}
                        </option>
                      ))}
                    </>
                  )}
                </select>
                <ChevronRight size={14} />
              </div>
              {settings.mode === 'bridge' && (
                <details className="server-settings">
                  <summary>Runtime settings</summary>
                  <label className="field-label" htmlFor="endpoint">
                    ADDRESS
                  </label>
                  <input
                    id="endpoint"
                    className="text-field"
                    value={settings.endpoint}
                    onChange={(e) => changeSetting({ endpoint: e.target.value })}
                    spellCheck={false}
                  />
                  <button
                    className="connect-button"
                    onClick={() => void nativeManager.current?.refresh()}
                  >
                    Check connection
                  </button>
                  <a
                    className="download-bridge"
                    href="/downloads/cadence-local-bridge.zip"
                    download
                  >
                    <Download size={15} />
                    Download bridge
                  </a>
                </details>
              )}
              {settings.model === 'qwen3-1.7b' && (
                <>
                  <label className="field-label" htmlFor="instruction">
                    STYLE
                  </label>
                  <textarea
                    id="instruction"
                    className="text-field"
                    rows={2}
                    value={settings.instruction}
                    onChange={(e) => changeSetting({ instruction: e.target.value })}
                    placeholder="Narration style"
                  />
                </>
              )}
            </>
          )}
          {settings.mode !== 'system' && (
            <div
              className="prepare-card"
              data-testid="audio-preparation"
              data-status={activePreparation ? 'preparing' : readyUnits.length ? 'ready' : 'idle'}
              data-scope="outline"
              data-completed={activePreparation?.completed || 0}
              data-total={activePreparation?.total || 0}
            >
              {activePreparation ? (
                <>
                  <span className="preparation-state" role="status">
                    Preparing · {activePreparation.title}
                  </span>
                  <progress
                    aria-label={`Preparation of ${activePreparation.title}`}
                    max={Math.max(1, activePreparation.total)}
                    value={activePreparation.completed}
                  />
                  <small>
                    {Math.round(
                      (activePreparation.completed / Math.max(1, activePreparation.total)) * 100,
                    )}
                    %{queuedUnits.length ? ` · ${queuedUnits.length} queued` : ''}
                  </small>
                  <button className="connect-button" onClick={cancelQueuedPreparation}>
                    Cancel preparation
                  </button>
                </>
              ) : (
                <>
                  {units.length > 0 && (
                    <span className="preparation-ready">
                      <CheckCircle2 size={14} />
                      {readyUnits.length} / {units.length} ready
                    </span>
                  )}
                  <button
                    className="connect-button"
                    disabled={!doc || !units.length || readyUnits.length === units.length}
                    onClick={() => requestPreparation()}
                  >
                    <Download size={15} />
                    Prepare book
                  </button>
                </>
              )}
              {doc && !activePreparation && !queuedUnits.length && (
                <button
                  className="clear-prepared"
                  onClick={() =>
                    void player.current
                      ?.clearPreparedAudio()
                      .catch((cause) =>
                        setError(cause instanceof Error ? cause.message : String(cause)),
                      )
                  }
                >
                  <Trash2 size={12} />
                  Clear saved audio
                </button>
              )}
            </div>
          )}
          {state.storageWarning && (
            <p className="storage-note" role="status">
              {state.storageWarning}
            </p>
          )}
          <div className="voice-divider" />
          <div className="speed-label">
            <label className="field-label" htmlFor="speed-slider">
              SPEED
            </label>
            <strong>{settings.rate.toFixed(2).replace(/0$/, '')}×</strong>
          </div>
          <input
            id="speed-slider"
            type="range"
            min="0.5"
            max="2"
            step="0.05"
            value={settings.rate}
            onChange={(e) => changeSetting({ rate: Number(e.target.value) })}
          />
          <div className="range-labels">
            <span>0.5×</span>
            <span>2×</span>
          </div>
          <div className="voice-divider" />
          <label className="toggle-row">
            <strong>Auto-turn pages</strong>
            <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
          </label>
          {qaMode && (
            <PlaybackEvidence
              state={state}
              preparation={preparation}
              settings={settings}
              documentTitle={doc?.title || ''}
              words={index.words.length}
              queue={preparationQueue}
            />
          )}
        </aside>
      )}
      <footer className="player">
        <div className="book-progress">
          <input
            aria-label="Book position"
            type="range"
            min="0"
            max={Math.max(1, index.words.length - 1)}
            step="1"
            value={state.word}
            disabled={!index.words.length}
            style={{ '--progress': `${progress}%` } as React.CSSProperties}
            onChange={(e) => goTo(Number(e.target.value), isPlaying)}
          />
        </div>
        <AudioBufferTrack buffer={state.buffer} word={state.word} seconds={state.bufferedSeconds} />
        <div className="player-inner">
          <div className="now-playing">
            <span className={`playing-art ${isPlaying ? 'animate' : ''}`}>
              <i />
              <i />
              <i />
              <i />
            </span>
            <div>
              <strong>{readingUnit?.title || section?.title || 'No book open'}</strong>
              <button onClick={() => setVoiceOpen(!voiceOpen)}>
                {modelLabel(settings, hosted.models)}
                <ChevronRight size={12} />
              </button>
            </div>
          </div>
          <div className="transport">
            <button
              className="icon-button jump-back"
              aria-label="Jump back to previous location"
              title="Jump back to previous location · Alt+Left"
              onClick={jumpBack}
              disabled={!history.length}
            >
              <CornerUpLeft size={19} />
            </button>
            <button
              className="icon-button"
              aria-label="Previous sentence"
              title="Previous sentence · ["
              onClick={() => {
                setHistory((h) => [...h.slice(-49), state.word]);
                setDisplaySection(null);
                player.current?.sentence(-1);
              }}
              disabled={!doc}
            >
              <SkipBack size={19} />
            </button>
            <button
              className="skip-time icon-button"
              aria-label="Back 5 seconds"
              title="Back 5 seconds · Left arrow. Approximate outside timed audio."
              onClick={() => {
                setHistory((h) => [...h.slice(-49), state.word]);
                setDisplaySection(null);
                player.current?.skip(-5);
              }}
              disabled={!doc}
            >
              <RotateCcw size={24} />
              <span>5</span>
            </button>
            <button
              className={`play-button ${state.status === 'loading' ? 'loading' : ''}`}
              aria-label={isPlaying ? 'Pause' : 'Play'}
              title="Play / pause · Space"
              onClick={togglePlayback}
              disabled={!doc || !index.words.length}
            >
              {state.status === 'loading' ? (
                <LoaderCircle className="spin" size={23} />
              ) : state.status === 'playing' ? (
                <Pause size={23} fill="currentColor" />
              ) : (
                <Play size={23} fill="currentColor" />
              )}
            </button>
            <button
              className="skip-time icon-button"
              aria-label="Forward 5 seconds"
              title="Forward 5 seconds · Right arrow. Approximate outside timed audio."
              onClick={() => {
                setHistory((h) => [...h.slice(-49), state.word]);
                setDisplaySection(null);
                player.current?.skip(5);
              }}
              disabled={!doc}
            >
              <RotateCw size={24} />
              <span>5</span>
            </button>
            <button
              className="icon-button"
              aria-label="Next sentence"
              title="Next sentence · ]"
              onClick={() => {
                setHistory((h) => [...h.slice(-49), state.word]);
                setDisplaySection(null);
                player.current?.sentence(1);
              }}
              disabled={!doc}
            >
              <SkipForward size={19} />
            </button>
            <button
              className="speed-pill"
              title="Change playback speed"
              onClick={() =>
                changeSetting({
                  rate: settings.rate >= 2 ? 0.75 : Math.round((settings.rate + 0.25) * 4) / 4,
                })
              }
            >
              {settings.rate}×
            </button>
          </div>
          <div className="player-right">
            <div className="volume-control">
              <button
                className="icon-button"
                aria-label={settings.volume ? 'Mute' : 'Unmute'}
                onClick={() => changeSetting({ volume: settings.volume ? 0 : 1 })}
              >
                {settings.volume ? <Volume2 size={19} /> : <VolumeX size={19} />}
              </button>
              <input
                aria-label="Volume"
                type="range"
                min="0"
                max="1"
                step="0.05"
                value={settings.volume}
                onChange={(e) => changeSetting({ volume: Number(e.target.value) })}
              />
            </div>
            <div className="position-meta">
              <strong>
                {Math.round(progress)}
                <span>%</span>
              </strong>
            </div>
          </div>
        </div>
        <div
          className="playback-meta"
          data-startup-ms={state.startupMs}
          data-buffered-seconds={state.bufferedSeconds}
          data-underflows={state.underflows}
          data-generation-rtf={state.generationRtf}
          data-synthesis-requests={state.synthesisRequests || 0}
          data-chapter-elapsed={state.chapterElapsed}
          data-timing={state.timing}
          data-timing-granularity={state.timingGranularity}
          data-status={state.status}
        >
          <span role="status" className={state.status === 'playing' ? 'active' : ''}>
            <span />
            {state.status === 'loading'
              ? state.timing === 'Audio suspended'
                ? 'Audio suspended'
                : state.timing.toLowerCase().includes('buffer')
                  ? 'Buffering…'
                  : 'Loading audio…'
              : state.status === 'playing'
                ? 'Playing'
                : state.status === 'paused'
                  ? 'Paused'
                  : state.status === 'ended'
                    ? 'Section finished'
                    : state.status === 'error'
                      ? 'Stopped'
                      : browserCanStart &&
                          readyUnits.some(
                            (unit) => state.word >= unit.start && state.word < unit.end,
                          )
                        ? 'Audio ready'
                        : settings.mode === 'browser' && !browserReady
                          ? browserVoice.status === 'installed'
                            ? 'Model unloaded'
                            : browserVoice.status === 'loading'
                              ? 'Loading model…'
                              : browserVoice.status === 'installing'
                                ? 'Installing model…'
                                : 'Install model'
                          : settings.mode === 'bridge' && !browserReady
                            ? nativeVoice.status === 'installed'
                              ? 'Model unloaded'
                              : nativeVoice.status === 'loading'
                                ? 'Loading model…'
                                : nativeVoice.status === 'installing'
                                  ? 'Installing model…'
                                  : nativeVoice.status === 'not-installed'
                                    ? 'Install model'
                                    : 'Runtime unavailable'
                            : 'Ready'}
            {(state.chapterElapsed ?? state.elapsed) > 0 &&
              ` · ${readableTime(state.chapterElapsed ?? state.elapsed)}${state.elapsedOriginWord !== undefined ? ` since word ${state.elapsedOriginWord + 1}` : ''}`}
          </span>
          {state.timingGranularity === 'passage' && (
            <span data-testid="timing-limitation">Passage audio · no word timing</span>
          )}
          <span data-testid="position-label">
            {state.timingGranularity === 'passage' ? 'Passage starts at word' : 'Word'}{' '}
            {index.words.length ? state.word + 1 : 0} / {index.words.length.toLocaleString()}
          </span>
        </div>
      </footer>
      {state.performanceWarning && !error && !state.error && (
        <div className="performance-notice" role="status" data-testid="performance-notice">
          <AlertCircle size={15} />
          <span>{state.performanceWarning}</span>
        </div>
      )}
      {(error || state.error) && (
        <div className="error-banner" role="alert">
          <AlertCircle size={19} />
          <span>{error || state.error}</span>
          <button
            className="icon-button"
            aria-label="Dismiss error"
            onClick={() => {
              setError('');
              if (player.current) player.current.seek(state.word, false);
            }}
          >
            <X size={17} />
          </button>
        </div>
      )}
      {notice && (
        <div className="toast" role="status">
          <CheckCircle2 size={17} />
          {notice}
        </div>
      )}
      {busy && (
        <div className="busy-overlay">
          <div>
            <LoaderCircle className="spin" />
            <strong>{busy}</strong>
          </div>
        </div>
      )}
      {drag && (
        <div className="drag-overlay">
          <Upload size={50} />
          <h2>Drop a book</h2>
          <p>EPUB, PDF, or text</p>
        </div>
      )}
      {menu && (
        <div className="context-menu" style={{ left: menu.x, top: menu.y }}>
          <button onClick={() => goTo(menu.word, true)}>
            <Play size={15} />
            Play from this word
          </button>
          <button onClick={() => goTo(menu.word, false)}>
            <BookOpen size={15} />
            Move reading position here
          </button>
        </div>
      )}
      {modal && (
        <div className="modal-backdrop" onClick={() => setModal(null)}>
          <div
            className={`modal ${modal === 'help' ? 'help-modal' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label={modal === 'import' ? 'Open a book' : 'Shortcuts'}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              className="modal-close icon-button"
              aria-label="Close dialog"
              onClick={() => setModal(null)}
            >
              <X size={20} />
            </button>
            {modal === 'import' ? (
              <>
                <h2>Open</h2>
                <div className="import-tabs">
                  <button
                    className={importTab === 'file' ? 'selected' : ''}
                    onClick={() => setImportTab('file')}
                  >
                    <BookOpen size={16} />
                    File
                  </button>
                  <button
                    className={importTab === 'url' ? 'selected' : ''}
                    onClick={() => setImportTab('url')}
                  >
                    <LinkIcon size={16} />
                    URL
                  </button>
                  <button
                    className={importTab === 'text' ? 'selected' : ''}
                    onClick={() => setImportTab('text')}
                  >
                    <FileText size={16} />
                    Text
                  </button>
                </div>
                {importTab === 'file' ? (
                  <>
                    <button className="file-drop" onClick={() => fileInput.current?.click()}>
                      <span>
                        <Upload size={24} />
                      </span>
                      <strong>Choose a file</strong>
                      <small>or drag and drop</small>
                      <em>EPUB · PDF · TXT · HTML · up to 60 MB</em>
                    </button>
                    <div className="modal-samples">
                      <button
                        disabled={epubAvailable === false}
                        title={epubAvailable === false ? optionalEpubNotice : undefined}
                        onClick={() => void openSample('epub')}
                      >
                        Sample EPUB
                      </button>
                      <button onClick={() => void openSample('pdf')}>Sample PDF</button>
                    </div>
                  </>
                ) : importTab === 'url' ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void openUrl();
                    }}
                  >
                    <label className="field-label" htmlFor="article-url">
                      ARTICLE URL
                    </label>
                    <input
                      id="article-url"
                      type="url"
                      className="text-field"
                      placeholder="https://…"
                      value={url}
                      onChange={(e) => setUrl(e.target.value)}
                      required
                    />
                    <button className="primary-button" type="submit" disabled={!!busy}>
                      <LinkIcon size={17} />
                      Open article
                    </button>
                  </form>
                ) : (
                  <>
                    <textarea
                      className="text-field paste-field"
                      aria-label="Text to read"
                      placeholder="Paste text"
                      rows={7}
                      value={paste}
                      onChange={(e) => setPaste(e.target.value)}
                    />
                    <button
                      className="primary-button"
                      disabled={!paste.trim()}
                      onClick={() => void openPasted()}
                    >
                      <BookOpen size={17} />
                      Open text
                    </button>
                  </>
                )}
              </>
            ) : (
              <>
                <h2>Shortcuts</h2>
                <div className="shortcut-grid">
                  {[
                    ['Space / K', 'Play / pause'],
                    ['Double-click a word', 'Play from that word'],
                    ['Right-click a word', 'Reading actions'],
                    ['← / →', 'Back / forward 5 seconds*'],
                    ['J / L', 'Back / forward 10 seconds*'],
                    ['[ / ]', 'Previous / next sentence'],
                    ['Page Up / Page Down', 'Previous / next page'],
                    ['Alt + ←', 'Previous location'],
                    ['B', 'Toggle bookmark'],
                    ['/', 'Search'],
                  ].map(([k, d]) => (
                    <div key={k}>
                      <kbd>{k}</kbd>
                      <span>{d}</span>
                    </div>
                  ))}
                </div>
                <p className="field-help">
                  * Outside timed audio, seeks use an approximate word count.
                </p>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
