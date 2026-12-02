/** Audio coverage uses source words, never a guessed whole-book duration. */
export interface SourceAudioRange {
  start: number;
  end: number;
}

export interface SourceBufferState {
  sourceStart: number;
  sourceEnd: number;
  /** Only the continuous, decoded queue reachable from the current source word. */
  contiguous?: SourceAudioRange;
  /** Verified saved source ranges, excluding the decoded contiguous range. */
  cached: SourceAudioRange[];
  pendingWord?: number;
  status: 'pending' | 'ready' | 'empty' | 'unavailable';
}

export function mergeSourceAudioRanges(
  ranges: SourceAudioRange[],
  bounds: SourceAudioRange,
): SourceAudioRange[] {
  const sorted = ranges
    .map(({ start, end }) => ({
      start: Math.max(bounds.start, start),
      end: Math.min(bounds.end, end),
    }))
    .filter(
      ({ start, end }) => Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start,
    )
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: SourceAudioRange[] = [];
  for (const range of sorted) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

export function sourceBufferState(input: {
  bounds: SourceAudioRange;
  word: number;
  decoded: SourceAudioRange[];
  saved: SourceAudioRange[];
  /** Internal optimization: ranges already merged and clipped to these bounds. */
  savedNormalized?: boolean;
  pendingWord?: number;
  unavailable?: boolean;
}): SourceBufferState {
  const { bounds, word } = input;
  const decoded = mergeSourceAudioRanges(input.decoded, bounds);
  const ready = decoded.find((range) => range.start <= word && range.end > word);
  const contiguous = ready ? { start: word, end: ready.end } : undefined;
  const saved = input.savedNormalized ? input.saved : mergeSourceAudioRanges(input.saved, bounds);
  const cached = saved.flatMap((range) => {
    if (!contiguous || range.end <= contiguous.start || range.start >= contiguous.end)
      return [range];
    return [
      { start: range.start, end: Math.min(range.end, contiguous.start) },
      { start: Math.max(range.start, contiguous.end), end: range.end },
    ].filter((part) => part.end > part.start);
  });
  const hasSaved = saved.some((range) => range.start <= word && range.end > word);
  return {
    sourceStart: bounds.start,
    sourceEnd: bounds.end,
    contiguous,
    cached,
    pendingWord: input.pendingWord,
    status: input.unavailable
      ? 'unavailable'
      : input.pendingWord !== undefined
        ? 'pending'
        : contiguous || hasSaved
          ? 'ready'
          : 'empty',
  };
}
