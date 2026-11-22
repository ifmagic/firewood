import { useCallback, useEffect, useRef, useState } from 'react';
import { Compartment, EditorState, Transaction, type Extension, type Range } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
  crosshairCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
  rectangularSelection,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, isolateHistory } from '@codemirror/commands';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import {
  HighlightStyle,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentUnit,
  syntaxHighlighting,
} from '@codemirror/language';
import { autocompletion, closeBrackets } from '@codemirror/autocomplete';
import { json } from '@codemirror/lang-json';
import { tags as t } from '@lezer/highlight';
import { firewoodSearchPanel, applyFileSearch, getSavedFileSearch, searchSessionSync } from './cmSearchPanel';

type CodemirrorVariant = 'writing' | 'code';
export type CodemirrorLanguage = 'json' | 'html' | 'javascript' | 'plaintext';

// Writing font stack: PingFang SC first for macOS CJK rendering; Source Han Sans SC as a
// cross-platform fallback; SF Pro Text for Latin glyphs. A proportional font is more
// appropriate for long-form writing.
const WRITING_FONT_FAMILY =
  "'PingFang SC', 'Hiragino Sans GB', 'Source Han Sans SC', 'Microsoft YaHei', 'SF Pro Text', system-ui, sans-serif";

// Static writing theme: font stack, line height, caret color, focus outline removal.
// lineHeight 1.7 is the lower bound for PingFang SC in WKWebView without clipping descenders.
const WRITING_THEME = EditorView.theme({
  '&': {
    fontFamily: WRITING_FONT_FAMILY,
    height: '100%',
    backgroundColor: 'transparent',
  },
  '.cm-content': {
    fontFamily: WRITING_FONT_FAMILY,
    lineHeight: '1.7',
    padding: '16px 20px',
    caretColor: 'var(--fw-accent, #e8590c)',
  },
  '.cm-cursor': {
    borderLeftColor: 'var(--fw-accent, #e8590c)',
    borderLeftWidth: '2px',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    borderRight: '1px solid var(--fw-divider, #e9e4da)',
    color: 'var(--fw-text-tertiary)',
  },
  '.cm-placeholder': {
    color: 'var(--fw-text-tertiary)',
    fontStyle: 'italic',
  },
  '.cm-selectionBackground': {
    backgroundColor: 'var(--fw-editor-selection) !important',
  },
});

// Code font stacks mirror the former useMonacoCompat layer: on Tauri macOS (WKWebView) the
// CJK-aware fallbacks keep mixed Latin+CJK from falling back to a system font mid-line.
// navigator.platform is deprecated but is the only reliable signal in WKWebView; do not
// "modernize" this or Mac detection breaks silently.
const IS_TAURI_MAC =
  typeof window !== 'undefined' && navigator.platform.toLowerCase().includes('mac') && '__TAURI_INTERNALS__' in window;

const CODE_FONT_FAMILY = "'JetBrains Mono', 'Fira Code', 'SFMono-Regular', ui-monospace, monospace";
const TAURI_MAC_CODE_FONT_FAMILY =
  "'JetBrains Mono', 'Fira Code', 'SFMono-Regular', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', ui-monospace, monospace";

export const CODE_FONT = IS_TAURI_MAC ? TAURI_MAC_CODE_FONT_FAMILY : CODE_FONT_FAMILY;

// The code variant runs without drawSelection() (see the mount effect), so its caret and its
// primary selection come from the browser: caretColor below and the native ::selection. The
// multi-selection decorations must render in exactly the same tones, so both colors live here
// as the single source of truth for the native and the decorated artifacts alike.
// The caret follows the app accent (same as the writing variant) — a hardcoded color here
// would drift from the brand the moment the accent token changes.
// Selection is a warm sand tint (ember family, soft enough to read text through).
const CODE_SELECTION_BG = 'var(--fw-editor-selection)';
const CODE_CARET_COLOR = 'var(--fw-accent, #e8590c)';

// Code theme — warm workshop palette: parchment editor surface, warm ink text,
// ember keyword, amber numbers, emerald strings. lineHeight 1.6 matches the
// WKWebView-safe multiplier the Monaco layer required.
const CODE_THEME = EditorView.theme({
  '&': {
    fontFamily: CODE_FONT,
    height: '100%',
    backgroundColor: 'var(--fw-editor-bg)',
    color: 'var(--fw-text-strong)',
  },
  '.cm-content': {
    fontFamily: CODE_FONT,
    lineHeight: '1.6',
    caretColor: CODE_CARET_COLOR,
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-gutters': {
    backgroundColor: 'var(--fw-panel-subtle)',
    color: 'var(--fw-text-tertiary)',
  },
  '.cm-activeLineGutter': { color: 'var(--fw-text-tertiary)' },
  '.cm-activeLine': { backgroundColor: 'var(--fw-panel-muted)' },
  // drawSelection() is not used here, so there is no .cm-selectionBackground layer: the primary
  // range is painted by the browser's own ::selection. Style it to match .cm-multiselection —
  // otherwise the primary range of a column selection keeps the system highlight color while the
  // secondary ranges use ours.
  '& ::selection, &::selection': {
    backgroundColor: `${CODE_SELECTION_BG} !important`,
  },
  // Secondary (non-main) ranges of a column selection — see multiSelectionHighlight below.
  '.cm-multiselection': {
    backgroundColor: CODE_SELECTION_BG,
  },
  '.cm-secondaryCursor': {
    display: 'inline-block',
    width: '0px',
    height: '1.2em',
    borderLeft: `2px solid ${CODE_CARET_COLOR}`,
    marginLeft: '-2px',
    verticalAlign: 'text-bottom',
    pointerEvents: 'none',
  },
  '.cm-matchingBracket': { backgroundColor: 'var(--fw-editor-bracket)' },
  '.cm-placeholder': {
    color: 'var(--fw-text-tertiary)',
    fontStyle: 'italic',
  },
  // CM's lint squiggle is a 6x3px SVG at background-position "left bottom".
  // With lineHeight 1.6 the line box has tall bottom leading, so the squiggle
  // rendered ~6px below the text and read as a detached grey box. Anchor it
  // just under the text baseline instead.
  '.cm-lintRange': {
    backgroundPosition: 'left calc(100% - 3px)',
    paddingBottom: '0px',
  },
});

// Token colors — warm workshop scheme. Keywords carry the ember accent
// (~4.9:1), numbers amber, strings emerald, types keep one cool blue as the
// single counterpoint in the warm field; comments are warm gray italics.
const CODE_HIGHLIGHT_STYLE = HighlightStyle.define([
  { tag: t.comment, color: 'var(--fw-syntax-comment)', fontStyle: 'italic' },
  { tag: t.keyword, color: 'var(--fw-syntax-keyword)' },
  { tag: t.number, color: 'var(--fw-syntax-number)' },
  { tag: t.string, color: 'var(--fw-syntax-string)' },
  { tag: t.regexp, color: 'var(--fw-syntax-regexp)' },
  { tag: [t.typeName, t.className], color: 'var(--fw-syntax-type)' },
]);

/**
 * Language parsers, keyed by language. json is tiny and used by json-formatter,
 * so it stays static; html/javascript parsers are heavy (~230KB raw combined,
 * only notepad uses them) and load lazily so they stay out of the shared
 * useCodemirror chunk (keeps it under the 500KB chunk warning threshold).
 */
const lazyLanguageExtensions: Partial<Record<CodemirrorLanguage, () => Promise<{ extension: Extension }>>> = {
  html: async () => ({ extension: (await import('@codemirror/lang-html')).html() }),
  javascript: async () => ({ extension: (await import('@codemirror/lang-javascript')).javascript() }),
};

function codeLanguageExtension(language: CodemirrorLanguage): Extension {
  switch (language) {
    case 'json':
      return json();
    case 'html':
    case 'javascript':
      // Placeholder until the async load lands; reconfigured by the load effect below.
      return [];
    default:
      return [];
  }
}

function fontSizeTheme(fontSize: number): Extension {
  return EditorView.theme({
    '&': { fontSize: `${fontSize}px` },
    '.cm-content': { fontSize: `${fontSize}px` },
  });
}

// ---- column selection (code variant) ----

// Inline caret rendered at each secondary cursor position (see multiSelectionHighlight).
class SecondaryCursorWidget extends WidgetType {
  pos: number;

  constructor(pos: number) {
    super();
    this.pos = pos;
  }

  eq(other: SecondaryCursorWidget) {
    return other.pos === this.pos;
  }

  toDOM() {
    const caret = document.createElement('span');
    caret.className = 'cm-secondaryCursor';
    return caret;
  }
}

/**
 * Renders the non-main ranges of a multi-range (column) selection. CM6 only syncs the primary
 * range to the native DOM selection, and drawSelection() (cursor + selection layers) is banned
 * in the code variant under WKWebView, so secondary ranges would be invisible. Both artifacts
 * use WKWebView-safe primitives instead of getClientRects-measured layers: mark decorations
 * (the same mechanism as syntax highlighting / selection matches) for non-empty ranges, and an
 * inline widget caret for empty ones.
 */
function multiSelectionDecorations(view: EditorView): DecorationSet {
  const { selection } = view.state;
  if (selection.ranges.length < 2) {
    return Decoration.none;
  }

  const decorations: Range<Decoration>[] = [];
  selection.ranges.forEach((range, index) => {
    if (index === selection.mainIndex) {
      return;
    }

    if (range.empty) {
      decorations.push(
        Decoration.widget({ widget: new SecondaryCursorWidget(range.head), side: -1 }).range(range.head),
      );
      return;
    }

    // One mark per line segment: mark decorations must not cross line boundaries.
    for (let pos = range.from; pos < range.to;) {
      const line = view.state.doc.lineAt(pos);
      const start = Math.max(pos, line.from);
      const end = Math.min(range.to, line.to);
      if (end > start) {
        decorations.push(Decoration.mark({ class: 'cm-multiselection' }).range(start, end));
      }
      pos = line.to + 1;
    }
  });

  return decorations.length > 0 ? Decoration.set(decorations, true) : Decoration.none;
}

const multiSelectionHighlight = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = multiSelectionDecorations(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet) {
        this.decorations = multiSelectionDecorations(update.view);
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
  },
);

interface UseCodemirrorOptions {
  /** Controlled value. Parent changes are pushed down via a `changes` transaction; cursor is preserved when possible. */
  value: string;
  /** Callback on doc change; not fired during IME composition, fired once when composition ends. */
  onChange?: (value: string) => void;
  /**
   * Callback on doc/selection change with the same IME deferral as onChange. For stats-style
   * consumers (status bars); fires on selection-only changes too, unlike onChange.
   */
  onUpdate?: (update: ViewUpdate) => void;
  placeholder?: string;
  /** Font size in px; runtime changes are reconfigured via Compartment without rebuilding the editor. */
  fontSize?: number;
  /** 'writing': proportional plain-text editor; 'code': monospace + line numbers + folding + highlighting. Defaults to 'writing'. */
  variant?: CodemirrorVariant;
  /** Syntax language for variant 'code'; runtime changes are reconfigured via Compartment. Defaults to 'plaintext'. */
  language?: CodemirrorLanguage;
  /** Soft-wrap lines. Defaults to true. Mount-only. */
  wrap?: boolean;
  /** Show line numbers; defaults to false for 'writing' and true for 'code'. Mount-only. */
  showLineNumbers?: boolean;
  readOnly?: boolean;
  /** Extra extensions (e.g. linters); only applied at mount time. */
  extensions?: Extension[];
  /** Callback after EditorView is created; callers should stabilize via useCallback. */
  onReady?: (view: EditorView) => void;
  autoFocus?: boolean;
  /**
   * When the content switches (e.g. between chapters/tabs), whether the external value pushed down
   * enters the undo history. Defaults to false (excluded from history, and the transaction is marked
   * isolateHistory 'before' so undo cannot cross the content boundary).
   */
  externalChangeInHistory?: boolean;
  /**
   * Stable key identifying the file this editor is currently showing, for the
   * file-scoped find panel (IDEA-style per-editor find component; see
   * cmSearchPanel.ts). The find state is written through to the session store
   * under this key on every change, and restored at mount — so the panel
   * survives tab switches and tool switches (component unmounts). Notepad
   * returns the active tab's key (null while no tab is active); single-editor
   * tools return a constant. Mount-only (the accessor is kept in a ref).
   */
  searchSessionKey?: () => string | null;
}

/**
 * CodeMirror 6 wrapper hook. The single entry point for all editor scenarios (AGENTS convention).
 *
 * Handles:
 * - Multiple instances: each hook call gets its own EditorView, isolated.
 * - Controlled anti-loop: `applyingExternalValueRef` flag skips onChange when pushing external value.
 * - IME compatibility: `isComposingRef` + compositionend fallback prevent CJK input from being
 *   interrupted by parent re-renders.
 * - Dynamic font size: Compartment + EditorView.theme reconfigure, no editor rebuild.
 * - StrictMode double-mount: requestAnimationFrame + cancelled flag.
 * - Cross-content undo isolation: external pushes are excluded from history and marked
 *   isolateHistory 'before', so Ctrl+Z cannot revert into the previous chapter/tab content.
 * - Column / multi-selection (code variant): Cmd/Ctrl+click, Mod-Alt-↑/↓ and Alt+drag. Since
 *   drawSelection() is banned under WKWebView, the non-main ranges are drawn by
 *   multiSelectionHighlight decorations instead of CM's selection layer.
 */
export function useCodemirror({
  value,
  onChange,
  onUpdate,
  placeholder: placeholderText,
  fontSize = 16,
  variant = 'writing',
  language = 'plaintext',
  wrap = true,
  showLineNumbers,
  readOnly = false,
  extensions: extraExtensions = [],
  onReady,
  autoFocus = false,
  externalChangeInHistory = false,
  searchSessionKey,
}: UseCodemirrorOptions) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);

  // Compartment instances must be stable across renders, otherwise reconfigure has no effect.
  // useState with a lazy initializer gives one instance per mount without touching refs during
  // render (react-hooks/refs forbids `useRef(...).current` reads in the render body).
  const [fontSizeCompartment] = useState(() => new Compartment());
  const [placeholderCompartment] = useState(() => new Compartment());
  const [readOnlyCompartment] = useState(() => new Compartment());
  const [languageCompartment] = useState(() => new Compartment());

  // Mirror the latest props into refs so updateListener doesn't re-subscribe on every render.
  const onChangeRef = useRef(onChange);
  const onUpdateRef = useRef(onUpdate);
  const onReadyRef = useRef(onReady);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);
  useEffect(() => {
    onUpdateRef.current = onUpdate;
  }, [onUpdate]);
  useEffect(() => {
    onReadyRef.current = onReady;
  }, [onReady]);

  // Anti-loop flag: set true while pushing an external value into the editor; updateListener skips onChange.
  const applyingExternalValueRef = useRef(false);

  // IME composition flag; consumers can read the returned isComposingRef to defer word-count refreshes.
  const isComposingRef = useRef(false);
  // docChanged events accumulated during composition; fired as a single onChange on compositionend.
  const pendingCompositionChangeRef = useRef(false);
  // Last update accumulated during composition, replayed to onUpdate on compositionend.
  const pendingCompositionUpdateRef = useRef<ViewUpdate | null>(null);

  // Ref for externalChangeInHistory to avoid re-subscribing after mount.
  const inHistoryRef = useRef(externalChangeInHistory);
  useEffect(() => {
    inHistoryRef.current = externalChangeInHistory;
  }, [externalChangeInHistory]);

  // Ref for searchSessionKey: the mount effect reads it through this ref, so
  // the accessor always resolves the *current* file identity at call time.
  const searchSessionKeyRef = useRef(searchSessionKey);
  useEffect(() => {
    searchSessionKeyRef.current = searchSessionKey;
  }, [searchSessionKey]);

  const resolvedShowLineNumbers = showLineNumbers ?? variant === 'code';

  // ---- font size live reconfigure ----
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: fontSizeCompartment.reconfigure(fontSizeTheme(fontSize)) });
  }, [fontSize, fontSizeCompartment]);

  // ---- placeholder live reconfigure ----
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: placeholderCompartment.reconfigure(placeholderText ? cmPlaceholder(placeholderText) : []),
    });
  }, [placeholderText, placeholderCompartment]);

  // ---- readOnly live reconfigure ----
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(readOnly)) });
  }, [readOnly, readOnlyCompartment]);

  // ---- language live reconfigure (code variant) ----
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    let cancelled = false;
    // Instantly apply the static part (json or empty placeholder), then upgrade
    // to the lazy parser when it arrives. Guarded against races when the user
    // flips languages faster than the dynamic import resolves.
    view.dispatch({ effects: languageCompartment.reconfigure(codeLanguageExtension(language)) });
    const lazy = lazyLanguageExtensions[language];
    if (lazy) {
      lazy().then(({ extension }) => {
        if (cancelled) return;
        const current = viewRef.current;
        if (!current) return;
        current.dispatch({ effects: languageCompartment.reconfigure(extension) });
      });
    }
    return () => {
      cancelled = true;
    };
  }, [language, languageCompartment]);

  // ---- controlled value sync: push down only when external value differs from current doc, preserve cursor ----
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    // Don't push external value while IME is composing, otherwise the in-progress CJK text is overwritten.
    if (isComposingRef.current) return;
    applyingExternalValueRef.current = true;
    const prevSel = view.state.selection.main;
    const tr = view.state.update({
      changes: { from: 0, to: view.state.doc.length, insert: value },
      selection: {
        anchor: Math.min(prevSel.anchor, value.length),
        head: Math.min(prevSel.head, value.length),
      },
      annotations: [
        Transaction.addToHistory.of(inHistoryRef.current),
        ...(inHistoryRef.current ? [] : [isolateHistory.of('before')]),
      ],
    });
    view.dispatch(tr);
    applyingExternalValueRef.current = false;
  }, [value]);

  // ---- mount / unmount (StrictMode double-mount safe) ----
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let view: EditorView | null = null;
    let cancelled = false;

    const extensions: Extension[] = [
      variant === 'code' ? CODE_THEME : WRITING_THEME,
      wrap ? EditorView.lineWrapping : [],
      history(),
      // VS Code-style find/replace panel (top-docked, match count, collapsed
      // replace row); searchKeymap below keeps the stock bindings (Mod-f open,
      // F3/Mod-g navigate, Escape close). With a session key the panel and the
      // write-through sync make the find state file-scoped and IDEA-persistent
      // (survives tab and tool switches); without it the panel is plain stock.
      firewoodSearchPanel(searchSessionKey ? () => searchSessionKeyRef.current?.() ?? null : undefined),
      ...(searchSessionKey ? [searchSessionSync(() => searchSessionKeyRef.current?.() ?? null)] : []),
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
      highlightSelectionMatches(),
      fontSizeCompartment.of(fontSizeTheme(fontSize)),
      placeholderCompartment.of(placeholderText ? cmPlaceholder(placeholderText) : []),
      readOnlyCompartment.of(EditorState.readOnly.of(readOnly)),
      resolvedShowLineNumbers ? lineNumbers() : [],
    ];

    // Code variant deliberately does NOT use drawSelection(): its cursor/selection layers are
    // positioned from getClientRects() measurements, which misrender in Tauri's WKWebView
    // (cursor drawn at a wrong spot after clicking doc start; selection background not
    // painted, so Shift+Arrow looks dead). Native caret/selection rendering — as used by
    // the writing variant — is reliable there. Do not re-add.
    if (variant === 'code') {
      extensions.push(
        syntaxHighlighting(CODE_HIGHLIGHT_STYLE),
        languageCompartment.of(codeLanguageExtension(language)),
        foldGutter(),
        keymap.of(foldKeymap),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        bracketMatching(),
        closeBrackets(),
        autocompletion(),
        indentUnit.of('  '),
        // Column selection. Bindings stay stock: defaultKeymap's Mod-Alt-↑/↓ (Cmd-Alt on
        // macOS) adds cursors above/below, Cmd/Ctrl+click adds one at the pointer, and
        // Alt+drag selects a rectangle (crosshairCursor hints at it). Note that
        // defaultKeymap's Shift-Alt-↑/↓ stays copyLineUp/copyLineDown — do not rebind it
        // here, both editors' users expect the standard copy-line shortcut.
        // allowMultipleSelections is required — without it the state collapses every
        // selection to its main range and those commands no-op. Secondary ranges are
        // rendered by multiSelectionHighlight (see its comment).
        EditorState.allowMultipleSelections.of(true),
        rectangularSelection(),
        crosshairCursor(),
        multiSelectionHighlight,
      );
    }

    extensions.push(
      ...extraExtensions,
      // Single registration point: subscribe once at mount; callbacks are read through refs.
      EditorView.updateListener.of((u) => {
        if (!u.docChanged && !u.selectionSet) return;
        if (applyingExternalValueRef.current) return;
        if (isComposingRef.current) {
          pendingCompositionChangeRef.current = true;
          pendingCompositionUpdateRef.current = u;
          return;
        }
        if (u.docChanged) {
          onChangeRef.current?.(u.state.doc.toString());
        }
        pendingCompositionChangeRef.current = false;
        onUpdateRef.current?.(u);
      }),
      // IME: CodeMirror 6's native IME in WKWebView goes through the contentEditable path,
      // which is more stable than Monaco's EditContext. We only maintain isComposingRef so
      // updateListener does not fire onChange during composition, preventing CJK input from
      // being interrupted by parent re-renders.
      EditorView.domEventHandlers({
        compositionstart: () => {
          isComposingRef.current = true;
        },
        compositionend: (_event, v) => {
          isComposingRef.current = false;
          if (pendingCompositionChangeRef.current) {
            pendingCompositionChangeRef.current = false;
            onChangeRef.current?.(v.state.doc.toString());
            const pendingUpdate = pendingCompositionUpdateRef.current;
            pendingCompositionUpdateRef.current = null;
            if (pendingUpdate) {
              onUpdateRef.current?.(pendingUpdate);
            }
          }
        },
      }),
    );

    const state = EditorState.create({ doc: value, extensions });

    // StrictMode in dev does mount → cleanup → mount. Use rAF + a cancelled flag so the
    // first mount does not create an EditorView after cleanup has run.
    const raf = requestAnimationFrame(() => {
      if (cancelled || !host) return;
      view = new EditorView({ state, parent: host });
      viewRef.current = view;
      // Restore this file's saved find-panel state (IDEA: the editor already
      // has its find component the way it was left — a tool switch must not
      // lose it). First visit this session → no saved state → reset (nothing
      // to restore, panel starts closed).
      const sessionKey = searchSessionKeyRef.current?.();
      if (sessionKey) applyFileSearch(view, getSavedFileSearch(sessionKey));
      if (autoFocus) view.focus();
      onReadyRef.current?.(view);
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      view?.destroy();
      viewRef.current = null;
      isComposingRef.current = false;
      pendingCompositionChangeRef.current = false;
      pendingCompositionUpdateRef.current = null;
    };
    // Mount once. Re-running would destroy the editor and lose IME / cursor / scroll state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const focus = useCallback(() => {
    viewRef.current?.focus();
  }, []);

  return { hostRef, viewRef, isComposingRef, focus };
}
