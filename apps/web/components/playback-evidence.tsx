'use client';
import { useEffect, useRef, useState } from 'react';
import type {
  PlaybackState,
  PlayerSettings,
  PreparationState,
  PreparationQueueState,
} from '@/lib/reader/playback';
import { recordPlaybackOutput } from '@/lib/reader/playback-evidence';

/** Explicitly development-only diagnostics; this component is gated by ?qa. */
export function PlaybackEvidence({
  state,
  preparation,
  settings,
  documentTitle,
  words,
  queue,
}: {
  state: PlaybackState;
  preparation: PreparationState;
  settings: PlayerSettings;
  documentTitle: string;
  words: number;
  queue?: PreparationQueueState;
}) {
  const latest = useRef({ state, preparation, settings, documentTitle, words, queue });
  latest.current = { state, preparation, settings, documentTitle, words, queue };
  const entries = useRef<object[]>([]);
  const [recording, setRecording] = useState(false);
  const [clip, setClip] = useState('');
  const [error, setError] = useState('');
  const [storage, setStorage] = useState<StorageEstimate>();
  const capture = useRef<ReturnType<typeof recordPlaybackOutput> | undefined>(undefined);
  const sample = () => {
    const {
      state: s,
      preparation: p,
      settings: v,
      documentTitle: title,
      words: total,
      queue: q,
    } = latest.current;
    entries.current.push({
      at: new Date().toISOString(),
      title,
      totalWords: total,
      model: v.model,
      voice: v.voice,
      mode: v.mode,
      rate: v.rate,
      volume: v.volume,
      playback: { ...s },
      preparation: { ...p },
      queue: q
        ? { activeUnitId: q.activeUnitId, units: q.units.map((unit) => ({ ...unit })) }
        : undefined,
    });
    if (entries.current.length > 12000) entries.current.shift();
  };
  useEffect(() => {
    sample();
    const timer = setInterval(sample, 5000);
    return () => {
      clearInterval(timer);
      capture.current?.stop();
    };
  }, []);
  useEffect(() => {
    void navigator.storage
      ?.estimate()
      .then(setStorage)
      .catch(() => {});
  }, [preparation.status]);
  useEffect(sample, [
    state.status,
    state.underflows,
    state.synthesisRequests,
    preparation.status,
    queue?.activeUnitId,
    documentTitle,
    settings.model,
    settings.voice,
    settings.rate,
  ]);
  useEffect(
    () => () => {
      if (clip) URL.revokeObjectURL(clip);
    },
    [clip],
  );
  const record = () => {
    if (capture.current) {
      capture.current.stop();
      return;
    }
    try {
      setError('');
      const next = recordPlaybackOutput();
      capture.current = next;
      setRecording(true);
      void next.result
        .then((blob) => setClip(URL.createObjectURL(blob)))
        .catch((cause) => setError(String(cause)))
        .finally(() => {
          if (capture.current === next) capture.current = undefined;
          setRecording(false);
        });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const exportReport = () => {
    sample();
    const url = URL.createObjectURL(
      new Blob(
        [
          JSON.stringify(
            { capturedAt: new Date().toISOString(), storage, observations: entries.current },
            null,
            2,
          ),
        ],
        { type: 'application/json' },
      ),
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = 'omni-reader-playback-observations.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <details className="qa-evidence">
      <summary>Playback evidence</summary>
      <p data-testid="qa-playback-summary">
        Underflows: {state.underflows || 0} · Buffer: {(state.bufferedSeconds || 0).toFixed(1)} s
      </p>
      <p data-testid="qa-synthesis-count">Inference requests: {state.synthesisRequests || 0}</p>
      {storage && (
        <p data-testid="qa-storage">
          Storage: {((storage.usage || 0) / 1048576).toFixed(1)} /{' '}
          {((storage.quota || 0) / 1048576).toFixed(1)} MiB
        </p>
      )}
      <button
        className="connect-button"
        onClick={record}
        disabled={!recording && !['playing', 'paused'].includes(state.status)}
      >
        {recording ? 'Stop recording' : 'Record output'}
      </button>
      {clip && (
        <>
          <audio controls src={clip} />
          <a href={clip} download="omni-reader-player-output.webm">
            Download recording
          </a>
        </>
      )}
      <button className="connect-button" onClick={exportReport}>
        Export observations
      </button>
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
