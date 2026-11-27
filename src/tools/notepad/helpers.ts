export function getUrlAtColumn(line: string, column: number) {
  const urlRegex = /(https?:\/\/[^\s<>"'`]+|www\.[^\s<>"'`]+)/g;
  let match = urlRegex.exec(line);
  while (match) {
    const start = match.index + 1;
    const end = start + match[0].length - 1;
    if (column >= start && column <= end) {
      return match[0];
    }
    match = urlRegex.exec(line);
  }
  return null;
}

export function normalizeUrl(raw: string) {
  const trimmed = raw.trim().replace(/[),.;:!?\]}]+$/g, '');
  return trimmed.startsWith('www.') ? `https://${trimmed}` : trimmed;
}

export interface TabLike {
  id: string;
  pinned?: boolean;
}

export interface FileTabLike extends TabLike {
  name: string;
  sourcePath?: string;
  sourceName?: string;
}

function splitPathSegments(filePath: string) {
  return filePath.split(/[\\/]/).filter(Boolean);
}

/**
 * Tab label for a file-backed tab. Tabs always show the parent directory and
 * file name (`…/src/file.md`) — enough path to tell files apart without every
 * tab carrying its full path. When another open tab still collides, the suffix
 * grows until it is unique. A renamed tab keeps its custom name; the full path
 * stays in its tooltip.
 */
export function getTabPathLabel(tab: FileTabLike, tabs: FileTabLike[]): string {
  if (!tab.sourcePath) {
    return tab.name;
  }

  // The user renamed this tab: the custom name is the label, not the file path.
  if (tab.name !== tab.sourceName) {
    return tab.name;
  }

  const segments = splitPathSegments(tab.sourcePath);
  if (segments.length === 0) {
    return tab.name;
  }

  const peers = tabs
    .filter((item) => item.id !== tab.id && item.sourcePath && item.name === item.sourceName)
    .map((item) => splitPathSegments(item.sourcePath as string));

  const suffixAt = (parts: string[], depth: number) => parts.slice(-depth).join('/');

  // Start at `parent/file` (or the whole path when there is no parent segment),
  // then keep growing only while duplicate names still collide.
  let depth = Math.min(2, segments.length);
  while (depth < segments.length && peers.some((parts) => suffixAt(parts, depth) === suffixAt(segments, depth))) {
    depth += 1;
  }

  const label = suffixAt(segments, depth);
  return depth > 1 ? `…/${label}` : label;
}

function isPinned(tab: TabLike) {
  return tab.pinned === true;
}

// Pinned tabs always occupy the front of the strip, in the order they were pinned.
export function pinTab<T extends TabLike>(tabs: T[], id: string): T[] {
  const source = tabs.find((tab) => tab.id === id);
  if (!source || isPinned(source)) {
    return tabs;
  }

  const next = tabs.filter((tab) => tab.id !== id);
  const pinnedCount = next.filter(isPinned).length;
  next.splice(pinnedCount, 0, { ...source, pinned: true } as T);
  return next;
}

// Unpinning releases the tab into the first unpinned slot, Chrome-style: it lands
// immediately after the remaining pinned group.
export function unpinTab<T extends TabLike>(tabs: T[], id: string): T[] {
  const source = tabs.find((tab) => tab.id === id);
  if (!source || !isPinned(source)) {
    return tabs;
  }

  const next = tabs.filter((tab) => tab.id !== id);
  const pinnedCount = next.filter(isPinned).length;
  next.splice(pinnedCount, 0, { ...source, pinned: false } as T);
  return next;
}

export function moveTab<T extends TabLike>(
  tabs: T[],
  sourceId: string,
  targetId: string,
  placement: 'before' | 'after',
): T[] {
  if (sourceId === targetId) {
    return tabs;
  }

  const source = tabs.find((tab) => tab.id === sourceId);
  const target = tabs.find((tab) => tab.id === targetId);
  // Dragging is scoped to the tab's own group: a pinned tab can be reordered among
  // pinned tabs and an unpinned tab among unpinned ones, but the two never mix.
  if (!source || !target || isPinned(source) !== isPinned(target)) {
    return tabs;
  }

  const next = tabs.filter((tab) => tab.id !== sourceId);
  const targetIndex = next.findIndex((tab) => tab.id === targetId);
  if (targetIndex < 0) {
    return tabs;
  }

  let insertIndex = targetIndex + (placement === 'after' ? 1 : 0);
  const pinnedCount = next.filter(isPinned).length;
  if (isPinned(source)) {
    insertIndex = Math.max(0, Math.min(insertIndex, pinnedCount));
  } else {
    insertIndex = Math.max(pinnedCount, Math.min(insertIndex, next.length));
  }

  next.splice(insertIndex, 0, source);

  if (next.every((tab, index) => tab.id === tabs[index].id)) {
    return tabs;
  }

  return next;
}

export type PreviewKind = 'markdown' | 'json' | 'html';

const HTML_EXTENSIONS = new Set(['html', 'htm', 'xhtml']);
const JSON_EXTENSIONS = new Set(['json', 'jsonc']);
const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown', 'mdown', 'mkd']);

function extensionOf(fileName: string) {
  const dot = fileName.lastIndexOf('.');
  return dot < 0 ? '' : fileName.slice(dot + 1).toLowerCase();
}

// Documents that open with one of these tags are HTML even when the tab has no
// file extension — an untitled snippet pasted from a browser still previews as a page.
const HTML_SNIFF =
  /^<(!doctype\s+html|html[\s>]|head[\s>]|body[\s>]|div[\s>]|section[\s>]|article[\s>]|main[\s>]|header[\s>]|footer[\s>]|nav[\s>]|aside[\s>]|p[\s>]|h[1-6][\s>]|ul[\s>]|ol[\s>]|li[\s>]|table[\s>]|form[\s>]|img[\s>]|picture[\s>]|svg[\s>]|style[\s>])/i;

/**
 * Which rendered view the preview toggle should show for a tab. The file
 * extension is authoritative (a `.md` README full of raw HTML still previews as
 * Markdown); extensionless tabs fall back to sniffing the content. Anything that
 * is not confidently HTML/JSON previews as Markdown, matching the toggle's
 * original behavior for plain notes.
 */
export function detectPreviewKind(fileName: string, text: string): PreviewKind {
  const extension = extensionOf(fileName);
  if (HTML_EXTENSIONS.has(extension)) return 'html';
  if (JSON_EXTENSIONS.has(extension)) return 'json';
  if (MARKDOWN_EXTENSIONS.has(extension)) return 'markdown';

  const trimmed = text.trimStart();
  if (HTML_SNIFF.test(trimmed)) return 'html';

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(text);
      return 'json';
    } catch {
      // Not valid JSON (a Markdown link reference/task list, JSONC, ...): keep it Markdown.
    }
  }

  return 'markdown';
}

export function countCodePoints(text: string) {
  let count = 0;
  for (let i = 0; i < text.length;) {
    const code = text.charCodeAt(i);
    i += code >= 0xd800 && code <= 0xdbff ? 2 : 1;
    count++;
  }
  return count;
}

// localStorage has no garbage collection of its own. A crash between writing a
// tab's content and persisting the tab list (or a legacy build) leaves the
// content key behind with nothing referencing it. Remove every key under
// `prefix` whose id suffix is not in `keepIds` and return the removed keys.
export function pruneOrphanedKeys(
  storage: Pick<Storage, 'length' | 'key' | 'removeItem'>,
  prefix: string,
  keepIds: Iterable<string>,
): string[] {
  const keep = new Set(keepIds);
  const orphaned: string[] = [];

  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key || !key.startsWith(prefix)) {
      continue;
    }
    if (!keep.has(key.slice(prefix.length))) {
      orphaned.push(key);
    }
  }

  for (const key of orphaned) {
    storage.removeItem(key);
  }

  return orphaned;
}
