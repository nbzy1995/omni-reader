import type { SourceAudioRange, SourceBufferState } from '@/lib/reader/source-buffer';

export function AudioBufferTrack({
  buffer,
  word,
  seconds = 0,
}: {
  buffer?: SourceBufferState;
  word: number;
  seconds?: number;
}) {
  const length = Math.max(1, (buffer?.sourceEnd ?? 0) - (buffer?.sourceStart ?? 0));
  const percent = (at: number) =>
    Math.max(0, Math.min(100, ((at - (buffer?.sourceStart ?? 0)) / length) * 100));
  const rangeStyle = (range: SourceAudioRange) => ({
    left: `${percent(range.start)}%`,
    width: `${percent(range.end) - percent(range.start)}%`,
  });
  const unavailable = !buffer || buffer.status === 'unavailable';
  const pending = !unavailable && buffer.pendingWord !== undefined;
  const decoded = Boolean(buffer?.contiguous);
  const measured = Number.isFinite(seconds) && seconds > 0;
  const saved = buffer?.cached.some((range) => word >= range.start && word < range.end);
  const status = unavailable
    ? 'Audio unavailable'
    : pending
      ? `Preparing word ${buffer.pendingWord! + 1}`
      : decoded
        ? measured
          ? `${seconds.toFixed(1)}s ready`
          : 'Audio ready'
        : saved
          ? 'Saved audio'
          : 'No audio ready';
  const coverageLabel = buffer
    ? [
        `Source words ${buffer.sourceStart + 1} to ${buffer.sourceEnd}.`,
        buffer.contiguous
          ? `Ready words ${buffer.contiguous.start + 1} to ${buffer.contiguous.end}.`
          : '',
        buffer.cached.length
          ? `Saved ranges: ${buffer.cached.map((range) => `${range.start + 1} to ${range.end}`).join(', ')}.`
          : '',
      ]
        .filter(Boolean)
        .join(' ')
    : '';
  return (
    <div
      className="audio-buffer-row"
      data-testid="audio-buffer"
      data-buffer-state={buffer?.status ?? 'unavailable'}
    >
      <span className="audio-buffer-label">Section audio</span>
      <div
        className="audio-buffer-track"
        role="img"
        aria-label={`Section audio availability. ${status}. ${coverageLabel}`}
        title="Green: continuous ready audio. Gray: other saved audio. The track follows source words."
      >
        {buffer?.cached.map((range) => (
          <span
            key={`${range.start}:${range.end}`}
            className="audio-cached-range"
            style={rangeStyle(range)}
            data-start={range.start}
            data-end={range.end}
          />
        ))}
        {buffer?.contiguous && (
          <span
            className="audio-ready-range"
            style={rangeStyle(buffer.contiguous)}
            data-start={buffer.contiguous.start}
            data-end={buffer.contiguous.end}
          />
        )}
        {buffer && <i className="audio-position" style={{ left: `${percent(word)}%` }} />}
      </div>
      <span className="audio-buffer-status">
        {pending && <i className="buffer-pending-dot" aria-hidden="true" />}
        {status}
        {pending && decoded && measured && ` · ${seconds.toFixed(1)}s ready`}
      </span>
      <span className="sr-only" role="status">
        {unavailable
          ? status
          : pending
            ? `Preparing word ${buffer!.pendingWord! + 1}`
            : decoded
              ? 'Audio ready'
              : saved
                ? 'Saved audio'
                : status}
      </span>
      <span className="audio-buffer-legend" aria-hidden="true">
        <i className="ready-key" />
        Ready <i className="cached-key" />
        Saved
      </span>
    </div>
  );
}
