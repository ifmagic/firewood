/**
 * API Debug tool — pure helpers: URL/query two-way projection, request body
 * resolution, cURL export, formatting and reply types. Kept side-effect free
 * so the whole request-building pipeline is testable without mounting the
 * tool.
 */

export interface KeyValue {
  key: string;
  value: string;
  enabled: boolean;
}

export type BodyType = 'none' | 'json' | 'form' | 'raw';

export interface HttpState {
  method: string;
  url: string;
  headers: KeyValue[];
  bodyType: BodyType;
  bodyText: string;
  bodyForm: KeyValue[];
  timeoutMs: number;
  followRedirects: boolean;
}

export interface HttpReply {
  status: number;
  reason: string;
  /** Response headers as received. */
  headers: { name: string; value: string }[];
  /** Effective request headers as sent (user rows + auto Content-Type). */
  requestHeaders: { name: string; value: string }[];
  bodyText: string | null;
  bodyBase64: string | null;
  size: number;
  truncated: boolean;
  timeMs: number;
  finalUrl: string;
  contentType: string | null;
}

export interface HttpHistoryEntry {
  id: number;
  label: string;
  state: HttpState;
}

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];

export const MAX_HISTORY = 20;

/**
 * Newest-first history of at most MAX_HISTORY entries, ordered by send time
 * (the `id` timestamp) and de-duplicated by label so re-sending the same
 * method + URL moves that request to the top instead of filling the list.
 * Older entries are evicted; storage carries exactly the same 20 entries.
 */
export function recordHistoryEntry(history: HttpHistoryEntry[], entry: HttpHistoryEntry): HttpHistoryEntry[] {
  const next = [entry, ...history.filter((item) => item.label !== entry.label)];
  return normalizeHistory(next);
}

/** Re-establishes the newest-first order, de-dupe and cap of a stored list. */
export function normalizeHistory(history: HttpHistoryEntry[]): HttpHistoryEntry[] {
  const seen = new Set<string>();
  return [...history]
    .sort((left, right) => right.id - left.id)
    .filter((entry) => {
      if (seen.has(entry.label)) {
        return false;
      }
      seen.add(entry.label);
      return true;
    })
    .slice(0, MAX_HISTORY);
}

export const DEFAULT_HTTP_STATE: HttpState = {
  method: 'GET',
  url: '',
  headers: [{ key: '', value: '', enabled: true }],
  bodyType: 'none',
  bodyText: '',
  bodyForm: [{ key: '', value: '', enabled: true }],
  timeoutMs: 30_000,
  followRedirects: true,
};

export function emptyKeyValue(): KeyValue {
  return { key: '', value: '', enabled: true };
}

/**
 * Insomnia model: the trailing empty row IS the "+" affordance — there is no
 * separate add button, so the table is only usable while an empty row sits at
 * the bottom. Deletes must never strand the table without one, and neither
 * may persisted states loaded from storage.
 */
export function withTrailingEmpty(rows: KeyValue[]): KeyValue[] {
  const last = rows[rows.length - 1];
  if (rows.length > 0 && last && last.key === '' && last.value === '') {
    return rows;
  }
  return [...rows, emptyKeyValue()];
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '));
  } catch {
    // Malformed % sequences: keep the raw text instead of throwing.
    return text;
  }
}

export function parseQueryString(query: string): KeyValue[] {
  if (!query) {
    return [];
  }
  const rows: KeyValue[] = [];
  for (const pair of query.split('&')) {
    if (!pair) {
      continue;
    }
    const eq = pair.indexOf('=');
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawValue = eq === -1 ? '' : pair.slice(eq + 1);
    rows.push({ key: safeDecode(rawKey), value: safeDecode(rawValue), enabled: true });
  }
  return rows;
}

/**
 * Splits a URL into a query-less base (path + fragment preserved) and the
 * parsed query rows. A '?' after the '#' belongs to the fragment, not the
 * query.
 */
export function splitUrlQuery(url: string): { base: string; rows: KeyValue[] } {
  const queryStart = url.indexOf('?');
  const hashStart = url.indexOf('#');
  if (queryStart === -1 || (hashStart !== -1 && queryStart > hashStart)) {
    return { base: url, rows: [] };
  }
  const queryEnd = hashStart === -1 || hashStart < queryStart ? url.length : hashStart;
  const base = url.slice(0, queryStart) + (hashStart === -1 ? '' : url.slice(hashStart));
  return { base, rows: parseQueryString(url.slice(queryStart + 1, queryEnd)) };
}

/**
 * Rebuilds a URL from a query-less base and the param rows. Enabled rows
 * with a non-empty key replace the query entirely (rows are the projection
 * of the query, so a rewrite cannot drop anything the user typed there).
 * parse(apply(parse(apply(x)))) is a fixpoint — the Params tab can feed its
 * edits back through the URL without drifting.
 */
export function applyUrlQuery(base: string, rows: KeyValue[]): string {
  const cleanBase = base.includes('#') ? base.slice(0, base.indexOf('#')) : base;
  const hash = base.includes('#') ? base.slice(base.indexOf('#')) : '';
  const enabled = rows.filter((row) => row.enabled && row.key !== '');
  const query = enabled.map((row) => `${encodeURIComponent(row.key)}=${encodeURIComponent(row.value)}`).join('&');
  return query ? `${cleanBase}?${query}${hash}` : `${cleanBase}${hash}`;
}

/** The request body as it will go on the wire, or null when there is none. */
export function resolveHttpBody(state: HttpState): { text: string; contentType: string | null } | null {
  switch (state.bodyType) {
    case 'json':
      return { text: state.bodyText, contentType: 'application/json' };
    case 'raw':
      return { text: state.bodyText, contentType: null };
    case 'form': {
      const rows = state.bodyForm.filter((row) => row.enabled && row.key !== '');
      const text = rows.map((row) => `${encodeURIComponent(row.key)}=${encodeURIComponent(row.value)}`).join('&');
      return { text, contentType: 'application/x-www-form-urlencoded' };
    }
    default:
      return null;
  }
}

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** Copyable cURL command that reproduces the request this tool sends
 * (redirect policy and timeout included), in sh syntax. */
export function buildCurl(state: HttpState): string {
  const parts = [`curl -X ${state.method || 'GET'}`];
  if (state.followRedirects) {
    parts.push('-L');
  }
  parts.push(`--max-time ${state.timeoutMs / 1000}`);
  const hasContentType = state.headers.some(
    (header) => header.enabled && header.key.trim().toLowerCase() === 'content-type',
  );
  for (const header of state.headers) {
    if (header.enabled && header.key) {
      parts.push(`-H ${shellQuote(`${header.key}: ${header.value}`)}`);
    }
  }
  const body = resolveHttpBody(state);
  if (body?.text) {
    if (body.contentType && !hasContentType) {
      parts.push(`-H ${shellQuote(`Content-Type: ${body.contentType}`)}`);
    }
    parts.push(`--data-raw ${shellQuote(body.text)}`);
  }
  parts.push(shellQuote(state.url));
  return parts.join(' ');
}

export type JsonParseResult = { ok: true; value: unknown } | { ok: false; error: string };

export function tryParseJson(text: string): JsonParseResult {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Pretty-print response bodies: JSON content types eagerly, otherwise sniff. */
export function prettyResponseBody(text: string, contentType: string | null): string {
  const looksJson = (contentType && /json/i.test(contentType)) || /^[\s]*[{[]/.test(text.slice(0, 16));
  if (looksJson) {
    const parsed = tryParseJson(text);
    if (parsed.ok) {
      return JSON.stringify(parsed.value, null, 2);
    }
  }
  return text;
}

/** Bodies above this are shown raw (and outside CodeMirror): parsing and
 * re-serializing tens of megabytes of JSON in the render path freezes the UI,
 * and a 20 MB capture would freeze it twice. */
export const INLINE_BODY_LIMIT = 1_000_000;

/** The response body exactly as the response pane should render it. */
export function inlineResponseBody(raw: string, contentType: string | null): string {
  return raw.length > INLINE_BODY_LIMIT ? raw : prettyResponseBody(raw, contentType);
}

export function formatBytes(size: number): string {
  if (size < 1024) {
    return `${size} B`;
  }
  if (size < 1024 * 1024) {
    return `${(size / 1024).toFixed(1)} KB`;
  }
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatMillis(ms: number): string {
  if (ms < 1000) {
    return `${ms} ms`;
  }
  return `${(ms / 1000).toFixed(2)} s`;
}

// ---- persistence guards (usePersistentState validators) ----

function isKeyValueRow(value: unknown): value is KeyValue {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const row = value as Partial<KeyValue>;
  return typeof row.key === 'string' && typeof row.value === 'string' && typeof row.enabled === 'boolean';
}

export function isHttpState(value: unknown): value is HttpState {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const state = value as Partial<HttpState>;
  return (
    typeof state.method === 'string' &&
    HTTP_METHODS.includes(state.method) &&
    typeof state.url === 'string' &&
    typeof state.bodyType === 'string' &&
    ['none', 'json', 'form', 'raw'].includes(state.bodyType) &&
    typeof state.bodyText === 'string' &&
    Array.isArray(state.headers) &&
    state.headers.every(isKeyValueRow) &&
    Array.isArray(state.bodyForm) &&
    state.bodyForm.every(isKeyValueRow) &&
    typeof state.timeoutMs === 'number' &&
    Number.isFinite(state.timeoutMs) &&
    typeof state.followRedirects === 'boolean'
  );
}

export function isHistoryEntry<T>(isState: (state: unknown) => boolean): (value: unknown) => value is T[] {
  return (value: unknown): value is T[] => Array.isArray(value) && value.every((entry) => isEntryShape(entry, isState));
}

function isEntryShape(entry: unknown, isState: (state: unknown) => boolean): boolean {
  if (typeof entry !== 'object' || entry === null) {
    return false;
  }
  const candidate = entry as { id?: unknown; label?: unknown; state?: unknown };
  return typeof candidate.id === 'number' && typeof candidate.label === 'string' && isState(candidate.state);
}

// ---- request/response split (percent width of the request pane) ----

export const SPLIT_MIN = 25;
export const SPLIT_MAX = 75;
export const SPLIT_DEFAULT = 45;

export function clampSplit(value: number): number {
  return Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, value));
}

export function isSplitRatio(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= SPLIT_MIN && value <= SPLIT_MAX;
}
