import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { defaultKeymap, historyKeymap } from '@codemirror/commands';
import { getSearchQuery, openSearchPanel, searchKeymap, searchPanelOpen, closeSearchPanel } from '@codemirror/search';
import {
  applyFileSearch,
  captureFileSearch,
  clearAllFileSearchSessions,
  clearFileSearchSession,
  firewoodSearchPanel,
  getSavedFileSearch,
  resetFileSearch,
  saveFileSearch,
  searchSessionSync,
} from './cmSearchPanel';

// The VS Code-style find/replace panel, exercised against the real
// @codemirror/search package (not a mock): the panel plugs into the stock
// search state via search({createPanel}), so query state, selection seeding
// and the match commands under test are the library's own.

const hosts: HTMLElement[] = [];
const views: EditorView[] = [];

// Roll a mutable key so tests can simulate a tab switch (key change) or a
// paused sync (null — the "no active file" state).
let currentSessionKey: string | null = null;

function createEditor(doc: string, readOnly = false, withSession = false) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  hosts.push(host);
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        ...(readOnly ? [EditorState.readOnly.of(true)] : []),
        firewoodSearchPanel(withSession ? () => currentSessionKey : undefined),
        ...(withSession ? [searchSessionSync(() => currentSessionKey)] : []),
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
      ],
    }),
    parent: host,
  });
  views.push(view);
  return view;
}

afterEach(() => {
  while (views.length) views.pop()?.destroy();
  while (hosts.length) hosts.pop()?.remove();
  currentSessionKey = null;
  clearAllFileSearchSessions();
});

afterAll(() => {
  localStorage.clear();
});

const panel = (view: EditorView) => {
  const el = view.dom.querySelector<HTMLElement>('.cm-panel.cm-search');
  expect(el, 'search panel').toBeTruthy();
  return el!;
};

const searchInput = (view: EditorView) => panel(view).querySelector<HTMLInputElement>('[main-field]')!;

const countText = (view: EditorView) => panel(view).querySelector<HTMLElement>('.cm-searchCount')!.textContent;

function typeQuery(view: EditorView, text: string, field: 'search' | 'replace' = 'search') {
  const input = panel(view).querySelector<HTMLInputElement>(
    field === 'search' ? '.cm-searchField' : '.cm-searchReplaceField',
  )!;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function keydown(el: Element, key: string, opts: KeyboardEventInit = {}) {
  el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts }));
}

describe('find panel (VS Code parity)', () => {
  it('opens docked at the top, focused, seeded from the selection', () => {
    const view = createEditor('alpha beta\ngamma alpha');
    view.dispatch({ selection: { anchor: 0, head: 5 } });
    openSearchPanel(view);

    // IDEA-style docking: the panel lives in the top strip, in flow ahead of
    // the scroller — the editor content shifts down to make room instead of
    // being overlaid by a floating bottom-right widget.
    const strip = view.dom.querySelector<HTMLElement>('.cm-panels.cm-panels-top');
    expect(strip, 'top panel strip').toBeTruthy();
    expect(view.dom.querySelector('.cm-panels-bottom .cm-panel.cm-search')).toBeNull();
    const scroller = view.dom.querySelector<HTMLElement>('.cm-scroller')!;
    expect(
      strip!.compareDocumentPosition(scroller) & Node.DOCUMENT_POSITION_FOLLOWING,
      'panel strip precedes the editor scroller',
    ).toBeTruthy();
    expect(searchInput(view).value).toBe('alpha');
    expect(document.activeElement).toBe(searchInput(view));
    // The selection is exactly the first match, so the count starts at "1 of 2".
    expect(countText(view)).toBe('1 of 2');
  });

  it('cycles matches with Enter / Shift+Enter and reports the current index', () => {
    const view = createEditor('alpha beta\ngamma alpha');
    // Park the cursor where no match contains it, so the first count reflects
    // the auto-jump rather than an already-selected match.
    view.dispatch({ selection: { anchor: 7, head: 7 } });
    openSearchPanel(view);
    typeQuery(view, 'alpha');

    // VS Code behavior: typing the query immediately selects the nearest
    // match at/after the cursor and reports it as "i of n".
    expect(countText(view)).toBe('2 of 2');
    expect(view.state.selection.main.from).toBe(17);

    const input = searchInput(view);
    keydown(input, 'Enter');
    expect(countText(view)).toBe('1 of 2');
    keydown(input, 'Enter');
    expect(countText(view)).toBe('2 of 2');
    keydown(input, 'Enter', { shiftKey: true });
    expect(countText(view)).toBe('1 of 2');
  });

  it('flags the no-match state on the input (VS Code red-border state)', () => {
    const view = createEditor('alpha beta');
    openSearchPanel(view);
    typeQuery(view, 'zzz');

    expect(countText(view)).toBe('No results');
    expect(searchInput(view).classList.contains('cm-searchField-noMatch')).toBe(true);
  });

  it('narrows and widens results with the option toggles', () => {
    const view = createEditor('Foo foo FOO');
    // Cursor inside the third match: the count tracks the current match.
    view.dispatch({ selection: { anchor: 9, head: 9 } });
    openSearchPanel(view);
    typeQuery(view, 'foo');
    expect(countText(view)).toBe('3 of 3');

    const caseToggle = panel(view).querySelector<HTMLElement>('.cm-searchCaseToggle')!;
    caseToggle.click();
    expect(caseToggle.getAttribute('aria-pressed')).toBe('true');
    expect(countText(view)).toBe('1 of 1');
    caseToggle.click();
    expect(countText(view)).toBe('2 of 3');
  });

  it('switches to regex matching and reports invalid patterns', () => {
    const view = createEditor('foo fao fuo');
    view.dispatch({ selection: { anchor: 5, head: 5 } });
    openSearchPanel(view);
    typeQuery(view, 'f.o');
    expect(countText(view)).toBe('No results');

    panel(view).querySelector<HTMLElement>('.cm-searchRegexToggle')!.click();
    expect(countText(view)).toBe('2 of 3');

    typeQuery(view, 'f[+');
    expect(countText(view)).toBe('Invalid regex');
    expect(searchInput(view).classList.contains('cm-searchField-invalid')).toBe(true);
  });

  it('keeps the replace row collapsed until toggled, then replace-all edits the doc', () => {
    const view = createEditor('foo bar\nfoo');
    openSearchPanel(view);

    const replaceRow = panel(view).querySelector<HTMLElement>('.cm-searchReplaceRow')!;
    expect(replaceRow.hasAttribute('hidden')).toBe(true);

    panel(view).querySelector<HTMLElement>('.cm-searchReplaceToggle')!.click();
    expect(replaceRow.hasAttribute('hidden')).toBe(false);

    typeQuery(view, 'foo');
    typeQuery(view, 'qux', 'replace');
    panel(view).querySelector<HTMLElement>('.cm-searchReplaceAll')!.click();

    expect(view.state.doc.toString()).toBe('qux bar\nqux');
    expect(countText(view)).toBe('No results');
  });

  it('closes on Escape', () => {
    const view = createEditor('alpha beta');
    openSearchPanel(view);
    expect(searchPanelOpen(view.state)).toBe(true);

    keydown(searchInput(view), 'Escape');
    expect(searchPanelOpen(view.state)).toBe(false);
  });

  it('resetFileSearch closes the panel and clears the query (file-scoped panel)', () => {
    const view = createEditor('alpha beta\ngamma alpha');
    view.dispatch({ selection: { anchor: 0, head: 5 } });
    openSearchPanel(view);
    typeQuery(view, 'alpha');
    panel(view).querySelector<HTMLElement>('.cm-searchCaseToggle')!.click();
    expect(searchPanelOpen(view.state)).toBe(true);
    expect(getSearchQuery(view.state).caseSensitive).toBe(true);

    // Null view is a no-op (useCodemirror defers view creation to a rAF, so a
    // tab-switch effect's mount run races the view).
    resetFileSearch(null);

    resetFileSearch(view);
    expect(searchPanelOpen(view.state)).toBe(false);
    expect(getSearchQuery(view.state).search).toBe('');
    expect(getSearchQuery(view.state).replace).toBe('');
    expect(getSearchQuery(view.state).caseSensitive).toBe(false);

    // Reopening after a file switch starts fresh. Park the cursor so the stock
    // seeding has no selection to draw from — a stale query from the previous
    // file would prefill the input here (defaultQuery falls back to the stored
    // query when the selection is empty).
    view.dispatch({ selection: { anchor: 3, head: 3 } });
    openSearchPanel(view);
    expect(searchInput(view).value).toBe('');

    // Stock per-file seeding still works: a selection in the incoming file
    // seeds the query from that file's own text.
    keydown(searchInput(view), 'Escape');
    view.dispatch({ selection: { anchor: 11, head: 16 } });
    openSearchPanel(view);
    expect(searchInput(view).value).toBe('gamma');
  });

  it('resetFileSearch is a no-op dispatch-wise when there is nothing to reset', () => {
    const view = createEditor('alpha');
    closeSearchPanel(view); // no panel yet — nothing to close
    resetFileSearch(view); // default query — no state churn
    expect(searchPanelOpen(view.state)).toBe(false);
    expect(getSearchQuery(view.state).search).toBe('');
  });

  it('keeps the find and replace inputs on one shared column skeleton', () => {
    const view = createEditor('foo bar\nfoo');
    openSearchPanel(view);

    const rows = Array.from(panel(view).querySelectorAll<HTMLElement>('.cm-searchRow'));
    expect(rows).toHaveLength(2);
    const [findRow, replaceRow] = rows;

    // Each row is exactly three cells — [gutter][input][trailing cluster] —
    // and the rows are display:contents, so the panel's single grid lays
    // both rows' inputs into the same track: identical left edge and width
    // once the replace row expands.
    for (const row of rows) {
      expect(row.children).toHaveLength(3);
      expect(row.children[1].tagName).toBe('INPUT');
    }

    expect(findRow.children[0].classList.contains('cm-searchReplaceToggle')).toBe(true);
    // The replace row reserves the same chevron gutter with a spacer
    // instead of starting its input at the panel edge.
    expect(replaceRow.children[0].classList.contains('cm-searchGutter')).toBe(true);

    const findControls = findRow.children[2];
    expect(findControls.classList.contains('cm-searchControls')).toBe(true);
    expect(findControls.querySelector('.cm-searchCount')).toBeTruthy();
    expect(findControls.querySelector('.cm-searchClose')).toBeTruthy();

    const replaceActions = replaceRow.children[2];
    expect(replaceActions.classList.contains('cm-searchReplaceActions')).toBe(true);
    expect(replaceActions.querySelector('.cm-searchReplaceAll')).toBeTruthy();
  });

  it('reserves the gutter column in read-only editors too', () => {
    const view = createEditor('foo', true);
    openSearchPanel(view);

    const row = panel(view).querySelector<HTMLElement>('.cm-searchRow')!;
    expect(row.children[0].classList.contains('cm-searchGutter')).toBe(true);
    expect(panel(view).querySelector('.cm-searchReplaceRow')).toBeNull();
    expect(panel(view).querySelector('.cm-searchReplaceToggle')).toBeNull();
  });

  it('caps the count display for very large match sets', () => {
    const view = createEditor(Array(1001).fill('a').join(' '));
    openSearchPanel(view);
    typeQuery(view, 'a');

    expect(countText(view)).toBe('1000+');
  });
});

// Per-file capture/restore: notepad's tabs share one EditorView, so each
// file's panel state is captured on switch-away and restored on return.
describe('per-file capture/restore', () => {
  it('round-trips an open panel with its query; focus returns to the editor', () => {
    const view = createEditor('alpha needle\ngamma needle');
    view.dispatch({ selection: { anchor: 6, head: 12 } });
    openSearchPanel(view); // seeded "needle" from the selection
    expect(searchInput(view).value).toBe('needle');

    const captured = captureFileSearch(view);
    expect(captured.open).toBe(true);
    expect(captured.replaceOpen).toBe(false);
    expect(captured.query.search).toBe('needle');

    // Simulate the switch away and back.
    resetFileSearch(view);
    expect(searchPanelOpen(view.state)).toBe(false);

    applyFileSearch(view, captured);
    expect(searchPanelOpen(view.state)).toBe(true);
    expect(searchInput(view).value).toBe('needle');
    expect(countText(view)).toBe('1 of 2');
    // IDEA/VS Code: switching files keeps focus in the editor, not the panel
    // (the panel's mount() focuses the find input; applyFileSearch hands
    // focus back).
    expect(document.activeElement).toBe(view.contentDOM);
  });

  it('restores the replace row expanded state and the replacement text', () => {
    const view = createEditor('foo bar');
    openSearchPanel(view);
    panel(view).querySelector<HTMLElement>('.cm-searchReplaceToggle')!.click();
    typeQuery(view, 'foo');
    typeQuery(view, 'qux', 'replace');

    const captured = captureFileSearch(view);
    expect(captured.replaceOpen).toBe(true);

    resetFileSearch(view);
    applyFileSearch(view, captured);
    expect(panel(view).querySelector<HTMLElement>('.cm-searchReplaceRow')!.hasAttribute('hidden')).toBe(false);
    expect(panel(view).querySelector<HTMLInputElement>('.cm-searchReplaceField')!.value).toBe('qux');
  });

  it('keeps a manually closed panel closed, but restores its query for the next Cmd+F', () => {
    const view = createEditor('alpha beta');
    view.dispatch({ selection: { anchor: 0, head: 5 } });
    openSearchPanel(view); // seeded "alpha"
    keydown(searchInput(view), 'Escape'); // manual close — the only real dismissal
    const captured = captureFileSearch(view);
    expect(captured.open).toBe(false);
    expect(captured.query.search).toBe('alpha');

    applyFileSearch(view, captured);
    expect(searchPanelOpen(view.state)).toBe(false);

    // Park the cursor so stock seeding has no selection to draw from — the
    // restored query must be this file's own last query, via defaultQuery's
    // stored-query fallback.
    view.dispatch({ selection: { anchor: 3, head: 3 } });
    openSearchPanel(view);
    expect(searchInput(view).value).toBe('alpha');
  });

  it('applyFileSearch with no saved state closes the panel and clears the query', () => {
    const view = createEditor('alpha beta');
    openSearchPanel(view);
    typeQuery(view, 'alpha');

    applyFileSearch(view, undefined);
    expect(searchPanelOpen(view.state)).toBe(false);
    expect(getSearchQuery(view.state).search).toBe('');
  });

  it('both helpers tolerate a null view (view creation is deferred to a rAF)', () => {
    expect(captureFileSearch(null).open).toBe(false);
    expect(() => applyFileSearch(null, undefined)).not.toThrow();
  });
});

// The IDEA model: every editor owns its find panel, and the state is written
// through to a module-level session store under the current file identity —
// so it survives tool switches (the editor unmounts) and tab switches (the
// view is shared). This exercises the write-through sync + panel persist.
describe('session store (write-through, per-file keys)', () => {
  it('writes every panel change through under the current key', () => {
    currentSessionKey = 'k1';
    const view = createEditor('alpha needle', false, true);

    // Opening the panel (a dispatch) lands in the store.
    openSearchPanel(view);
    expect(getSavedFileSearch('k1')?.open).toBe(true);

    // Typing a query (a dispatch) is written through.
    typeQuery(view, 'needle');
    expect(getSavedFileSearch('k1')?.query.search).toBe('needle');

    // Option toggles are written through.
    panel(view).querySelector<HTMLElement>('.cm-searchCaseToggle')!.click();
    expect(getSavedFileSearch('k1')?.query.caseSensitive).toBe(true);

    // Closing (a dispatch) is written through — with the query retained.
    closeSearchPanel(view);
    expect(getSavedFileSearch('k1')?.open).toBe(false);
    expect(getSavedFileSearch('k1')?.query.search).toBe('needle');

    // Restoring that session keeps it closed (manual close outlives the
    // round trip, IDEA-style) — with the query retained for the next Cmd+F.
    applyFileSearch(view, getSavedFileSearch('k1'));
    expect(searchPanelOpen(view.state)).toBe(false);
    expect(getSearchQuery(view.state).search).toBe('needle');
    expect(getSearchQuery(view.state).caseSensitive).toBe(true);
  });

  it('persists the replace-row toggle at click time (it dispatches nothing)', () => {
    currentSessionKey = 'k1';
    const view = createEditor('foo bar', false, true);
    openSearchPanel(view);
    panel(view).querySelector<HTMLElement>('.cm-searchReplaceToggle')!.click();

    // The toggle produces no view transaction, so the panel itself must
    // write it through — otherwise unmounting right after the toggle would
    // lose the expansion.
    expect(getSavedFileSearch('k1')?.replaceOpen).toBe(true);
  });

  it('attributes state to the key that is current when it changes', () => {
    currentSessionKey = 'tab:a';
    const view = createEditor('alpha', false, true);
    openSearchPanel(view);
    typeQuery(view, 'a-query');

    // Switch files: no dispatch happens before the key rolls, so the new
    // key must not inherit anything...
    currentSessionKey = 'tab:b';
    expect(getSavedFileSearch('tab:b')).toBeUndefined();

    // ...and the old file's own state is exactly what it was left with.
    expect(getSavedFileSearch('tab:a')?.query.search).toBe('a-query');
    expect(getSavedFileSearch('tab:a')?.open).toBe(true);
  });

  it('pauses while the key is null (no active file)', () => {
    currentSessionKey = null;
    const view = createEditor('alpha', false, true);
    openSearchPanel(view);
    typeQuery(view, 'alpha');

    // Nothing was attributed while paused; rolling the key afterwards must
    // not retroactively save the paused-over changes.
    currentSessionKey = 'k1';
    expect(getSavedFileSearch('k1')).toBeUndefined();

    // The next change (a dispatch) writes the full current state.
    typeQuery(view, 'alphal');
    expect(getSavedFileSearch('k1')?.query.search).toBe('alphal');
    expect(getSavedFileSearch('k1')?.open).toBe(true);
  });

  it('clearFileSearchSession drops one key; saveFileSearch is the raw store API', () => {
    currentSessionKey = 'k1';
    const view = createEditor('alpha', false, true);
    openSearchPanel(view);
    expect(getSavedFileSearch('k1')).toBeTruthy();
    clearFileSearchSession('k1');
    expect(getSavedFileSearch('k1')).toBeUndefined();
    // saveFileSearch is the raw store write used by the panel's replace-row
    // persist path.
    saveFileSearch('k2', captureFileSearch(view));
    expect(getSavedFileSearch('k2')?.open).toBe(true);
  });
});
