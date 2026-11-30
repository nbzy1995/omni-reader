import type { DocumentIndex, ReadingDocument, ReadingOutlineAnchor, ReadingUnit } from './types';

export type { ReadingUnit } from './types';

interface Boundary {
  start: number;
  title: string;
  depth: number;
  order: number;
}

function anchorWord(
  anchor: ReadingOutlineAnchor,
  document: ReadingDocument,
  index: DocumentIndex,
): number | undefined {
  const section = document.sections[anchor.section];
  if (!section || !Number.isInteger(anchor.block) || anchor.block < 0) return;
  for (let block = anchor.block; block < section.blocks.length; block++) {
    const words = index.blockWords[`${anchor.section}:${block}`] || [];
    const offset =
      block === anchor.block && Number.isFinite(anchor.offset) ? Math.max(0, anchor.offset) : 0;
    const next = words.find((word) => word.end > offset);
    if (next) return next.index;
  }
}

/**
 * Preserve physical reading sections/pages and derive independent listening units.
 * EPUB navigation, PDF bookmarks, or semantic headings supply boundaries. Page
 * breaks, arbitrary word counts, and bold labels never supply boundaries.
 */
export function getReadingUnits(document: ReadingDocument, index: DocumentIndex): ReadingUnit[] {
  if (!index.words.length) return [];
  let boundaries: Boundary[] = [];
  for (const [order, anchor] of (document.outline || []).entries()) {
    const start = anchorWord(anchor, document, index);
    if (start !== undefined && anchor.title?.trim())
      boundaries.push({
        start,
        title: anchor.title.trim(),
        depth: Math.max(0, anchor.depth || 0),
        order,
      });
  }
  if (!boundaries.length) {
    // This also migrates old saved documents safely, without manufacturing an
    // outline from their physical EPUB spine items or PDF pages.
    document.sections.forEach((section, sectionIndex) =>
      section.blocks.forEach((block, blockIndex) => {
        const words = index.blockWords[`${sectionIndex}:${blockIndex}`];
        if (block.kind === 'heading' && block.text.trim() && words?.length) {
          boundaries.push({
            start: words[0].index,
            title: block.text.trim(),
            depth: Math.max(0, (block.level || 1) - 1),
            order: boundaries.length,
          });
        }
      }),
    );
  }
  if (!boundaries.length)
    boundaries.push({ start: 0, title: document.title || 'Document', depth: 0, order: 0 });
  boundaries.sort((a, b) => a.start - b.start || a.depth - b.depth || a.order - b.order);
  const unique: Boundary[] = [];
  for (const boundary of boundaries) {
    if (unique.at(-1)?.start === boundary.start) {
      // A parent and first child often share a destination. The deepest target
      // is the smallest available unit; do not create duplicate source ranges.
      unique[unique.length - 1] = boundary;
    } else unique.push(boundary);
  }
  if (unique[0].start > 0)
    unique.unshift({ start: 0, title: document.title || 'Opening', depth: 0, order: -1 });
  for (let i = 0; i + 1 < unique.length;) {
    const parent = unique[i];
    const child = unique[i + 1];
    // Keep genuine parent introductions. A heading alone is carried into the
    // first child, so a title does not become a tiny standalone listening unit.
    const onlyHeadings =
      child.depth > parent.depth &&
      index.words
        .slice(parent.start, child.start)
        .every((word) => document.sections[word.section].blocks[word.block].kind === 'heading');
    if (onlyHeadings) {
      child.start = parent.start;
      unique.splice(i, 1);
    } else i++;
  }
  return unique.map((boundary, position) => {
    const end = unique[position + 1]?.start ?? index.words.length;
    return {
      id: `${document.id}:unit:${boundary.start}-${end}`,
      title: boundary.title,
      start: boundary.start,
      end,
      section: index.words[boundary.start].section,
      depth: boundary.depth,
    };
  });
}

export function readingUnitAt(units: ReadingUnit[], word: number): ReadingUnit | undefined {
  if (!units.length) return;
  const position = Number.isFinite(word) ? word : 0;
  return (
    units.find((unit) => position >= unit.start && position < unit.end) ||
    (position < units[0].start ? units[0] : units[units.length - 1])
  );
}
