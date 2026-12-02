import type { DocumentIndex, ReadingBlock, ReadingDocument, SourceWord } from './types';

/** Display pages partition the immutable source; they are never listening units. */
export interface ReaderPage {
  section: number;
  start: number;
  end: number;
}

export function buildPages(
  doc: ReadingDocument,
  index: DocumentIndex,
  budget: number,
): ReaderPage[] {
  const size = Number.isFinite(budget) ? Math.max(1, Math.floor(budget)) : 160;
  const pages: ReaderPage[] = [];
  doc.sections.forEach((_section, section) => {
    const start = index.sectionStarts[section];
    const end = index.sectionStarts[section + 1] ?? index.words.length;
    if (start === end) pages.push({ section, start, end });
    for (let pos = start; pos < end;) {
      let stop = Math.min(pos + size, end);
      if (stop < end) {
        for (let j = stop; j > pos + size * 0.7; j--) {
          if (/[.!?][”’"')]*$/.test(index.words[j - 1].text)) {
            stop = j;
            break;
          }
        }
      }
      pages.push({ section, start: pos, end: stop });
      pos = stop;
    }
  });
  return pages;
}

export function pageForWord(pages: ReaderPage[], word: number, section?: number): number {
  if (section !== undefined) {
    const anchored = pages.findIndex(
      (p) => p.section === section && (p.start === p.end || (word >= p.start && word < p.end)),
    );
    if (anchored >= 0) return anchored;
  }
  const found = pages.findIndex((p) => word >= p.start && word < p.end);
  if (found >= 0) return found;
  if (word >= (pages.at(-1)?.end ?? 0)) return Math.max(0, pages.length - 1);
  return 0;
}

export function readingAnchor(page: ReaderPage | undefined, selectedWord: number) {
  return {
    word:
      page && selectedWord >= page.start && selectedWord < page.end
        ? selectedWord
        : (page?.start ?? 0),
    section: page?.section,
  };
}

export function isSectionStart(page: ReaderPage, index: DocumentIndex) {
  return page.start === index.sectionStarts[page.section];
}

/** Retain punctuation and whitespace between the last word and the next page's first word. */
export function blockPageSlice(block: ReadingBlock, all: SourceWord[], page: ReaderPage) {
  const words = all.filter((word) => word.index >= page.start && word.index < page.end);
  if (!words.length) return null;
  const first = words[0];
  const last = words[words.length - 1];
  const next = all[all.indexOf(last) + 1];
  return {
    words,
    start: first === all[0] ? 0 : first.start,
    end: next ? next.start : block.text.length,
  };
}

/** Images and unindexed punctuation stay with the nearest source word, exactly once. */
export function pageForUnindexedBlock(
  pages: ReaderPage[],
  index: DocumentIndex,
  section: number,
  block: number,
  blockCount: number,
) {
  for (let i = block + 1; i < blockCount; i++) {
    const words = index.blockWords[`${section}:${i}`];
    if (words?.length) return pageForWord(pages, words[0].index, section);
  }
  for (let i = block - 1; i >= 0; i--) {
    const words = index.blockWords[`${section}:${i}`];
    if (words?.length) return pageForWord(pages, words[words.length - 1].index, section);
  }
  return Math.max(
    0,
    pages.findIndex((page) => page.section === section),
  );
}

export function sourceTitleBlock(doc: ReadingDocument, section: number): number | undefined {
  const blocks = doc.sections[section]?.blocks ?? [];
  const first = blocks.findIndex((block) => block.kind !== 'image' && block.text.trim());
  // Navigation labels often abbreviate a source heading. Keep that original
  // heading (and its word IDs), rather than insert another version above it.
  return first >= 0 && blocks[first].kind === 'heading' ? first : undefined;
}
