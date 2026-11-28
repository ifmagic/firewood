import type { EditorView } from '@codemirror/view';

export interface EditorViewState {
  anchor: number;
  head: number;
  scrollTop: number;
}

export const VIEW_STATE_KEY_PREFIX = 'tool:notepad:view:';
const PERSIST_DEBOUNCE_MS = 250;

const memory = new Map<string, EditorViewState>();
const pendingKeys = new Set<string>();
let persistTimer: number | null = null;

function storageKey(tabId: string) {
  return `${VIEW_STATE_KEY_PREFIX}${tabId}`;
}

function isViewState(value: unknown): value is EditorViewState {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<EditorViewState>;
  return (
    typeof candidate.anchor === 'number' &&
    Number.isFinite(candidate.anchor) &&
    typeof candidate.head === 'number' &&
    Number.isFinite(candidate.head) &&
    typeof candidate.scrollTop === 'number' &&
    Number.isFinite(candidate.scrollTop)
  );
}

export function getSavedViewState(tabId: string): EditorViewState | null {
  const cached = memory.get(tabId);
  if (cached) return cached;

  try {
    const raw = localStorage.getItem(storageKey(tabId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isViewState(parsed)) return null;
    const state: EditorViewState = {
      anchor: parsed.anchor,
      head: parsed.head,
      scrollTop: Math.max(0, parsed.scrollTop),
    };
    memory.set(tabId, state);
    return state;
  } catch {
    return null;
  }
}

export function saveViewState(tabId: string, state: EditorViewState): void {
  memory.set(tabId, state);
  pendingKeys.add(tabId);

  if (persistTimer !== null) return;
  persistTimer = window.setTimeout(() => {
    persistTimer = null;
    flushViewStates();
  }, PERSIST_DEBOUNCE_MS);
}

export function flushViewStates(): void {
  if (persistTimer !== null) {
    window.clearTimeout(persistTimer);
    persistTimer = null;
  }

  for (const tabId of pendingKeys) {
    const state = memory.get(tabId);
    if (!state) continue;
    try {
      localStorage.setItem(storageKey(tabId), JSON.stringify(state));
    } catch {
      // Storage can be unavailable; the in-memory state still serves this session.
    }
  }
  pendingKeys.clear();
}

export function clearSavedViewState(tabId: string): void {
  memory.delete(tabId);
  pendingKeys.delete(tabId);
  try {
    localStorage.removeItem(storageKey(tabId));
  } catch {
    // Ignore storage failures.
  }
}

export function applyEditorViewState(view: EditorView, state: EditorViewState | null): void {
  const length = view.state.doc.length;
  const anchor = state ? Math.min(Math.max(0, state.anchor), length) : 0;
  const head = state ? Math.min(Math.max(0, state.head), length) : 0;
  const scrollTop = state ? Math.max(0, state.scrollTop) : 0;
  const doc = view.state.doc;

  view.dispatch({ selection: { anchor, head } });
  view.scrollDOM.scrollTop = scrollTop;

  if (scrollTop > 0) {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (view.dom.isConnected && view.state.doc === doc) {
          view.scrollDOM.scrollTop = scrollTop;
        }
      });
    });
  }
}
