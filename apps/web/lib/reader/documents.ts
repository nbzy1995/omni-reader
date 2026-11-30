import { unzipSync, strFromU8 } from 'fflate';
import { Readability } from '@mozilla/readability';
import type {
  DocumentIndex,
  ReadingBlock,
  ReadingDocument,
  ReadingOutlineAnchor,
  ReadingSection,
  SourceWord,
} from './types';

const MAX_FILE = 60 * 1024 * 1024;
const MAX_EXPANDED = 180 * 1024 * 1024;
const MAX_ENTRY = 25 * 1024 * 1024;
const TEXT_DECODER = new TextDecoder();

function xml(text: string, label: string): Document {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length)
    throw new Error(`${label} contains invalid XML.`);
  return doc;
}
function elements(doc: Document | Element, name: string): Element[] {
  return Array.from(doc.getElementsByTagNameNS('*', name));
}
function itemText(doc: Document | Element, name: string): string {
  return elements(doc, name)[0]?.textContent?.trim() || '';
}
function resolvePath(base: string, href: string): string {
  if (/^[a-z][a-z\d+.-]*:/i.test(href) || href.startsWith('//')) return '';
  if (!href.trim()) return '';
  let decoded: string;
  try {
    decoded = decodeURIComponent(href.split('#')[0].split('?')[0]);
  } catch {
    return '';
  }
  if (!decoded) return base;
  const stack = base.split('/').slice(0, -1);
  if (decoded.startsWith('/')) stack.length = 0;
  for (const part of decoded.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!stack.length) return '';
      stack.pop();
    } else stack.push(part);
  }
  return stack.join('/');
}
function imageData(bytes: Uint8Array | undefined, path: string): string | undefined {
  if (!bytes || bytes.length > 12 * 1024 * 1024) return;
  const ext = path.split('.').pop()?.toLowerCase();
  const mime = (
    {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      gif: 'image/gif',
      webp: 'image/webp',
      avif: 'image/avif',
    } as Record<string, string>
  )[ext || ''];
  if (!mime) return; // SVG is deliberately not inserted as executable markup.
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return `data:${mime};base64,${btoa(binary)}`;
}
interface TextAnchor {
  id: string;
  offset: number;
}
interface SourceAnchor {
  block: number;
  offset: number;
}
function visibleText(node: Node): { text: string; anchors: TextAnchor[] } {
  if (node.nodeType === 3) return { text: node.nodeValue || '', anchors: [] };
  if (node.nodeType !== 1) return { text: '', anchors: [] };
  const el = node as Element;
  if (isHidden(el)) return { text: '', anchors: [] };
  const id =
    el.getAttribute('id') ||
    (el.localName.toLowerCase() === 'a' ? el.getAttribute('name') : '') ||
    '';
  const anchors: TextAnchor[] = id ? [{ id, offset: 0 }] : [];
  if (el.localName.toLowerCase() === 'br') return { text: '\n', anchors };
  let text = '';
  for (const child of Array.from(el.childNodes)) {
    const result = visibleText(child);
    anchors.push(
      ...result.anchors.map((anchor) => ({ ...anchor, offset: text.length + anchor.offset })),
    );
    text += result.text;
  }
  return { text, anchors };
}
function isHidden(el: Element): boolean {
  return (
    /^(script|style|noscript|template|iframe|object|embed|head|audio|video)$/i.test(el.localName) ||
    el.hasAttribute('hidden') ||
    el.getAttribute('aria-hidden') === 'true' ||
    /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(el.getAttribute('style') || '')
  );
}

/** Extract inert reading blocks. No source HTML or JavaScript is mounted in the page. */
export function blocksFromHTML(
  doc: Document,
  prefix: string,
  resolveImage?: (href: string) => string | undefined,
  sourceAnchors?: Map<string, SourceAnchor>,
): ReadingBlock[] {
  const body = doc.body || elements(doc, 'body')[0] || doc.documentElement;
  const blocks: ReadingBlock[] = [];
  const atomic = /^(h[1-6]|p|li|blockquote|pre|figcaption|td|th|dt|dd)$/i;
  const containers =
    /^(div|section|article|main|aside|nav|header|footer|ul|ol|dl|table|tbody|thead|tfoot|tr|figure|body|html)$/i;
  const remember = (id: string, block: number, offset: number) => {
    if (id && sourceAnchors && !sourceAnchors.has(id)) sourceAnchors.set(id, { block, offset });
  };
  const pushText = (
    text: string,
    kind: ReadingBlock['kind'] = 'paragraph',
    level?: number,
    anchors: TextAnchor[] = [],
  ) => {
    // Preserve original characters inside a block. Only outside whitespace is non-reading layout.
    const leading = text.length - text.trimStart().length;
    const length = text.trim().length;
    for (const anchor of anchors)
      remember(anchor.id, blocks.length, Math.max(0, Math.min(length, anchor.offset - leading)));
    if (text.trim())
      blocks.push({
        id: `${prefix}-b${blocks.length}`,
        kind,
        text: text.trim(),
        ...(level ? { level } : {}),
      });
  };
  function walk(node: Node, inherited: ReadingBlock['kind'] = 'paragraph'): void {
    if (node.nodeType === 3) {
      pushText(node.nodeValue || '', inherited);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (isHidden(el)) return;
    const tag = el.localName.toLowerCase();
    remember(
      el.getAttribute('id') || (tag === 'a' ? el.getAttribute('name') : '') || '',
      blocks.length,
      0,
    );
    if (tag === 'img' || tag === 'image') {
      const href =
        el.getAttribute('src') ||
        el.getAttribute('href') ||
        el.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ||
        '';
      const src = resolveImage?.(href);
      const alt = el.getAttribute('alt') || '';
      if (src)
        blocks.push({ id: `${prefix}-b${blocks.length}`, kind: 'image', text: '', src, alt });
      return;
    }
    const kind: ReadingBlock['kind'] = /^h[1-6]$/.test(tag)
      ? 'heading'
      : tag === 'blockquote'
        ? 'quote'
        : /^(li|dt|dd)$/.test(tag)
          ? 'list'
          : inherited;
    const level = /^h[1-6]$/.test(tag) ? Number(tag[1]) : undefined;
    const hasNestedBlocks = Array.from(el.children).some(
      (child) => atomic.test(child.localName) || containers.test(child.localName),
    );
    const hasImage = Boolean(el.querySelector('img, image'));
    if (atomic.test(tag) && !hasNestedBlocks && !hasImage) {
      const result = visibleText(el);
      pushText(result.text, kind, level, result.anchors);
      return;
    }
    let pending = '';
    let pendingAnchors: TextAnchor[] = [];
    const flush = () => {
      pushText(pending, kind, level, pendingAnchors);
      pending = '';
      pendingAnchors = [];
    };
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === 1) {
        const ce = child as Element;
        if (isHidden(ce)) continue;
        if (
          atomic.test(ce.localName) ||
          containers.test(ce.localName) ||
          /^(img|image|svg)$/.test(ce.localName) ||
          ce.querySelector('img, image')
        ) {
          flush();
          walk(child, kind);
          continue;
        }
      }
      const result = visibleText(child);
      pendingAnchors.push(
        ...result.anchors.map((anchor) => ({ ...anchor, offset: pending.length + anchor.offset })),
      );
      pending += result.text;
    }
    flush();
  }
  walk(body);
  return blocks;
}
async function stableId(format: string, bytes: ArrayBuffer): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return `${format}-${Array.from(new Uint8Array(digest))
      .slice(0, 12)
      .map((n) => n.toString(16).padStart(2, '0'))
      .join('')}`;
  }
  let hash = 2166136261;
  for (const byte of new Uint8Array(bytes)) hash = Math.imul(hash ^ byte, 16777619);
  return `${format}-${(hash >>> 0).toString(16)}-${bytes.byteLength}`;
}

export async function importFile(file: File): Promise<ReadingDocument> {
  if (!file.size)
    throw new Error('This file is empty. Choose an EPUB, a text PDF, or a text file.');
  if (file.size > MAX_FILE)
    throw new Error('This prototype accepts files up to 60 MB. Choose a smaller book.');
  const bytes = await file.arrayBuffer();
  const extension = file.name.split('.').pop()?.toLowerCase();
  if (extension === 'epub') return importEPUB(bytes, file.name);
  if (extension === 'pdf' || file.type === 'application/pdf') return importPDF(bytes, file.name);
  if (
    extension === 'html' ||
    extension === 'htm' ||
    ['text/html', 'application/xhtml+xml'].includes(file.type)
  ) {
    const html = new DOMParser().parseFromString(TEXT_DECODER.decode(bytes), 'text/html');
    const blocks = blocksFromHTML(html, 'html');
    if (!blocks.some((block) => block.text.trim()))
      throw new Error('This HTML file has no readable text.');
    const title = html.title?.trim() || file.name.replace(/\.[^.]+$/, '');
    const author = html.querySelector('meta[name="author"]')?.getAttribute('content')?.trim() || '';
    return {
      id: await stableId('html', bytes),
      title,
      author,
      format: 'article',
      importedAt: Date.now(),
      warnings: [
        'HTML is shown as safe reading text. Scripts, embedded media, and externally loaded images are not included.',
      ],
      sections: [{ id: 'html-0', title, blocks }],
    };
  }
  if (
    extension === 'txt' ||
    extension === 'md' ||
    ['text/plain', 'text/markdown'].includes(file.type)
  ) {
    const text = TEXT_DECODER.decode(bytes);
    if (!text.trim()) throw new Error('This text file has no readable text.');
    return {
      id: await stableId('text', bytes),
      title: file.name.replace(/\.[^.]+$/, ''),
      author: '',
      format: 'text',
      importedAt: Date.now(),
      warnings: [],
      sections: [
        {
          id: 'text-0',
          title: 'Text',
          blocks: text
            .split(/\n[\t ]*\n/)
            .filter((t) => t.trim())
            .map((text, i) => ({ id: `text-b${i}`, kind: 'paragraph', text })),
        },
      ],
    };
  }
  throw new Error('Choose an .epub, .pdf, .txt, .md, or .html file.');
}

export async function importEPUB(
  bytes: ArrayBuffer,
  filename = 'Book.epub',
): Promise<ReadingDocument> {
  let files: Record<string, Uint8Array>;
  let expanded = 0;
  try {
    files = unzipSync(new Uint8Array(bytes), {
      filter(entry) {
        expanded += entry.originalSize;
        if (entry.originalSize > MAX_ENTRY || expanded > MAX_EXPANDED)
          throw new Error('This EPUB expands beyond the prototype’s size limit.');
        return /(?:\.(?:xhtml|html|htm|opf|ncx|xml|jpe?g|png|gif|webp|avif)$|(?:^|\/)mimetype$)/i.test(
          entry.name,
        );
      },
    });
  } catch (error) {
    if (error instanceof Error && /size limit/.test(error.message)) throw error;
    throw new Error(
      'This EPUB could not be opened. It may be damaged, encrypted, or not a valid EPUB.',
    );
  }
  const read = (path: string) => (files[path] ? strFromU8(files[path]) : '');
  if (!files['META-INF/container.xml'])
    throw new Error('This EPUB is missing its container metadata.');
  const container = xml(read('META-INF/container.xml'), 'EPUB container');
  const opfPath =
    elements(container, 'rootfile')
      .find((e) => e.getAttribute('media-type') === 'application/oebps-package+xml')
      ?.getAttribute('full-path') || elements(container, 'rootfile')[0]?.getAttribute('full-path');
  if (!opfPath || !files[opfPath]) throw new Error('This EPUB is missing its book manifest.');
  if (files['META-INF/encryption.xml']) {
    const encrypted = xml(read('META-INF/encryption.xml'), 'EPUB encryption metadata');
    const encryptedContent = elements(encrypted, 'EncryptedData').some((entry) => {
      const algorithm = elements(entry, 'EncryptionMethod')[0]?.getAttribute('Algorithm') || '';
      return !algorithm.includes('embedding') && !algorithm.includes('obfuscation');
    });
    if (encryptedContent)
      throw new Error(
        'This EPUB is protected by DRM. Open an unencrypted EPUB that you are allowed to read.',
      );
  }
  const opf = xml(read(opfPath), 'EPUB manifest');
  const manifest = new Map<string, { path: string; type: string; properties: string }>();
  for (const item of elements(opf, 'item')) {
    manifest.set(item.getAttribute('id') || '', {
      path: resolvePath(opfPath, item.getAttribute('href') || ''),
      type: item.getAttribute('media-type') || '',
      properties: item.getAttribute('properties') || '',
    });
  }
  const labels = new Map<string, string>();
  interface NavigationTarget {
    title: string;
    path: string;
    fragment: string;
    depth: number;
  }
  const navigationTarget = (
    base: string,
    href: string,
    title: string,
    depth: number,
  ): NavigationTarget | undefined => {
    const path = resolvePath(base, href);
    let fragment = '';
    try {
      fragment = decodeURIComponent(href.includes('#') ? href.slice(href.indexOf('#') + 1) : '');
    } catch {
      return;
    }
    if (path && title.trim())
      return { title: title.replace(/\s+/g, ' ').trim(), path, fragment, depth };
  };
  const ncxTargets: NavigationTarget[] = [];
  const ncx = [...manifest.values()].find((i) => i.type === 'application/x-dtbncx+xml');
  if (ncx && files[ncx.path]) {
    try {
      for (const point of elements(xml(read(ncx.path), 'EPUB contents'), 'navPoint')) {
        const content = Array.from(point.children)
          .find((child) => child.localName === 'content')
          ?.getAttribute('src');
        const navLabel = Array.from(point.children).find((child) => child.localName === 'navLabel');
        const label = navLabel ? itemText(navLabel, 'text') : '';
        let depth = 0;
        for (let parent = point.parentElement; parent; parent = parent.parentElement)
          if (parent.localName === 'navPoint') depth++;
        const target = content ? navigationTarget(ncx.path, content, label, depth) : undefined;
        if (target) {
          ncxTargets.push(target);
          if (!labels.has(target.path)) labels.set(target.path, target.title);
        }
      }
    } catch {
      /* chapter headings remain usable if optional navigation is invalid */
    }
  }
  const navTargets: NavigationTarget[] = [];
  const nav = [...manifest.values()].find((i) => i.properties.split(/\s+/).includes('nav'));
  if (nav && files[nav.path]) {
    const navDoc = new DOMParser().parseFromString(read(nav.path), 'text/html');
    const toc = Array.from(navDoc.querySelectorAll('nav')).find((n) =>
      /(?:^|\s)(?:toc|doc-toc)(?:\s|$)/.test(
        n.getAttribute('epub:type') || n.getAttribute('role') || '',
      ),
    );
    for (const anchor of Array.from(toc?.querySelectorAll('a[href]') || [])) {
      let depth = -1;
      for (
        let parent = anchor.parentElement;
        parent && parent !== toc;
        parent = parent.parentElement
      )
        if (/^(ol|ul)$/.test(parent.localName)) depth++;
      const target = navigationTarget(
        nav.path,
        anchor.getAttribute('href') || '',
        anchor.textContent || '',
        Math.max(0, depth),
      );
      if (target) {
        navTargets.push(target);
        if (!labels.has(target.path)) labels.set(target.path, target.title);
      }
    }
  }
  const warnings: string[] = [];
  const sections: ReadingSection[] = [];
  const sectionAnchors = new Map<string, { section: number; anchors: Map<string, SourceAnchor> }>();
  const spine = elements(opf, 'spine')[0];
  if (!spine) throw new Error('This EPUB has no reading order.');
  for (const itemref of elements(spine, 'itemref')) {
    const entry = manifest.get(itemref.getAttribute('idref') || '');
    if (!entry || !files[entry.path]) {
      warnings.push('One item in the EPUB reading order is missing.');
      continue;
    }
    if (!/html|xhtml/.test(entry.type)) {
      warnings.push(`A non-text reading-order item was skipped: ${entry.path}.`);
      continue;
    }
    const id = `epub-s${sections.length}`;
    const content = new DOMParser().parseFromString(read(entry.path), 'text/html');
    const anchors = new Map<string, SourceAnchor>();
    const blocks = blocksFromHTML(
      content,
      id,
      (href) => {
        const path = resolvePath(entry.path, href);
        return imageData(files[path], path);
      },
      anchors,
    );
    if (!blocks.length) continue;
    const title =
      labels.get(entry.path) ||
      blocks.find((b) => b.kind === 'heading')?.text ||
      blocks.find((b) => b.text && b.text.trim().length < 160)?.text ||
      `Section ${sections.length + 1}`;
    if (!sectionAnchors.has(entry.path))
      sectionAnchors.set(entry.path, { section: sections.length, anchors });
    sections.push({ id, title: title.replace(/\s+/g, ' ').trim(), blocks, sourceHref: entry.path });
  }
  if (
    !sections.some((section) =>
      section.blocks.some((block) => block.kind !== 'image' && block.text.trim()),
    )
  )
    throw new Error(
      'This EPUB has no selectable text. Image-only books need OCR before narration.',
    );
  const coverId = elements(opf, 'meta')
    .find((e) => e.getAttribute('name') === 'cover')
    ?.getAttribute('content');
  const coverEntry =
    [...manifest.values()].find((i) => i.properties.split(/\s+/).includes('cover-image')) ||
    (coverId ? manifest.get(coverId) : undefined);
  const cover = coverEntry ? imageData(files[coverEntry.path], coverEntry.path) : undefined;
  const outline: ReadingOutlineAnchor[] = [];
  for (const [position, target] of (navTargets.length ? navTargets : ncxTargets).entries()) {
    const source = sectionAnchors.get(target.path);
    if (!source) continue;
    const anchor = target.fragment ? source.anchors.get(target.fragment) : { block: 0, offset: 0 };
    if (!anchor) continue; // A missing fragment must not silently target the whole spine item.
    outline.push({
      id: `epub-outline-${position}`,
      title: target.title,
      section: source.section,
      ...anchor,
      depth: target.depth,
    });
  }
  return {
    id: await stableId('epub', bytes),
    title: itemText(opf, 'title') || filename.replace(/\.epub$/i, ''),
    author: elements(opf, 'creator')
      .map((e) => e.textContent?.trim())
      .filter(Boolean)
      .join(', '),
    format: 'epub',
    sections,
    ...(outline.length ? { outline } : {}),
    cover,
    importedAt: Date.now(),
    warnings: [...new Set(warnings)],
  };
}

export async function importPDF(
  bytes: ArrayBuffer,
  filename = 'Document.pdf',
): Promise<ReadingDocument> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes.slice(0)),
    useSystemFonts: true,
  });
  let pdf;
  try {
    pdf = await loadingTask.promise;
  } catch (error) {
    await loadingTask.destroy().catch(() => {});
    if (error instanceof Error && /password/i.test(error.name + error.message))
      throw new Error('This PDF needs a password. Save an unlocked copy before importing.');
    throw new Error('This PDF could not be read. Try another file or an unlocked copy.');
  }
  try {
    if (pdf.numPages > 1200) throw new Error('This prototype accepts PDFs with up to 1,200 pages.');
    const meta = await pdf.getMetadata().catch(() => null);
    const info = (meta?.info || {}) as { Title?: string; Author?: string };
    const sections: ReadingSection[] = [];
    const emptyPages: number[] = [];
    interface PDFOutlineItem {
      title: string;
      dest: string | unknown[] | null;
      items?: PDFOutlineItem[];
    }
    interface PDFOutlineTarget {
      id: string;
      title: string;
      pageIndex: number;
      top?: number;
      depth: number;
    }
    const targets: PDFOutlineTarget[] = [];
    const visitOutline = async (items: PDFOutlineItem[], depth: number): Promise<void> => {
      for (const item of items) {
        try {
          const destination =
            typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest;
          if (Array.isArray(destination) && destination.length >= 2 && item.title?.trim()) {
            const reference = destination[0];
            const pageIndex =
              typeof reference === 'number'
                ? reference
                : reference &&
                    typeof reference === 'object' &&
                    'num' in reference &&
                    'gen' in reference
                  ? await pdf.getPageIndex(reference as { num: number; gen: number })
                  : -1;
            if (Number.isInteger(pageIndex) && pageIndex >= 0 && pageIndex < pdf.numPages) {
              const kind = (destination[1] as { name?: string } | undefined)?.name;
              const candidateTop =
                kind === 'XYZ'
                  ? destination[3]
                  : kind === 'FitH' || kind === 'FitBH'
                    ? destination[2]
                    : kind === 'FitR'
                      ? destination[5]
                      : undefined;
              const top =
                typeof candidateTop === 'number' && Number.isFinite(candidateTop)
                  ? candidateTop
                  : undefined;
              targets.push({
                id: `pdf-outline-${targets.length}`,
                title: item.title.replace(/\s+/g, ' ').trim(),
                pageIndex,
                ...(top !== undefined ? { top } : {}),
                depth,
              });
            }
          }
        } catch {
          /* Invalid optional bookmarks do not prevent reading the PDF. */
        }
        if (item.items?.length) await visitOutline(item.items, depth + 1);
      }
    };
    const nativeOutline = await pdf.getOutline().catch(() => null);
    if (nativeOutline) await visitOutline(nativeOutline, 0);
    const outline: ReadingOutlineAnchor[] = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent({ disableNormalization: true });
      let text = '';
      let priorY: number | undefined;
      let priorRight: number | undefined;
      const pageTargets = targets.filter((target) => target.pageIndex === pageNumber - 1);
      const positions: { offset: number; y: number; height: number }[] = [];
      for (const item of content.items) {
        if (!('str' in item)) continue;
        const y = item.transform[5];
        if (
          priorY !== undefined &&
          Math.abs(y - priorY) > Math.max(2, item.height * 0.35) &&
          text &&
          !text.endsWith('\n')
        )
          text += '\n';
        const gap = priorRight === undefined ? 0 : item.transform[4] - priorRight;
        if (
          text &&
          !/\s$/.test(text) &&
          item.str &&
          !/^\s/.test(item.str) &&
          gap > Math.max(1, item.height * 0.15)
        )
          text += ' ';
        if (pageTargets.length && item.str.trim())
          positions.push({ offset: text.length, y, height: item.height });
        text += item.str;
        if (item.hasEOL) text += '\n';
        priorY = y;
        priorRight = item.transform[4] + item.width;
      }
      if (!text.trim()) emptyPages.push(pageNumber);
      const leading = text.length - text.trimStart().length;
      for (const target of pageTargets) {
        const position =
          target.top === undefined
            ? { offset: 0 }
            : positions.find((item) => item.y <= target.top! + Math.max(2, item.height * 0.35));
        // XYZ/FitH bookmarks can begin midway through a physical page. Use the
        // first extracted item at/below the destination, not the page boundary.
        // A destination after its final item points to the following page.
        const section = position ? pageNumber - 1 : pageNumber;
        if (section < pdf.numPages)
          outline.push({
            id: target.id,
            title: target.title,
            section,
            block: 0,
            offset: position ? Math.max(0, position.offset - leading) : 0,
            depth: target.depth,
          });
      }
      sections.push({
        id: `pdf-p${pageNumber}`,
        title: `Page ${pageNumber}`,
        sourceHref: `page=${pageNumber}`,
        blocks: text.trim()
          ? [{ id: `pdf-p${pageNumber}-b0`, kind: 'paragraph', text: text.trim() }]
          : [],
      });
      page.cleanup();
    }
    if (emptyPages.length === pdf.numPages)
      throw new Error(
        'This PDF has no extractable text. It may be scanned. OCR is not included in this prototype.',
      );
    const warnings = [
      'PDF text is reflowed in extraction order. Columns, formulas, figures, and headers may need checking against the original PDF.',
    ];
    if (emptyPages.length)
      warnings.push(
        `${emptyPages.length} page${emptyPages.length === 1 ? '' : 's'} had no extractable text (${emptyPages.slice(0, 12).join(', ')}${emptyPages.length > 12 ? ', …' : ''}). These pages need OCR.`,
      );
    return {
      id: await stableId('pdf', bytes),
      title: info.Title?.trim() || filename.replace(/\.pdf$/i, ''),
      author: info.Author?.trim() || '',
      format: 'pdf',
      sections,
      ...(outline.length ? { outline } : {}),
      importedAt: Date.now(),
      warnings,
    };
  } finally {
    await loadingTask.destroy();
  }
}

export async function importArticle(url: string): Promise<ReadingDocument> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Enter a complete http:// or https:// article URL.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol))
    throw new Error('Only http:// and https:// article URLs are supported.');
  const response = await fetch('/api/article', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: parsed.href }),
  });
  const result = (await response.json()) as { html?: string; url?: string; error?: string };
  if (!response.ok || !result.html)
    throw new Error(
      result.error || 'This article could not be fetched. Try pasting the text into a .txt file.',
    );
  return importArticleHTML(result.html, result.url || parsed.href);
}
export async function importArticleHTML(html: string, url: string): Promise<ReadingDocument> {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const headingTitle = (
    doc.querySelector('article h1, main h1') || doc.querySelector('h1')
  )?.textContent
    ?.replace(/\s+/g, ' ')
    .trim();
  const pageTitle = headingTitle && headingTitle.length < 240 ? headingTitle : doc.title?.trim();
  const base = doc.createElement('base');
  base.href = url;
  doc.head.insertBefore(base, doc.head.firstChild);
  doc.querySelectorAll('script,style,iframe,object,embed,noscript,form').forEach((e) => e.remove());
  const article = new Readability(doc, { charThreshold: 80, maxElemsToParse: 80000 }).parse();
  if (!article?.content || !article.textContent?.trim())
    throw new Error(
      'No readable article was found. This page may need a login, browser interaction, or pasted text.',
    );
  const clean = new DOMParser().parseFromString(article.content, 'text/html');
  const blocks = blocksFromHTML(clean, 'article');
  if (!blocks.length) throw new Error('No readable text was found on this page.');
  const bytes = new TextEncoder().encode(url + '\n' + blocks.map((b) => b.text).join('\n')).buffer;
  return {
    id: await stableId('article', bytes),
    title: pageTitle || article.title?.trim() || new URL(url).hostname,
    author: article.byline?.trim() || '',
    format: 'article',
    sourceUrl: url,
    sections: [{ id: 'article-0', title: pageTitle || article.title?.trim() || 'Article', blocks }],
    importedAt: Date.now(),
    warnings: [
      'Article view contains extracted article text. Check the original for interactive content, figures, or material behind a login.',
    ],
  };
}

export function indexDocument(document: ReadingDocument): DocumentIndex {
  const words: SourceWord[] = [];
  const sectionStarts: number[] = [];
  const blockWords: Record<string, SourceWord[]> = {};
  // Keep punctuation attached to whitespace-delimited English words. Segment unspaced CJK/Thai text.
  const segmenter =
    typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'word' })
      : null;
  document.sections.forEach((section, s) => {
    sectionStarts.push(words.length);
    section.blocks.forEach((block, b) => {
      const local: SourceWord[] = [];
      if (block.kind !== 'image') {
        for (const match of block.text.matchAll(/\S+/gu)) {
          const token = match[0];
          const offset = match.index!;
          const parts =
            segmenter && /[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(token)
              ? Array.from(segmenter.segment(token)).filter((p) => p.isWordLike)
              : [{ segment: token, index: 0 }];
          for (const part of parts) {
            const word: SourceWord = {
              index: words.length,
              section: s,
              block: b,
              start: offset + part.index,
              end: offset + part.index + part.segment.length,
              text: part.segment,
            };
            words.push(word);
            local.push(word);
          }
        }
      }
      blockWords[`${s}:${b}`] = local;
    });
  });
  return { words, sectionStarts, blockWords };
}

/** endWord is exclusive. Each returned offset points into the exact returned source substring. */
export function getTextRange(
  document: ReadingDocument,
  index: DocumentIndex,
  startWord: number,
  endWord: number,
): { text: string; wordOffsets: { index: number; start: number; end: number }[] } {
  const start = Math.max(0, Math.min(index.words.length, Math.floor(startWord)));
  const end = Math.max(start, Math.min(index.words.length, Math.floor(endWord)));
  const selected = index.words.slice(start, end);
  let text = '';
  const wordOffsets: { index: number; start: number; end: number }[] = [];
  let cursor = 0;
  while (cursor < selected.length) {
    const first = selected[cursor];
    let lastCursor = cursor;
    while (
      lastCursor + 1 < selected.length &&
      selected[lastCursor + 1].section === first.section &&
      selected[lastCursor + 1].block === first.block
    )
      lastCursor++;
    const last = selected[lastCursor];
    const block = document.sections[first.section].blocks[first.block];
    const allBlockWords = index.blockWords[`${first.section}:${first.block}`];
    const begin = first.index === allBlockWords[0]?.index ? 0 : first.start;
    const nextInBlock = index.words[last.index + 1];
    const stop =
      nextInBlock && nextInBlock.section === first.section && nextInBlock.block === first.block
        ? nextInBlock.start
        : block.text.length;
    if (text) text += '\n\n';
    const targetOffset = text.length;
    text += block.text.slice(begin, stop);
    for (let i = cursor; i <= lastCursor; i++)
      wordOffsets.push({
        index: selected[i].index,
        start: targetOffset + selected[i].start - begin,
        end: targetOffset + selected[i].end - begin,
      });
    cursor = lastCursor + 1;
  }
  return { text, wordOffsets };
}
