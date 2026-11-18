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

export function countCodePoints(text: string) {
  let count = 0;
  for (let i = 0; i < text.length;) {
    const code = text.charCodeAt(i);
    i += code >= 0xd800 && code <= 0xdbff ? 2 : 1;
    count++;
  }
  return count;
}
