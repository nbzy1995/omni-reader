export type BlockKind = 'heading' | 'paragraph' | 'quote' | 'list' | 'image';
export interface ReadingBlock {
  id: string;
  kind: BlockKind;
  text: string;
  level?: number;
  src?: string;
  alt?: string;
}
export interface ReadingSection {
  id: string;
  title: string;
  blocks: ReadingBlock[];
  sourceHref?: string;
}
/** An author-supplied navigation target in the unchanged extracted source. */
export interface ReadingOutlineAnchor {
  id: string;
  title: string;
  section: number;
  block: number;
  offset: number;
  depth: number;
}
/** A logical listening unit. Word ranges are global and end is exclusive. */
export interface ReadingUnit {
  id: string;
  title: string;
  start: number;
  end: number;
  section: number;
  depth: number;
}
export interface ReadingDocument {
  id: string;
  title: string;
  author: string;
  format: 'epub' | 'pdf' | 'article' | 'text';
  sections: ReadingSection[];
  outline?: ReadingOutlineAnchor[];
  cover?: string;
  sourceUrl?: string;
  importedAt: number;
  warnings: string[];
}
export interface SourceWord {
  index: number;
  section: number;
  block: number;
  start: number;
  end: number;
  text: string;
}
export interface DocumentIndex {
  words: SourceWord[];
  sectionStarts: number[];
  blockWords: Record<string, SourceWord[]>;
}
export interface WordTiming {
  start: number;
  end: number;
  charStart: number;
  charEnd: number;
}
/** Whole submitted passage verified independently; no word or sentence boundaries claimed. */
export interface PassageFallback {
  reason: 'word-alignment-unavailable';
  granularity: 'passage';
  charStart: 0;
  charEnd: number;
  verification: {
    method: 'independent-unprompted-asr-lexical-agreement';
    sourcePromptUsed: false;
    completeLexicalAgreement: true;
    sourceSha256: string;
    pcmFloat32Sha256: string;
    audioSha256: string;
    wordCount: number;
    [key: string]: unknown;
  };
}
export interface NarrationAudio {
  audio: Blob;
  timings: WordTiming[];
  duration: number;
  timing: 'model' | 'forced-alignment' | 'verified-passage' | 'none';
  passageFallback?: PassageFallback;
  model: string;
  synthesisIdentity?: string;
  pcm?: Float32Array;
  sampleRate?: number;
}
export interface LibraryRecord {
  document: ReadingDocument;
  position: number;
  updatedAt: number;
  bookmarks: { word: number; label: string }[];
}
