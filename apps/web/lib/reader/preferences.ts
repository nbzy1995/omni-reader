export const READER_PREFERENCES_KEY = 'omni-reader:presentation:v1';
export const READING_FONTS = [
  { id: 'georgia', label: 'Georgia', family: 'Georgia, "Times New Roman", serif', width: 0.53 },
  {
    id: 'palatino',
    label: 'Palatino',
    family: 'Palatino, "Palatino Linotype", "Book Antiqua", serif',
    width: 0.53,
  },
  { id: 'times', label: 'Times', family: '"Times New Roman", Times, serif', width: 0.51 },
  {
    id: 'system',
    label: 'System sans',
    family: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    width: 0.54,
  },
] as const;
export type ReadingFont = (typeof READING_FONTS)[number]['id'];
export type PaneName = 'library' | 'contents' | 'saved';
export interface ReaderPreferences {
  fontSize: number;
  fontFamily: ReadingFont;
  libraryWidth: number;
  voiceWidth: number;
  libraryHeight: number;
  contentsHeight: number;
  savedHeight: number;
  collapsed: Record<PaneName, boolean>;
  sidebarHidden: boolean;
  voiceHidden: boolean;
}
export const DEFAULT_READER_PREFERENCES: ReaderPreferences = {
  fontSize: 21,
  fontFamily: 'georgia',
  libraryWidth: 256,
  voiceWidth: 280,
  libraryHeight: 190,
  contentsHeight: 300,
  savedHeight: 128,
  collapsed: { library: false, contents: false, saved: true },
  sidebarHidden: false,
  voiceHidden: false,
};
export function boundedSize(value: unknown, fallback: number, min: number, max: number) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.round(Math.max(min, Math.min(max, value)))
    : fallback;
}

/** Tolerate old, corrupt or newer settings without touching book/model stores. */
export function readReaderPreferences(storage: Pick<Storage, 'getItem'>): ReaderPreferences {
  const fallback = {
    ...DEFAULT_READER_PREFERENCES,
    collapsed: { ...DEFAULT_READER_PREFERENCES.collapsed },
  };
  try {
    const raw: unknown = JSON.parse(storage.getItem(READER_PREFERENCES_KEY) || 'null');
    const p = raw && typeof raw === 'object' ? (raw as Partial<ReaderPreferences>) : {};
    const legacy = Number(storage.getItem('cadence:font'));
    return {
      fontSize: boundedSize(p.fontSize, legacy >= 14 && legacy <= 40 ? legacy : 21, 14, 40),
      fontFamily: READING_FONTS.some((font) => font.id === p.fontFamily)
        ? p.fontFamily!
        : fallback.fontFamily,
      libraryWidth: boundedSize(p.libraryWidth, fallback.libraryWidth, 220, 440),
      voiceWidth: boundedSize(p.voiceWidth, fallback.voiceWidth, 250, 440),
      libraryHeight: boundedSize(p.libraryHeight, fallback.libraryHeight, 88, 480),
      contentsHeight: boundedSize(p.contentsHeight, fallback.contentsHeight, 140, 680),
      savedHeight: boundedSize(p.savedHeight, fallback.savedHeight, 80, 480),
      collapsed: Object.fromEntries(
        (['library', 'contents', 'saved'] as PaneName[]).map((key) => [
          key,
          typeof p.collapsed?.[key] === 'boolean' ? p.collapsed[key] : fallback.collapsed[key],
        ]),
      ) as Record<PaneName, boolean>,
      sidebarHidden: typeof p.sidebarHidden === 'boolean' ? p.sidebarHidden : false,
      voiceHidden: typeof p.voiceHidden === 'boolean' ? p.voiceHidden : false,
    };
  } catch {
    return fallback;
  }
}
