import { describe, expect, it } from 'vitest';
import {
  countCodePoints,
  detectPreviewKind,
  getUrlAtColumn,
  moveTab,
  normalizeUrl,
  pinTab,
  pruneOrphanedKeys,
  unpinTab,
} from './helpers';

describe('countCodePoints', () => {
  it('counts BMP chars as 1', () => {
    expect(countCodePoints('abc')).toBe(3);
  });

  it('counts surrogate pairs as 1', () => {
    expect(countCodePoints('a😀b')).toBe(3);
  });

  it('counts CJK chars as 1 each', () => {
    expect(countCodePoints('中文测试')).toBe(4);
  });
});

describe('getUrlAtColumn', () => {
  it('matches a url at a 1-based column inside it', () => {
    const line = 'see https://example.com/x for details';
    expect(getUrlAtColumn(line, 5)).toBe('https://example.com/x');
    expect(getUrlAtColumn(line, 25)).toBe('https://example.com/x');
  });

  it('returns null outside a url', () => {
    const line = 'see https://example.com for details';
    expect(getUrlAtColumn(line, 2)).toBeNull();
    expect(getUrlAtColumn(line, line.length)).toBeNull();
  });

  it('matches www. prefixed urls', () => {
    const line = 'go www.example.com now';
    expect(getUrlAtColumn(line, 5)).toBe('www.example.com');
  });
});

describe('pinTab', () => {
  const tabs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  it('moves the tab to the front and marks it pinned', () => {
    expect(pinTab(tabs, 'c')).toEqual([{ id: 'c', pinned: true }, { id: 'a' }, { id: 'b' }]);
  });

  it('appends after the existing pinned group', () => {
    const partiallyPinned = [{ id: 'a', pinned: true }, { id: 'b' }, { id: 'c' }];
    expect(pinTab(partiallyPinned, 'c')).toEqual([{ id: 'a', pinned: true }, { id: 'c', pinned: true }, { id: 'b' }]);
  });

  it('is a no-op for an already pinned or unknown tab', () => {
    const pinned = [{ id: 'a', pinned: true }, { id: 'b' }];
    expect(pinTab(pinned, 'a')).toBe(pinned);
    expect(pinTab(pinned, 'missing')).toBe(pinned);
  });
});

describe('unpinTab', () => {
  it('releases the tab into the first unpinned slot', () => {
    const tabs = [{ id: 'a', pinned: true }, { id: 'b', pinned: true }, { id: 'c' }, { id: 'd' }];
    expect(unpinTab(tabs, 'a')).toEqual([
      { id: 'b', pinned: true },
      { id: 'a', pinned: false },
      { id: 'c' },
      { id: 'd' },
    ]);
  });

  it('is a no-op for an unpinned or unknown tab', () => {
    const tabs = [{ id: 'a' }, { id: 'b' }];
    expect(unpinTab(tabs, 'a')).toBe(tabs);
    expect(unpinTab(tabs, 'missing')).toBe(tabs);
  });
});

describe('moveTab', () => {
  it('reorders unpinned tabs before/after the drop target', () => {
    const tabs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect(moveTab(tabs, 'c', 'a', 'before')).toEqual([{ id: 'c' }, { id: 'a' }, { id: 'b' }]);
    expect(moveTab(tabs, 'a', 'c', 'after')).toEqual([{ id: 'b' }, { id: 'c' }, { id: 'a' }]);
  });

  it('reorders inside the pinned group without escaping it', () => {
    const tabs = [{ id: 'a', pinned: true }, { id: 'b', pinned: true }, { id: 'c' }, { id: 'd' }];
    expect(moveTab(tabs, 'b', 'a', 'before')).toEqual([
      { id: 'b', pinned: true },
      { id: 'a', pinned: true },
      { id: 'c' },
      { id: 'd' },
    ]);
    expect(moveTab(tabs, 'b', 'c', 'before')).toBe(tabs);
    expect(moveTab(tabs, 'c', 'a', 'before')).toBe(tabs);
  });

  it('clamps a pinned drop to the pinned prefix', () => {
    const tabs = [{ id: 'a', pinned: true }, { id: 'b', pinned: true }, { id: 'c' }, { id: 'd' }];
    expect(moveTab(tabs, 'a', 'b', 'after')).toEqual([
      { id: 'b', pinned: true },
      { id: 'a', pinned: true },
      { id: 'c' },
      { id: 'd' },
    ]);
  });

  it('is a no-op for the same tab or an unknown id', () => {
    const tabs = [{ id: 'a' }, { id: 'b' }];
    expect(moveTab(tabs, 'a', 'a', 'before')).toBe(tabs);
    expect(moveTab(tabs, 'a', 'missing', 'before')).toBe(tabs);
  });
});

describe('normalizeUrl', () => {
  it('prefixes https to www urls', () => {
    expect(normalizeUrl('www.example.com')).toBe('https://www.example.com');
  });

  it('keeps http urls and strips trailing punctuation', () => {
    expect(normalizeUrl('https://example.com/a).,;')).toBe('https://example.com/a');
  });
});

describe('pruneOrphanedKeys', () => {
  const PREFIX = 'tool:notepad:content:';

  it('removes only prefixed keys whose id is not referenced', () => {
    localStorage.clear();
    localStorage.setItem(`${PREFIX}a`, 'a');
    localStorage.setItem(`${PREFIX}b`, 'b');
    localStorage.setItem(`${PREFIX}orphan`, 'orphan draft');
    localStorage.setItem('tool:notepad:tabs', 'keep');

    expect(pruneOrphanedKeys(localStorage, PREFIX, ['a', 'b'])).toEqual([`${PREFIX}orphan`]);
    expect(localStorage.getItem(`${PREFIX}a`)).toBe('a');
    expect(localStorage.getItem(`${PREFIX}b`)).toBe('b');
    expect(localStorage.getItem(`${PREFIX}orphan`)).toBeNull();
    expect(localStorage.getItem('tool:notepad:tabs')).toBe('keep');
  });

  it('keeps every referenced key and ignores other prefixes', () => {
    localStorage.clear();
    localStorage.setItem(`${PREFIX}a`, 'a');
    localStorage.setItem('tool:notepad:search:a', 'not content');

    expect(pruneOrphanedKeys(localStorage, PREFIX, ['a'])).toEqual([]);
    expect(localStorage.getItem(`${PREFIX}a`)).toBe('a');
    expect(localStorage.getItem('tool:notepad:search:a')).toBe('not content');
  });

  it('removes every prefixed key when no tab is left', () => {
    localStorage.clear();
    localStorage.setItem(`${PREFIX}a`, 'a');
    localStorage.setItem(`${PREFIX}b`, 'b');

    expect(pruneOrphanedKeys(localStorage, PREFIX, [])).toEqual([`${PREFIX}a`, `${PREFIX}b`]);
    expect(localStorage.length).toBe(0);
  });
});

describe('detectPreviewKind', () => {
  it('lets the file extension win', () => {
    expect(detectPreviewKind('README.md', '<h1>raw html in a readme</h1>')).toBe('markdown');
    expect(detectPreviewKind('page.html', '# not markdown')).toBe('html');
    expect(detectPreviewKind('data.json', '{"a":1}')).toBe('json');
    expect(detectPreviewKind('C:\\work\\PAGE.HTML', '')).toBe('html');
  });

  it('sniffs extensionless content', () => {
    expect(detectPreviewKind('Note', '<!doctype html><html></html>')).toBe('html');
    expect(detectPreviewKind('Note', '<div class="x">hi</div>')).toBe('html');
    expect(detectPreviewKind('Note', '{\n  "a": 1\n}')).toBe('json');
    expect(detectPreviewKind('Note', '[1, 2, 3]')).toBe('json');
    expect(detectPreviewKind('Note', '# Heading\n\ntext')).toBe('markdown');
  });

  it('does not mistake Markdown for JSON', () => {
    expect(detectPreviewKind('Note', '[docs]: https://example.com')).toBe('markdown');
    expect(detectPreviewKind('Note', '[ ] todo item')).toBe('markdown');
  });

  it('previews everything unknown as Markdown', () => {
    expect(detectPreviewKind('', '')).toBe('markdown');
    expect(detectPreviewKind('notes.txt', 'plain text')).toBe('markdown');
  });
});
