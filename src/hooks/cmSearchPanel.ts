import type { Extension, Text } from '@codemirror/state';
import { EditorSelection } from '@codemirror/state';
import {
  SearchQuery,
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  openSearchPanel,
  replaceAll,
  replaceNext,
  search,
  searchPanelOpen,
  setSearchQuery,
} from '@codemirror/search';
import { EditorView, runScopeHandlers, type Panel, type ViewUpdate } from '@codemirror/view';
import i18n from '../i18n';

/**
 * VS Code-style find/replace panel for CodeMirror 6, replacing the stock
 * SearchPanel via search({createPanel}). The stock panel's gaps vs VS Code:
 * no match count ("1 of 5"), no no-match feedback (VS Code reddens the input
 * and says "No results"), a permanently expanded replace row, and text-label
 * option checkboxes. This panel mirrors the VS Code widget — [▸ disclosure]
 * [find input][count] [Aa][ab|][.*] [↑][↓] [×], collapsed replace row with
 * Replace / Replace All, Enter=next / Shift+Enter=previous / Escape=close —
 * docked IDEA-style at the top of the editor: a full-width strip above the
 * viewport, with the editor content shifting down to make room (never an
 * overlay; see the panel theme note). Find and replace rows share one grid
 * skeleton ([chevron gutter][input][trailing cluster]) so the two inputs
 * stay exactly aligned once the replace row expands. All match
 * navigation/replacement still goes through the stock @codemirror/search
 * commands, so query state, seeding the query from the selection, and the
 * in-editor match highlighting stay stock.
 */

const MATCH_LIMIT = 1000;

interface MatchRange {
  from: number;
  to: number;
}

function elt<Tag extends keyof HTMLElementTagNameMap>(
  tag: Tag,
  props: Record<string, unknown> = {},
  ...children: Array<Node | string | undefined>
): HTMLElementTagNameMap[Tag] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (name.startsWith('on') && typeof value === 'function') {
      el.addEventListener(name.slice(2).toLowerCase(), value as EventListener);
    } else if (name === 'class') {
      el.className = value as string;
    } else {
      el.setAttribute(name, value === true ? '' : String(value));
    }
  }
  for (const child of children) {
    if (child != null) el.append(child);
  }
  return el;
}

function icon(path: string) {
  const wrap = document.createElement('span');
  wrap.className = 'cm-searchIcon';
  wrap.setAttribute('aria-hidden', 'true');
  wrap.innerHTML = `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
  return wrap;
}

const CHEVRON = 'M4 10l4-4.5L12 10';
const CLOSE_PATH = 'M4.5 4.5l7 7M11.5 4.5l-7 7';

// Nested under '& .cm-panel.cm-search' so every rule out-specifies the stock
// base theme (`.cm-panel.cm-search input` etc. in @codemirror/search).
const searchPanelTheme = EditorView.theme({
  // IDEA-style find bar: a full-width strip docked above the editor. The
  // stock base theme keeps .cm-panels in flow (position: sticky — and no
  // scrollport exists above .cm-editor, so the sticky offset never engages),
  // and .cm-editor is a column flex, so the scroller yields the strip's
  // height: the editor content shifts down and the bar never overlays it.
  // Do not switch this container to absolute positioning — it would cover
  // the first lines instead of pushing them down.
  '& .cm-panels.cm-panels-top': {
    background: 'var(--fw-panel-raised)',
    borderBottom: '1px solid var(--fw-divider)',
    padding: '4px 10px',
    color: 'var(--fw-text-strong)',
  },
  '& .cm-panel.cm-search': {
    // One grid for BOTH rows: [28px chevron gutter][input, capped 640px]
    // [trailing cluster]. The rows themselves are display:contents, so their
    // cells join this single grid and the two inputs share the exact same
    // track — same left edge, same width — no matter how wide the strip is
    // or how long the count text gets. The trailing track is sized by the
    // wider (find) cluster; the replace actions left-align inside it,
    // trailing the input IDEA-style.
    display: 'grid',
    gridTemplateColumns: '28px minmax(0, 640px) auto',
    gap: '3px',
    alignItems: 'center',
    width: '100%',
    padding: 0,
    background: 'transparent',
    fontSize: '12px',
    '& input, & button': { margin: 0 },
    '& .cm-searchRow': { display: 'contents' },
    // display:contents on the row would defeat the HTML hidden attribute
    // (author styles outrank the UA [hidden] rule), so the collapsed state
    // must re-state display:none explicitly.
    '& .cm-searchReplaceRow[hidden]': { display: 'none' },
    '& .cm-searchControls, & .cm-searchReplaceActions': {
      display: 'flex',
      alignItems: 'center',
      gap: '3px',
    },
    '& .cm-searchField': {
      // width:100% fills the shared middle track (capped at 640px by the
      // grid template); both rows' inputs sit in the same track, hence the
      // same left edge and width.
      width: '100%',
      height: '28px',
      padding: '0 8px',
      border: '1px solid var(--fw-divider)',
      borderRadius: 'var(--fw-radius-sm)',
      background: 'var(--fw-panel-raised)',
      color: 'inherit',
      font: 'inherit',
      outline: 'none',
    },
    '& .cm-searchField:focus': { borderColor: 'var(--fw-accent, #e8590c)' },
    '& .cm-searchField.cm-searchField-noMatch, & .cm-searchField.cm-searchField-invalid': {
      borderColor: 'var(--fw-danger, #d94243)',
    },
    '& .cm-searchCount': {
      minWidth: '64px',
      textAlign: 'center',
      fontSize: '11px',
      color: 'var(--fw-text-tertiary)',
      whiteSpace: 'nowrap',
      flexShrink: 0,
    },
    '& .cm-searchBtn': {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: '28px',
      height: '28px',
      padding: 0,
      border: 'none',
      borderRadius: 'var(--fw-radius-sm)',
      background: 'transparent',
      color: 'var(--fw-text-body)',
      cursor: 'pointer',
      flexShrink: 0,
    },
    '& .cm-searchBtn:hover': { background: 'var(--fw-selected-bg)', color: 'var(--fw-text-strong)' },
    '& .cm-searchBtn:focus-visible': {
      outline: '2px solid var(--fw-accent)',
      outlineOffset: '-1px',
    },
    '& .cm-searchToggle': { fontSize: '11px', fontWeight: 600 },
    '& .cm-searchToggle[aria-pressed="true"]': {
      background: 'var(--fw-accent-soft)',
      color: 'var(--fw-accent-ink)',
    },
    '& .cm-searchIcon svg': { display: 'block' },
    '& .cm-searchNext svg': { transform: 'rotate(180deg)' },
    '& .cm-searchReplaceToggle svg': { transform: 'rotate(90deg)' },
    '& .cm-searchReplaceToggle.is-open svg': { transform: 'rotate(180deg)' },
    '& .cm-searchReplaceField': {
      width: '100%',
      height: '28px',
      padding: '0 8px',
      border: '1px solid var(--fw-divider)',
      borderRadius: 'var(--fw-radius-sm)',
      background: 'var(--fw-panel-raised)',
      color: 'inherit',
      font: 'inherit',
      outline: 'none',
    },
    '& .cm-searchReplaceField:focus': { borderColor: 'var(--fw-accent, #e8590c)' },
    '& .cm-searchReplaceBtn': {
      height: '28px',
      padding: '0 10px',
      border: '1px solid var(--fw-divider)',
      borderRadius: 'var(--fw-radius-sm)',
      background: 'var(--fw-panel-raised)',
      color: 'var(--fw-text-strong)',
      font: 'inherit',
      fontSize: '11px',
      cursor: 'pointer',
      whiteSpace: 'nowrap',
    },
    '& .cm-searchReplaceBtn:hover': {
      borderColor: 'var(--fw-accent)',
      color: 'var(--fw-accent-ink)',
    },
  },
  // In-editor match highlighting (VS Code tones: matches yellow, current orange).
  '& .cm-searchMatch': { background: 'var(--fw-search-match)' },
  '& .cm-searchMatch-selected': { background: 'var(--fw-search-match-current)' },
});

class FirewoodSearchPanel implements Panel {
  readonly dom: HTMLElement;
  readonly top = true;
  readonly pos = 80;

  private view: EditorView;
  private spec: SearchQuery;
  private caseOn: boolean;
  private wordOn: boolean;
  private reOn: boolean;
  private searchField: HTMLInputElement;
  private replaceField: HTMLInputElement;
  private caseButton: HTMLButtonElement;
  private wordButton: HTMLButtonElement;
  private reButton: HTMLButtonElement;
  // Public (no `private`) for applyFileSearch: the replace-row expansion is
  // panel-local UI that lives in this DOM, not in CM's search state, so
  // capture/restore must reach the live panel instance (see activePanels).
  replaceRow: HTMLElement;
  private replaceToggle: HTMLButtonElement;
  private countEl: HTMLElement;
  private getKey: (() => string | null) | undefined;
  private cache: { doc: Text; spec: SearchQuery; ranges: MatchRange[] | null } | null = null;

  constructor(view: EditorView, getKey?: () => string | null) {
    this.view = view;
    this.getKey = getKey;
    this.spec = getSearchQuery(view.state);
    this.caseOn = this.spec.caseSensitive;
    this.wordOn = this.spec.wholeWord;
    this.reOn = this.spec.regexp;

    this.searchField = elt('input', {
      class: 'cm-searchField',
      type: 'text',
      placeholder: i18n.t('search.find'),
      'aria-label': i18n.t('search.find'),
      'main-field': 'true',
    });
    this.searchField.value = this.spec.search;
    this.searchField.addEventListener('input', () => this.commit());
    this.searchField.addEventListener('change', () => this.commit());

    this.replaceField = elt('input', {
      class: 'cm-searchReplaceField',
      type: 'text',
      placeholder: i18n.t('search.replace'),
      'aria-label': i18n.t('search.replace'),
    });
    this.replaceField.value = this.spec.replace;
    this.replaceField.addEventListener('input', () => this.commit());
    this.replaceField.addEventListener('change', () => this.commit());

    this.countEl = elt('span', { class: 'cm-searchCount', 'aria-live': 'polite' });

    const t = (key: string) => i18n.t(key);
    const toggle = (
      extraClass: string,
      glyph: string,
      label: string,
      isOn: () => boolean,
      set: (value: boolean) => void,
    ) => {
      const button = elt(
        'button',
        {
          type: 'button',
          class: `cm-searchBtn cm-searchToggle ${extraClass}`,
          title: label,
          'aria-label': label,
          'aria-pressed': 'false',
          onclick: () => {
            set(!isOn());
            button.setAttribute('aria-pressed', String(isOn()));
            this.commit();
          },
        },
        glyph,
      );
      button.setAttribute('aria-pressed', String(isOn()));
      return button;
    };
    this.caseButton = toggle(
      'cm-searchCaseToggle',
      'Aa',
      t('search.matchCase'),
      () => this.caseOn,
      (v) => {
        this.caseOn = v;
      },
    );
    this.wordButton = toggle(
      'cm-searchWordToggle',
      'ab|',
      t('search.wholeWord'),
      () => this.wordOn,
      (v) => {
        this.wordOn = v;
      },
    );
    this.reButton = toggle(
      'cm-searchRegexToggle',
      '.*',
      t('search.regexp'),
      () => this.reOn,
      (v) => {
        this.reOn = v;
      },
    );

    this.replaceToggle = elt(
      'button',
      {
        type: 'button',
        class: 'cm-searchBtn cm-searchReplaceToggle',
        title: t('search.toggleReplace'),
        'aria-label': t('search.toggleReplace'),
        'aria-expanded': 'false',
        onclick: () => this.setReplaceRow(this.replaceRow.hasAttribute('hidden')),
      },
      icon(CHEVRON),
    );

    // Row skeleton: every row is exactly three grid cells — [chevron
    // gutter][input][trailing cluster] — laid out by the panel's shared
    // grid, so the find and replace inputs land in the same track.
    const gutter = () => elt('div', { class: 'cm-searchGutter' });

    const replaceActions = elt(
      'div',
      { class: 'cm-searchReplaceActions' },
      elt(
        'button',
        {
          type: 'button',
          class: 'cm-searchReplaceBtn cm-searchReplaceOne',
          onclick: () => replaceNext(this.view),
        },
        t('search.replace'),
      ),
      elt(
        'button',
        {
          type: 'button',
          class: 'cm-searchReplaceBtn cm-searchReplaceAll',
          onclick: () => replaceAll(this.view),
        },
        t('search.replaceAll'),
      ),
    );

    const replaceRow = elt(
      'div',
      { class: 'cm-searchRow cm-searchReplaceRow', hidden: true },
      gutter(),
      this.replaceField,
      replaceActions,
    );
    this.replaceRow = replaceRow;

    const searchControls = elt(
      'div',
      { class: 'cm-searchControls' },
      this.countEl,
      this.caseButton,
      this.wordButton,
      this.reButton,
      elt(
        'button',
        {
          type: 'button',
          class: 'cm-searchBtn cm-searchPrev',
          title: t('search.previousMatch'),
          'aria-label': t('search.previousMatch'),
          onclick: () => findPrevious(this.view),
        },
        icon(CHEVRON),
      ),
      elt(
        'button',
        {
          type: 'button',
          class: 'cm-searchBtn cm-searchNext',
          title: t('search.nextMatch'),
          'aria-label': t('search.nextMatch'),
          onclick: () => findNext(this.view),
        },
        icon(CHEVRON),
      ),
      elt(
        'button',
        {
          type: 'button',
          class: 'cm-searchBtn cm-searchClose',
          title: t('search.close'),
          'aria-label': t('search.close'),
          onclick: () => closeSearchPanel(this.view),
        },
        icon(CLOSE_PATH),
      ),
    );

    const searchRow = elt(
      'div',
      { class: 'cm-searchRow' },
      ...(view.state.readOnly ? [gutter()] : [this.replaceToggle]),
      this.searchField,
      searchControls,
    );

    this.dom = elt(
      'div',
      { class: 'cm-search', onkeydown: (event: KeyboardEvent) => this.onKeyDown(event) },
      searchRow,
      ...(view.state.readOnly ? [] : [replaceRow]),
    );
  }

  mount() {
    activePanels.set(this.view, this);
    this.searchField.focus();
    this.searchField.select();
    this.refreshCount();
  }

  destroy() {
    activePanels.delete(this.view);
  }

  update(update: ViewUpdate) {
    const spec = getSearchQuery(update.state);
    if (!spec.eq(this.spec)) {
      this.spec = spec;
      this.setQuery(spec);
    }
    this.refreshCount();
  }

  private setQuery(spec: SearchQuery) {
    this.searchField.value = spec.search;
    this.replaceField.value = spec.replace;
    this.caseOn = spec.caseSensitive;
    this.wordOn = spec.wholeWord;
    this.reOn = spec.regexp;
    this.caseButton.setAttribute('aria-pressed', String(this.caseOn));
    this.wordButton.setAttribute('aria-pressed', String(this.wordOn));
    this.reButton.setAttribute('aria-pressed', String(this.reOn));
  }

  setReplaceRow(open: boolean) {
    if (open) this.replaceRow.removeAttribute('hidden');
    else this.replaceRow.setAttribute('hidden', '');
    this.replaceToggle.setAttribute('aria-expanded', String(open));
    this.replaceToggle.classList.toggle('is-open', open);
    if (open) this.replaceField.focus();
    // The replace-row toggle is the one panel change that produces no view
    // transaction, so the session-sync listener never sees it — persist it
    // here (IDEA parity: the expansion belongs to the file that toggled it).
    const key = this.getKey?.();
    if (key) saveFileSearch(key, captureFileSearch(this.view));
  }

  private commit() {
    const query = new SearchQuery({
      search: this.searchField.value,
      replace: this.replaceField.value,
      caseSensitive: this.caseOn,
      wholeWord: this.wordOn,
      regexp: this.reOn,
    });
    if (!query.eq(this.spec)) {
      // VS Code keeps the current match in sync with the query as you type:
      // the nearest match at/around the cursor is selected (and counted as
      // "i of n") immediately, not only after pressing Enter. Only a change
      // to the search terms re-anchors; typing a replacement must not move
      // the selection.
      const searchChanged =
        query.search !== this.spec.search ||
        query.caseSensitive !== this.spec.caseSensitive ||
        query.regexp !== this.spec.regexp ||
        query.wholeWord !== this.spec.wholeWord;
      this.spec = query;
      this.view.dispatch({ effects: setSearchQuery.of(query) });
      if (searchChanged) this.jumpToNearestMatch(query);
    }
    this.refreshCount();
  }

  private jumpToNearestMatch(spec: SearchQuery) {
    if (!spec.valid) return;
    const ranges = this.getMatches(spec);
    if (!ranges || ranges.length === 0) return;
    const from = this.view.state.selection.main.from;
    const match =
      ranges.find((range) => from >= range.from && from < range.to) ??
      ranges.find((range) => range.from >= from) ??
      ranges[0];
    this.view.dispatch({
      selection: EditorSelection.single(match.from, match.to),
      effects: EditorView.scrollIntoView(match.from),
      userEvent: 'select.search',
    });
  }

  private onKeyDown(event: KeyboardEvent) {
    // CJK IME: Enter while composing confirms the candidate, not the search.
    if (event.isComposing || event.keyCode === 229) return;
    // Stock search-panel scope bindings: Escape closes, F3/Mod-g navigate,
    // Mod-f refocuses the input.
    if (runScopeHandlers(this.view, event, 'search-panel')) {
      event.preventDefault();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const target = event.target;
      if (target === this.searchField) {
        (event.shiftKey ? findPrevious : findNext)(this.view);
      } else if (target === this.replaceField) {
        replaceNext(this.view);
      }
    }
  }

  private computeMatches(spec: SearchQuery): MatchRange[] | null {
    if (!spec.valid) return [];
    const cursor = spec.getCursor(this.view.state);
    const ranges: MatchRange[] = [];
    for (;;) {
      const result = cursor.next();
      if (result.done) break;
      ranges.push({ from: result.value.from, to: result.value.to });
      if (ranges.length > MATCH_LIMIT) return null;
    }
    return ranges;
  }

  private getMatches(spec: SearchQuery): MatchRange[] | null {
    const { state } = this.view;
    if (this.cache && this.cache.doc === state.doc && this.cache.spec.eq(spec)) {
      return this.cache.ranges;
    }
    const ranges = this.computeMatches(spec);
    this.cache = { doc: state.doc, spec, ranges };
    return ranges;
  }

  private refreshCount() {
    const spec = getSearchQuery(this.view.state);
    const input = this.searchField;
    input.classList.remove('cm-searchField-noMatch', 'cm-searchField-invalid');
    let text = '';
    if (!spec.search) {
      // Empty query: neutral, nothing to report.
    } else if (spec.regexp && !spec.valid) {
      input.classList.add('cm-searchField-invalid');
      text = i18n.t('search.invalidRegex');
    } else {
      const ranges = this.getMatches(spec);
      if (ranges === null) {
        text = `${MATCH_LIMIT}+`;
      } else if (ranges.length === 0) {
        input.classList.add('cm-searchField-noMatch');
        text = i18n.t('search.noResults');
      } else {
        const sel = this.view.state.selection.main;
        let index = ranges.findIndex((range) => range.from === sel.from && range.to === sel.to);
        if (index < 0) index = ranges.findIndex((range) => sel.from >= range.from && sel.to <= range.to);
        text =
          index >= 0
            ? i18n.t('search.matchIndex', { index: index + 1, count: ranges.length })
            : i18n.t('search.resultsCount', { count: ranges.length });
      }
    }
    this.countEl.textContent = text;
  }
}

/**
 * The shared find/replace panel (AGENTS convention: mounted by useCodemirror
 * for every editor variant, alongside the stock searchKeymap). `getKey`
 * identifies the file the editor is currently showing (notepad: the active
 * tab; single-editor tools: themselves); when provided, panel-local state
 * changes (replace-row toggles — the one change that produces no view
 * transaction) are written straight into the session store under that key.
 */
export function firewoodSearchPanel(getKey?: () => string | null): Extension {
  return [search({ createPanel: (view) => new FirewoodSearchPanel(view, getKey) }), searchPanelTheme];
}

/**
 * Reset the editor's file-scoped search state: close the find panel and clear
 * the stored query. The fallback for switching to a file with no saved panel
 * state (notepad's first visit to a tab). The query must be cleared too, not
 * just the panel — stock openSearchPanel seeds from the selection when there
 * is one, but falls back to the stored query when the selection is empty
 * (defaultQuery), so a stale query would prefill the incoming file's Cmd+F.
 * closeSearchPanel itself is a no-op when the panel is already closed. Null
 * view is also a no-op: useCodemirror defers EditorView creation to a
 * requestAnimationFrame, so a tab-switch effect's first (mount) run happens
 * before the view exists — and a fresh view has no panel anyway.
 */
export function resetFileSearch(view: EditorView | null) {
  if (!view) return;
  closeSearchPanel(view);
  const spec = getSearchQuery(view.state);
  if (spec.search || spec.replace || spec.caseSensitive || spec.wholeWord || spec.regexp) {
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: '' })) });
  }
}

/**
 * One file's find-panel state — IDEA's per-editor find component, snapshot.
 * In IDEA every editor owns its find panel, so switching files/tabs simply
 * shows the editor that already has its panel (and query, and replace row)
 * the way it was left, and only the × (or Escape) really closes it. Here the
 * state lives in a module-level session store keyed by file identity, so it
 * survives both notepad tab switches (one EditorView shared by all tabs) and
 * tool switches (React unmounts every editor when its tool is not active —
 * IDEA never unmounts editors, and this is the emulation of that difference).
 */
export interface FileSearchState {
  open: boolean;
  /** Replace row expanded — panel-local UI, not part of CM's search state. */
  replaceOpen: boolean;
  query: {
    search: string;
    replace: string;
    caseSensitive: boolean;
    wholeWord: boolean;
    regexp: boolean;
  };
}

const EMPTY_FILE_SEARCH: FileSearchState = {
  open: false,
  replaceOpen: false,
  query: { search: '', replace: '', caseSensitive: false, wholeWord: false, regexp: false },
};

// ---- session store (module-level: outlives tool unmounts) ----

const fileSearchSessions = new Map<string, FileSearchState>();

export function getSavedFileSearch(key: string): FileSearchState | undefined {
  return fileSearchSessions.get(key);
}

export function saveFileSearch(key: string, state: FileSearchState) {
  fileSearchSessions.set(key, state);
}

/** Drop one file's session (e.g. notepad deletes the tab; ids are never reused). */
export function clearFileSearchSession(key: string) {
  fileSearchSessions.delete(key);
}

/** Test hook: the store is module-level, so tests must reset it between cases. */
export function clearAllFileSearchSessions() {
  fileSearchSessions.clear();
}

function fileSearchEq(a: FileSearchState, b: FileSearchState) {
  return (
    a.open === b.open &&
    a.replaceOpen === b.replaceOpen &&
    a.query.search === b.query.search &&
    a.query.replace === b.query.replace &&
    a.query.caseSensitive === b.query.caseSensitive &&
    a.query.wholeWord === b.query.wholeWord &&
    a.query.regexp === b.query.regexp
  );
}

// The live panel instance per view — restore needs to drive panel-local UI
// (replace-row expansion) that lives in the panel DOM, not in search state.
const activePanels = new WeakMap<EditorView, FirewoodSearchPanel>();

// Last state written through per view — makes the sync listener O(1) per
// transaction instead of re-writing the Map entry on every keystroke.
const lastSyncedSearch = new WeakMap<EditorView, FileSearchState>();

/**
 * Write-through sync of an editor's find-panel state into the session store
 * (mounted by useCodemirror when a `searchSessionKey` is provided). Every
 * dispatch-driven change — query typing, option toggles, panel open via
 * Mod-f / close via Escape or × (all of them dispatch search effects) — is
 * captured and saved under the key the accessor returns *at that moment*,
 * which is how a shared editor attributes state to the tab that owned it
 * when it changed. The replace-row toggle is the one change that produces
 * no transaction; the panel itself persists that (see FirewoodSearchPanel).
 * `null` key pauses the sync (the caller's "no active file" state).
 */
export function searchSessionSync(getKey: () => string | null): Extension {
  return EditorView.updateListener.of((update) => {
    const view = update.view;
    const state = captureFileSearch(view);
    const last = lastSyncedSearch.get(view);
    if (last && fileSearchEq(last, state)) return;
    const key = getKey();
    if (!key) return;
    lastSyncedSearch.set(view, state);
    saveFileSearch(key, state);
  });
}

/**
 * Snapshot the current find-panel state of the editor. The search state —
 * query strings, panel open flag, replace-row DOM — is doc-independent, so
 * capturing after the doc has been swapped is still correct.
 */
export function captureFileSearch(view: EditorView | null): FileSearchState {
  if (!view) return { ...EMPTY_FILE_SEARCH, query: { ...EMPTY_FILE_SEARCH.query } };
  const spec = getSearchQuery(view.state);
  const panel = activePanels.get(view);
  return {
    open: searchPanelOpen(view.state),
    replaceOpen: !!panel && !panel.replaceRow.hasAttribute('hidden'),
    query: {
      search: spec.search,
      replace: spec.replace,
      caseSensitive: spec.caseSensitive,
      wholeWord: spec.wholeWord,
      regexp: spec.regexp,
    },
  };
}

/**
 * Restore a file's find-panel state into an editor — the IDEA moment of
 * showing an editor that already had its find panel the way it was left.
 * Called at editor mount (useCodemirror, via the session key) and at notepad
 * tab switches. `undefined` (first visit this session) falls back to
 * resetFileSearch semantics: close + clear, so nothing crosses files. A
 * closed state keeps its own query — that file's next Cmd+F prefills its
 * last search, stock defaultQuery-style. An open state reopens the panel
 * exactly as it was left: setSearchQuery before openSearchPanel so the
 * freshly constructed panel reads the saved query, then again after —
 * stock openSearchPanel may reseed from the selection (defaultQuery) and
 * must not win. The panel's mount() focuses the find input; the editor
 * takes focus back (IDEA/VS Code keep editor focus on file switches). The
 * replace-row expansion is restored through the live panel instance.
 */
export function applyFileSearch(view: EditorView | null, state: FileSearchState | undefined) {
  if (!view) return;
  if (!state) {
    resetFileSearch(view);
    return;
  }
  if (!state.open) {
    closeSearchPanel(view);
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery(state.query)) });
    return;
  }
  view.dispatch({ effects: setSearchQuery.of(new SearchQuery(state.query)) });
  openSearchPanel(view);
  view.dispatch({ effects: setSearchQuery.of(new SearchQuery(state.query)) });
  if (state.replaceOpen) activePanels.get(view)?.setReplaceRow(true);
  view.focus();
}
