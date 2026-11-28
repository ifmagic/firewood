import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EditorView } from '@codemirror/view';
import { EditorSelection } from '@codemirror/state';
import { ensureSyntaxTree, foldCode, foldState, foldable, foldedRanges } from '@codemirror/language';
import { getSearchQuery, openSearchPanel, searchPanelOpen } from '@codemirror/search';
import { clearAllFileSearchSessions } from '../../hooks/cmSearchPanel';
import { isMacPlatform } from '../../utils/platform';
import Notepad from './index';
import '../../i18n';

// React 19 requires this flag for act(); without it act still works but warns on every call.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// antd Tabs (rc-tabs) depends on ResizeObserver, which jsdom does not implement.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver !== 'function') {
  (globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverStub;
}

// jsdom's Range lacks getClientRects/getBoundingClientRect; CodeMirror's vertical cursor
// movement (addCursorAbove/Below behind Mod-Alt+arrows) needs it. Give text ranges a
// plausible 7x14 rect so the command runs instead of throwing.
if (typeof Range.prototype.getClientRects !== 'function') {
  Range.prototype.getClientRects = function () {
    return [new DOMRect(0, 0, 7, 14)] as unknown as DOMRectList;
  };
}

const JSON_COMPACT = '{"a": [1, 2], "b": {"c": 3}}';
const JSON_FORMATTED = '{\n  "a": [1, 2],\n  "b": {"c": 3}\n}';

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<Notepad />);
  });
  // The hook defers EditorView creation to a requestAnimationFrame callback; jsdom's rAF
  // cadence under vitest is unreliable, so poll for the mounted editor with a deadline.
  const deadline = Date.now() + 3000;
  while (!document.querySelector('.fw-cm-host .cm-editor') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function flush(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function getToolView(): EditorView | null {
  const el = document.querySelector('.fw-cm-host .cm-editor');
  if (!el) return null;
  const holder = el as HTMLElement & { cmView?: EditorView };
  return holder.cmView ?? EditorView.findFromDOM(el as HTMLElement) ?? null;
}

function statusLanguageChip(): string | null {
  return document.querySelector('.firewood-notepad-statusLanguage')?.textContent ?? null;
}

async function insertAndSettle(view: EditorView, text: string) {
  act(() => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  });
  // Give the Lezer parse worker time to finish the JSON tree.
  await flush(150);
}

describe('Notepad editor (JSON highlighting / folding regression tests)', () => {
  beforeEach(() => {
    localStorage.clear();
    // The find-panel session store is module-level (it must outlive tool
    // switches), so tests must reset it like localStorage.
    clearAllFileSearchSessions();
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  it('notepad: mounts the CodeMirror view with the default tab', async () => {
    await mount();
    expect(getToolView()).toBeTruthy();
    // Empty tab: no language chip.
    expect(statusLanguageChip()).toBeNull();
  });

  it('notepad: inserting JSON switches the language (status chip shows JSON)', async () => {
    await mount();
    const view = getToolView()!;
    await insertAndSettle(view, JSON_COMPACT);
    expect(statusLanguageChip()).toBe('JSON');
  });

  it('notepad: formatted JSON gains foldable ranges once the language is active', async () => {
    await mount();
    const view = getToolView()!;
    await insertAndSettle(view, JSON_FORMATTED);
    expect(statusLanguageChip()).toBe('JSON');
    expect(ensureSyntaxTree(view.state, view.state.doc.length, 5000)).toBeTruthy();
    // Foldability is queried per line; the outer object folds from the first line.
    const line = view.state.doc.line(1);
    const range = foldable(view.state, line.from, line.to);
    expect(range).not.toBeNull();
    expect(range!.from).toBe(1);
    expect(range!.to).toBe(view.state.doc.length - 1);
  });

  it('notepad: plain text stays plaintext and unfoldable', async () => {
    await mount();
    const view = getToolView()!;
    await insertAndSettle(view, 'first line\nsecond line');
    expect(statusLanguageChip()).toBeNull();
    const line = view.state.doc.line(1);
    expect(foldable(view.state, line.from, line.to)).toBeNull();
  });

  it('notepad: folding machinery is installed and folds the JSON object', async () => {
    await mount();
    const view = getToolView()!;
    await insertAndSettle(view, JSON_FORMATTED);
    // codeFolding/foldState is registered by the code variant (via foldGutter) and the
    // fold gutter element is in the DOM.
    expect(view.state.field(foldState, false)).toBeTruthy();
    expect(view.dom.querySelector('.cm-foldGutter')).toBeTruthy();
    act(() => {
      view.dispatch({ selection: { anchor: 1, head: 1 } });
    });
    // foldCode is what foldKeymap binds (Cmd-Alt-[ on macOS; the Ctrl-Shift-[ variant is
    // unavoidably shadowed by defaultKeymap's Mod-[ indentLess because CM's keymap lookup
    // tries the shift-dropped key name first — same in upstream basicSetup), so invoke it
    // directly instead of synthesizing a keydown.
    let folded = false;
    act(() => {
      folded = foldCode(view);
    });
    expect(folded).toBe(true);
    // jsdom's zero-height viewport never renders the fold placeholder widget, so assert
    // the fold state instead of the DOM.
    expect(foldedRanges(view.state).size).toBeGreaterThan(0);
  });

  // Column (vertical) selection: Alt+drag rectangles plus the stock multi-cursor bindings
  // (Cmd/Ctrl+click, Mod-Alt+arrows). drawSelection() is banned in the code variant
  // (WKWebView), so secondary ranges are rendered by the hook's mark/widget decorations
  // instead of CM's selection layers.
  describe('column selection', () => {
    function pressArrowDown(view: EditorView, modifiers: KeyboardEventInit) {
      const event = new KeyboardEvent('keydown', {
        key: 'ArrowDown',
        bubbles: true,
        cancelable: true,
        ...modifiers,
      });
      act(() => {
        view.contentDOM.dispatchEvent(event);
      });
    }

    // Mod is Cmd on macOS and Ctrl elsewhere; CodeMirror reads it from navigator.platform,
    // which jsdom leaves empty (= not macOS), so Ctrl is the right modifier in tests.
    const MOD_ALT = { ctrlKey: true, altKey: true };

    it('notepad: Mod-Alt+ArrowDown adds a secondary cursor without touching the document', async () => {
      await mount();
      const view = getToolView()!;
      const text = 'line one\nline two\nline three';
      await insertAndSettle(view, text);
      act(() => {
        view.dispatch({ selection: { anchor: 4, head: 4 } });
      });
      pressArrowDown(view, MOD_ALT);
      // jsdom has no layout, so the added cursor lands at a fallback position — only the
      // range count and the no-side-effect assertions matter here.
      expect(view.state.selection.ranges.length).toBe(2);
      expect(view.state.doc.toString()).toBe(text);
    });

    it('notepad: Shift-Alt+ArrowDown keeps the defaultKeymap copy-line binding', async () => {
      await mount();
      const view = getToolView()!;
      const text = 'line one\nline two\nline three';
      await insertAndSettle(view, text);
      act(() => {
        view.dispatch({ selection: { anchor: 4, head: 4 } });
      });
      pressArrowDown(view, { shiftKey: true, altKey: true });
      // Add-cursor-above/below is bound to Mod-Alt only: re-binding Shift-Alt (the standard
      // copyLineUp/copyLineDown shortcut) would silently break line duplication.
      expect(view.state.doc.toString()).toBe('line one\nline one\nline two\nline three');
      expect(view.state.selection.ranges.length).toBe(1);
    });

    it('notepad: secondary cursors of a multi-selection render as widget carets', async () => {
      await mount();
      const view = getToolView()!;
      await insertAndSettle(view, 'line one\nline two');
      act(() => {
        view.dispatch({
          selection: EditorSelection.create([EditorSelection.cursor(2), EditorSelection.cursor(12)]),
        });
      });
      const carets = view.dom.querySelectorAll('.cm-secondaryCursor');
      // Exactly one widget per secondary cursor; the main cursor is the native caret.
      expect(carets.length).toBe(1);
    });

    it('notepad: non-main ranges of a rectangular selection render as marks', async () => {
      await mount();
      const view = getToolView()!;
      await insertAndSettle(view, 'hello world\nsecond line');
      act(() => {
        view.dispatch({
          selection: EditorSelection.create([EditorSelection.range(0, 5), EditorSelection.range(12, 18)]),
        });
      });
      const marks = view.dom.querySelectorAll('.cm-multiselection');
      // The main range is rendered by the native selection; only the secondary range
      // ('second') is drawn as a mark.
      expect(marks.length).toBe(1);
      expect(marks[0].textContent).toBe('second');
    });

    it('notepad: single-range selections render no secondary artifacts', async () => {
      await mount();
      const view = getToolView()!;
      await insertAndSettle(view, 'hello world\nsecond line');
      act(() => {
        view.dispatch({ selection: { anchor: 0, head: 5 } });
      });
      expect(view.dom.querySelectorAll('.cm-multiselection').length).toBe(0);
      expect(view.dom.querySelectorAll('.cm-secondaryCursor').length).toBe(0);
    });

    it('notepad: Cmd/Ctrl+click adds a cursor at the pointer; on a URL it opens instead', async () => {
      await mount();
      const view = getToolView()!;
      // Notepad keeps the stock click-adds-cursor gesture on the URL opener's own
      // platform modifier instead of opting out wholesale: the opener runs first
      // and its preventDefault() stops CM's internal mousedown handler, so clicks
      // on links open them and clicks anywhere else add a cursor (VS Code parity).
      // jsdom has no layout, so the pointer pipeline itself can't run here (same
      // reason the other tests use synthetic keys / direct commands) — the facet
      // predicate is the pin.
      const [addsSelectionRange] = view.state.facet(EditorView.clickAddsSelectionRange);
      expect(addsSelectionRange).toBeTruthy();
      const withPlatformMod = (init: MouseEventInit = {}) =>
        isMacPlatform() ? { ...init, metaKey: true } : { ...init, ctrlKey: true };
      expect(addsSelectionRange(new MouseEvent('mousedown', withPlatformMod()))).toBe(true);
      expect(addsSelectionRange(new MouseEvent('mousedown'))).toBe(false);
    });
  });

  // The find panel is file-scoped, IDEA-style: in IDEA every editor owns its
  // find component, so each file keeps its own panel state (open, query,
  // replace row) and only a manual close really closes it. Notepad's tabs
  // share one EditorView, so the state lives in a module-level session store
  // written through on every change — which is also what makes it survive
  // tool switches (the tool unmounts and remounts its editor).
  describe('file-scoped find panel', () => {
    function seedTabs(first: { name: string; content: string }, second: { name: string; content: string }) {
      localStorage.setItem(
        'tool:notepad:tabs',
        JSON.stringify([
          { id: 'a', name: first.name },
          { id: 'b', name: second.name },
        ]),
      );
      localStorage.setItem('tool:notepad:active', JSON.stringify('a'));
      localStorage.setItem('tool:notepad:content:a', first.content);
      localStorage.setItem('tool:notepad:content:b', second.content);
    }

    function panelInput(): HTMLInputElement | null {
      return document.querySelector<HTMLInputElement>('.cm-panel.cm-search [main-field]');
    }

    async function switchTab(name: string) {
      const tab = Array.from(document.querySelectorAll<HTMLElement>('.ant-tabs-tab')).find((el) =>
        el.textContent?.includes(name),
      )!;
      expect(tab, `tab "${name}"`).toBeTruthy();
      act(() => {
        tab.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      await flush(50);
    }

    async function unmountTool() {
      act(() => root?.unmount());
      container?.remove();
      container = null;
      root = null;
    }

    it('switching away closes the panel; returning restores it as it was left', async () => {
      seedTabs({ name: 'First.txt', content: 'alpha needle here' }, { name: 'Second.txt', content: 'beta other text' });
      await mount();
      const view = getToolView()!;
      expect(view.state.doc.toString()).toBe('alpha needle here');

      // Open the panel in the first file and type a query.
      act(() => {
        openSearchPanel(view);
      });
      const input = panelInput()!;
      expect(input).toBeTruthy();
      act(() => {
        input.value = 'needle';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(getSearchQuery(view.state).search).toBe('needle');
      expect(searchPanelOpen(view.state)).toBe(true);

      // Switch to the second file (first visit): the panel must not cross over.
      await switchTab('Second.txt');
      expect(view.state.doc.toString()).toBe('beta other text');
      expect(panelInput()).toBeNull();
      expect(searchPanelOpen(view.state)).toBe(false);
      expect(getSearchQuery(view.state).search).toBe('');

      // Cmd+F in the fresh file opens a fresh panel — the outgoing file's
      // query must not prefill it. Park the cursor first: the hook preserves
      // the selection across the doc swap, and stock openSearchPanel would
      // seed from whatever text it lands on in the new doc.
      act(() => {
        view.dispatch({ selection: { anchor: 0, head: 0 } });
      });
      act(() => {
        openSearchPanel(view);
      });
      expect(panelInput()!.value).toBe('');

      // Return to the first file: its panel is back, with its query — and the
      // editor (not the find input) holds focus, IDEA-style.
      await switchTab('First.txt');
      expect(view.state.doc.toString()).toBe('alpha needle here');
      expect(searchPanelOpen(view.state)).toBe(true);
      expect(panelInput()!.value).toBe('needle');
      expect(document.activeElement).toBe(view.contentDOM);
    });

    it('a manually closed panel stays closed when switching back', async () => {
      seedTabs({ name: 'First.txt', content: 'alpha' }, { name: 'Second.txt', content: 'beta' });
      await mount();
      const view = getToolView()!;
      act(() => {
        openSearchPanel(view);
      });
      expect(panelInput()).toBeTruthy();

      // Manual close (the × button) is the only real dismissal: it must
      // outlive the round trip.
      act(() => {
        document.querySelector<HTMLElement>('.cm-searchClose')!.click();
      });
      expect(panelInput()).toBeNull();

      await switchTab('Second.txt');
      await switchTab('First.txt');
      expect(searchPanelOpen(view.state)).toBe(false);
      expect(panelInput()).toBeNull();
    });

    it('switching identical-content tabs is identity-keyed: closed away, restored back', async () => {
      seedTabs({ name: 'One.txt', content: 'same text' }, { name: 'Two.txt', content: 'same text' });
      await mount();
      const view = getToolView()!;
      act(() => {
        openSearchPanel(view);
      });
      expect(panelInput()).toBeTruthy();

      // The content-equal switch skips the hook's external-value sync, so only
      // the identity-keyed capture/restore runs — the panel still must not
      // cross into the other file...
      await switchTab('Two.txt');
      expect(view.state.doc.toString()).toBe('same text');
      expect(panelInput()).toBeNull();
      expect(searchPanelOpen(view.state)).toBe(false);
      // ...and the first file's own panel comes back on return.
      await switchTab('One.txt');
      expect(searchPanelOpen(view.state)).toBe(true);
      expect(panelInput()).toBeTruthy();
    });

    it('survives a tool switch (unmount/remount) per tab, IDEA-style', async () => {
      seedTabs({ name: 'First.txt', content: 'alpha needle here' }, { name: 'Second.txt', content: 'beta other text' });
      await mount();
      let view = getToolView()!;
      act(() => {
        openSearchPanel(view);
      });
      const input = panelInput()!;
      act(() => {
        input.value = 'needle';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      panelInput()!.closest('.cm-panel')!.querySelector<HTMLElement>('.cm-searchReplaceToggle')!.click();

      // Leaving the notepad tool unmounts the editor — the write-through
      // session store must hold the tab's panel state across it.
      await unmountTool();
      await mount();
      view = getToolView()!;
      expect(view.state.doc.toString()).toBe('alpha needle here');
      expect(searchPanelOpen(view.state)).toBe(true);
      expect(panelInput()!.value).toBe('needle');
      // The replace row was left expanded — restored expanded.
      expect(
        panelInput()!.closest('.cm-panel')!.querySelector<HTMLElement>('.cm-searchReplaceRow')!.hasAttribute('hidden'),
      ).toBe(false);

      // The OTHER tab still has no session: switching to it closes the panel
      // (no cross-file leak), and switching back returns this tab's panel.
      await switchTab('Second.txt');
      expect(searchPanelOpen(view.state)).toBe(false);
      await switchTab('First.txt');
      expect(searchPanelOpen(view.state)).toBe(true);
      expect(panelInput()!.value).toBe('needle');
    });
  });

  describe('pinned tabs and drag ordering', () => {
    function seed(tabs: Array<{ id: string; name: string; pinned?: boolean }>) {
      localStorage.setItem('tool:notepad:tabs', JSON.stringify(tabs));
      localStorage.setItem('tool:notepad:active', JSON.stringify(tabs[0]?.id ?? ''));
    }

    function tabElement(name: string) {
      return Array.from(document.querySelectorAll<HTMLElement>('.ant-tabs-tab')).find((el) =>
        el.textContent?.includes(name),
      )!;
    }

    function tabLabel(name: string) {
      return Array.from(document.querySelectorAll<HTMLElement>('.firewood-notepad-tabLabel')).find((el) =>
        el.textContent?.includes(name),
      )!;
    }

    function tabNames() {
      return Array.from(document.querySelectorAll<HTMLElement>('.firewood-notepad-tabLabel')).map(
        (el) => el.textContent ?? '',
      );
    }

    function dragEvent(type: string, clientX = 0) {
      const event = new Event(type, { bubbles: true, cancelable: true }) as Event & {
        dataTransfer: { effectAllowed: string; dropEffect: string; setData: () => void };
        clientX: number;
      };
      event.dataTransfer = { effectAllowed: '', dropEffect: '', setData: () => {} };
      event.clientX = clientX;
      return event;
    }

    function placeAt(element: HTMLElement, left: number, width: number) {
      element.getBoundingClientRect = () => new DOMRect(left, 0, width, 20);
    }

    it('renders pinned tabs without a close button', async () => {
      seed([
        { id: 'p', name: 'Pinned.txt', pinned: true },
        { id: 'u', name: 'Normal.txt' },
      ]);
      await mount();
      expect(tabElement('Pinned.txt').querySelector('.ant-tabs-tab-remove')).toBeNull();
      expect(tabElement('Normal.txt').querySelector('.ant-tabs-tab-remove')).toBeTruthy();
    });

    it('drag and drop reorders the tab strip', async () => {
      seed([
        { id: 'a', name: 'Alpha' },
        { id: 'b', name: 'Beta' },
        { id: 'c', name: 'Gamma' },
      ]);
      await mount();
      expect(tabNames()).toEqual(['Alpha', 'Beta', 'Gamma']);

      const source = tabLabel('Alpha');
      const target = tabLabel('Gamma');
      act(() => {
        source.dispatchEvent(dragEvent('dragstart'));
        target.dispatchEvent(dragEvent('dragover'));
        target.dispatchEvent(dragEvent('drop'));
        source.dispatchEvent(dragEvent('dragend'));
      });

      expect(tabNames()).toEqual(['Beta', 'Gamma', 'Alpha']);
    });

    it('drops before the target when released on its left half', async () => {
      seed([
        { id: 'a', name: 'Alpha' },
        { id: 'b', name: 'Beta' },
        { id: 'c', name: 'Gamma' },
      ]);
      await mount();

      const source = tabLabel('Alpha');
      const target = tabLabel('Gamma');
      placeAt(target, 100, 100);
      act(() => {
        source.dispatchEvent(dragEvent('dragstart'));
        target.dispatchEvent(dragEvent('dragover', 110));
        target.dispatchEvent(dragEvent('drop', 110));
        source.dispatchEvent(dragEvent('dragend'));
      });

      expect(tabNames()).toEqual(['Beta', 'Alpha', 'Gamma']);
    });

    it('marks the drop side on the target label', async () => {
      seed([
        { id: 'a', name: 'Alpha' },
        { id: 'b', name: 'Beta' },
        { id: 'c', name: 'Gamma' },
      ]);
      await mount();

      const source = tabLabel('Alpha');
      const target = tabLabel('Gamma');
      placeAt(target, 100, 100);
      act(() => {
        source.dispatchEvent(dragEvent('dragstart'));
        target.dispatchEvent(dragEvent('dragover', 110));
      });
      expect(target.classList.contains('isDropBefore')).toBe(true);
      expect(target.classList.contains('isDropAfter')).toBe(false);

      act(() => {
        target.dispatchEvent(dragEvent('dragover', 190));
      });
      expect(target.classList.contains('isDropAfter')).toBe(true);
      expect(target.classList.contains('isDropBefore')).toBe(false);

      act(() => {
        source.dispatchEvent(dragEvent('dragend'));
      });
    });
  });
});

describe('Notepad per-tab reading state', () => {
  function seedTabs(first: { name: string; content: string }, second: { name: string; content: string }) {
    localStorage.setItem(
      'tool:notepad:tabs',
      JSON.stringify([
        { id: 'a', name: first.name },
        { id: 'b', name: second.name },
      ]),
    );
    localStorage.setItem('tool:notepad:active', JSON.stringify('a'));
    localStorage.setItem('tool:notepad:content:a', first.content);
    localStorage.setItem('tool:notepad:content:b', second.content);
  }

  async function switchTab(name: string) {
    const tab = Array.from(document.querySelectorAll<HTMLElement>('.ant-tabs-tab')).find((el) =>
      el.textContent?.includes(name),
    )!;
    expect(tab, `tab "${name}"`).toBeTruthy();
    act(() => {
      tab.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await flush(50);
  }

  beforeEach(() => {
    localStorage.clear();
    clearAllFileSearchSessions();
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  it('restores the cursor and scroll position after a tab round trip', async () => {
    seedTabs(
      { name: 'First.txt', content: 'line one\nline two\nline three\nline four' },
      { name: 'Second.txt', content: 'other one\nother two' },
    );
    await mount();
    const view = getToolView()!;
    const caret = view.state.doc.line(3).from + 2;

    act(() => {
      view.dispatch({ selection: { anchor: caret, head: caret } });
    });
    act(() => {
      view.scrollDOM.scrollTop = 480;
      view.scrollDOM.dispatchEvent(new Event('scroll'));
    });

    await switchTab('Second.txt');
    // First visit: the incoming file starts at the top, not at the outgoing caret.
    expect(view.state.selection.main.anchor).toBe(0);
    expect(view.scrollDOM.scrollTop).toBe(0);

    await switchTab('First.txt');
    expect(view.state.selection.main.anchor).toBe(caret);
    expect(view.scrollDOM.scrollTop).toBe(480);
  });

  it('restores the reading position after a tool switch (editor remount)', async () => {
    seedTabs({ name: 'Read.txt', content: 'one\ntwo\nthree\nfour\nfive' }, { name: 'Other.txt', content: 'x' });
    await mount();
    const view = getToolView()!;
    const caret = view.state.doc.line(4).from;

    act(() => {
      view.dispatch({ selection: { anchor: caret, head: caret } });
    });
    act(() => {
      view.scrollDOM.scrollTop = 320;
      view.scrollDOM.dispatchEvent(new Event('scroll'));
    });
    await flush(300);

    act(() => root?.unmount());
    container?.remove();
    container = null;
    root = null;

    await mount();
    const remounted = getToolView()!;
    expect(remounted.state.doc.toString()).toBe('one\ntwo\nthree\nfour\nfive');
    expect(remounted.state.selection.main.anchor).toBe(caret);
    expect(remounted.scrollDOM.scrollTop).toBe(320);
  });
});
