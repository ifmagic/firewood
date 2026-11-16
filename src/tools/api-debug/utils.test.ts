import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HTTP_STATE,
  applyUrlQuery,
  buildCurl,
  clampSplit,
  formatBytes,
  formatMillis,
  INLINE_BODY_LIMIT,
  inlineResponseBody,
  isHistoryEntry,
  isHttpState,
  isSplitRatio,
  MAX_HISTORY,
  normalizeHistory,
  prettyResponseBody,
  recordHistoryEntry,
  resolveHttpBody,
  splitUrlQuery,
  tryParseJson,
  withTrailingEmpty,
} from './utils';

describe('splitUrlQuery / applyUrlQuery', () => {
  it('leaves URLs without a query untouched', () => {
    expect(splitUrlQuery('https://api.example.com/v1')).toEqual({
      base: 'https://api.example.com/v1',
      rows: [],
    });
    expect(splitUrlQuery('https://api.example.com/v1#frag')).toEqual({
      base: 'https://api.example.com/v1#frag',
      rows: [],
    });
  });

  it('parses the query and preserves the fragment in the base', () => {
    const { base, rows } = splitUrlQuery('https://api.example.com/v1?a=1&b=two%20words&flag#hash');
    expect(base).toBe('https://api.example.com/v1#hash');
    expect(rows).toEqual([
      { key: 'a', value: '1', enabled: true },
      { key: 'b', value: 'two words', enabled: true },
      { key: 'flag', value: '', enabled: true },
    ]);
  });

  it('treats a question mark inside the fragment as fragment content', () => {
    const { base, rows } = splitUrlQuery('https://api.example.com/v1#frag?not=query');
    expect(base).toBe('https://api.example.com/v1#frag?not=query');
    expect(rows).toEqual([]);
  });

  it('keeps duplicate keys in order', () => {
    const { rows } = splitUrlQuery('x?tag=a&tag=b');
    expect(rows.map((row) => row.value)).toEqual(['a', 'b']);
  });

  it('rebuilds enabled non-empty rows and drops the rest', () => {
    const next = applyUrlQuery('https://api.example.com/v1#hash', [
      { key: 'a', value: '1', enabled: true },
      { key: 'off', value: '2', enabled: false },
      { key: '', value: 'ignored', enabled: true },
      { key: 'b', value: 'x y', enabled: true },
    ]);
    expect(next).toBe('https://api.example.com/v1?a=1&b=x%20y#hash');
  });

  it('is a fixpoint: parse(apply(parse(x))) never drifts', () => {
    const url = 'https://api.example.com/v1?q=%E4%B8%AD&n=2#frag';
    const once = applyUrlQuery(splitUrlQuery(url).base, splitUrlQuery(url).rows);
    const twice = applyUrlQuery(splitUrlQuery(once).base, splitUrlQuery(once).rows);
    expect(twice).toBe(once);
  });

  it('encodes values with url-unsafe characters', () => {
    expect(applyUrlQuery('https://x.com/p', [{ key: 'q', value: 'a&b=c d', enabled: true }])).toBe(
      'https://x.com/p?q=a%26b%3Dc%20d',
    );
  });
});

describe('resolveHttpBody / buildCurl', () => {
  it('returns null for none bodies', () => {
    expect(resolveHttpBody({ ...DEFAULT_HTTP_STATE, bodyType: 'none' })).toBeNull();
  });

  it('maps json and raw bodies to their content types', () => {
    expect(resolveHttpBody({ ...DEFAULT_HTTP_STATE, bodyType: 'json', bodyText: '{"a":1}' })).toEqual({
      text: '{"a":1}',
      contentType: 'application/json',
    });
    expect(resolveHttpBody({ ...DEFAULT_HTTP_STATE, bodyType: 'raw', bodyText: 'hello' })).toEqual({
      text: 'hello',
      contentType: null,
    });
  });

  it('form-encodes enabled rows', () => {
    const body = resolveHttpBody({
      ...DEFAULT_HTTP_STATE,
      bodyType: 'form',
      bodyForm: [
        { key: 'a', value: '1', enabled: true },
        { key: 'b', value: 'x y', enabled: false },
        { key: '', value: 'z', enabled: true },
      ],
    });
    expect(body).toEqual({ text: 'a=1', contentType: 'application/x-www-form-urlencoded' });
  });

  it('builds a GET command with headers', () => {
    const curl = buildCurl({
      ...DEFAULT_HTTP_STATE,
      url: 'https://api.example.com/v1?a=1',
      headers: [{ key: 'Accept', value: 'application/json', enabled: true }],
    });
    expect(curl).toBe("curl -X GET -L --max-time 30 -H 'Accept: application/json' 'https://api.example.com/v1?a=1'");
  });

  it('leaves -L out when redirects are off and mirrors the timeout', () => {
    const curl = buildCurl({
      ...DEFAULT_HTTP_STATE,
      url: 'https://api.example.com/v1',
      followRedirects: false,
      timeoutMs: 1500,
    });
    expect(curl).toBe("curl -X GET --max-time 1.5 'https://api.example.com/v1'");
  });

  it('never emits a second Content-Type when the user set one', () => {
    const curl = buildCurl({
      ...DEFAULT_HTTP_STATE,
      method: 'POST',
      url: 'https://api.example.com/v1',
      headers: [{ key: 'content-type', value: 'application/vnd.api+json', enabled: true }],
      bodyType: 'json',
      bodyText: '{"a":1}',
    });
    expect(curl).toBe(
      `curl -X POST -L --max-time 30 -H 'content-type: application/vnd.api+json' --data-raw '{"a":1}' 'https://api.example.com/v1'`,
    );
  });

  it('builds a POST command and shell-escapes quotes', () => {
    const curl = buildCurl({
      ...DEFAULT_HTTP_STATE,
      method: 'POST',
      url: "https://api.example.com/it's",
      bodyType: 'json',
      bodyText: '{"msg": "it\'s fine"}',
    });
    expect(curl).toBe(
      `curl -X POST -L --max-time 30 -H 'Content-Type: application/json' --data-raw '{"msg": "it'\\''s fine"}' 'https://api.example.com/it'\\''s'`,
    );
  });
});

describe('json parsing', () => {
  it('reports JSON parse failures with the message', () => {
    expect(tryParseJson('{"a":}').ok).toBe(false);
    expect(tryParseJson('[1, 2]')).toEqual({ ok: true, value: [1, 2] });
  });
});

describe('formatting', () => {
  it('formats sizes and durations', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.00 MB');
    expect(formatMillis(950)).toBe('950 ms');
    expect(formatMillis(1750)).toBe('1.75 s');
  });

  it('pretty-prints JSON bodies and passes others through', () => {
    expect(prettyResponseBody('{"a":1}', 'application/json')).toBe('{\n  "a": 1\n}');
    expect(prettyResponseBody('{"a":1}', null)).toBe('{\n  "a": 1\n}');
    expect(prettyResponseBody('<html></html>', 'text/html')).toBe('<html></html>');
    expect(prettyResponseBody('{"broken"', 'application/json')).toBe('{"broken"');
  });

  it('never re-serializes a body above the inline limit', () => {
    // JSON.parse + stringify over tens of MB in the render path would stall
    // the UI; oversize captures render exactly as received.
    const huge = `[${'1,'.repeat(INLINE_BODY_LIMIT / 2)}1]`;
    expect(huge.length).toBeGreaterThan(INLINE_BODY_LIMIT);
    expect(inlineResponseBody(huge, 'application/json')).toBe(huge);
    expect(inlineResponseBody('{"a":1}', 'application/json')).toBe('{\n  "a": 1\n}');
  });
});

describe('persistence guards', () => {
  it('accepts real state and rejects garbage', () => {
    expect(isHttpState(DEFAULT_HTTP_STATE)).toBe(true);
    expect(isHttpState({ url: 1 })).toBe(false);
    expect(isHttpState('x')).toBe(false);
    // Nested rows are part of the shape: a legacy/edited value must not reach
    // the row editor as a non-row.
    expect(isHttpState({ ...DEFAULT_HTTP_STATE, headers: [{ key: 'A', value: '1' }] })).toBe(false);
    expect(isHttpState({ ...DEFAULT_HTTP_STATE, headers: [{ key: 'A', value: '1', enabled: 'yes' }] })).toBe(false);
    expect(isHttpState({ ...DEFAULT_HTTP_STATE, bodyForm: [null] })).toBe(false);
    // An unknown verb would leave the method Select blank.
    expect(isHttpState({ ...DEFAULT_HTTP_STATE, method: 'TRACE' })).toBe(false);
    expect(isHttpState({ ...DEFAULT_HTTP_STATE, timeoutMs: Number.NaN })).toBe(false);
    expect(isHistoryEntry(isHttpState)([{ id: 1, label: 'GET', state: DEFAULT_HTTP_STATE }])).toBe(true);
    expect(isHistoryEntry(isHttpState)([{ id: 1, label: 'GET', state: null }])).toBe(false);
    expect(isHistoryEntry(isHttpState)([])).toBe(true);
  });
});

describe('history (newest 20, older ones evicted)', () => {
  const entry = (id: number, label = `GET https://x/${id}`) => ({ id, label, state: DEFAULT_HTTP_STATE });

  it('prepends the new request and moves a repeated one to the top', () => {
    const first = recordHistoryEntry([], entry(1));
    expect(first.map((item) => item.id)).toEqual([1]);

    // Same method + URL resent later: one entry survives (the newer state),
    // and it is the newest-first head.
    const repeated = recordHistoryEntry([...first, entry(2)], entry(3, entry(1).label));
    expect(repeated.map((item) => item.id)).toEqual([3, 2]);
    expect(repeated).toHaveLength(2);
  });

  it('caps at MAX_HISTORY and evicts the oldest by send time', () => {
    let history: ReturnType<typeof entry>[] = [];
    for (let id = 1; id <= MAX_HISTORY + 5; id += 1) {
      history = recordHistoryEntry(history, entry(id));
    }
    expect(history).toHaveLength(MAX_HISTORY);
    // Newest first; ids 1–5 (the oldest) are gone.
    expect(history[0].id).toBe(MAX_HISTORY + 5);
    expect(history[history.length - 1].id).toBe(6);
  });

  it('repairs a stored list: sorts by time, de-duplicates, then caps', () => {
    const stored = [entry(3), entry(1), entry(2), entry(3), entry(1)];
    expect(normalizeHistory(stored).map((item) => item.id)).toEqual([3, 2, 1]);
    // Does not mutate the input array.
    expect(stored.map((item) => item.id)).toEqual([3, 1, 2, 3, 1]);

    const oversized = Array.from({ length: MAX_HISTORY + 10 }, (_, index) => entry(index + 1));
    const repaired = normalizeHistory(oversized);
    expect(repaired).toHaveLength(MAX_HISTORY);
    expect(repaired[0].id).toBe(MAX_HISTORY + 10);
  });
});

describe('request/response split ratio', () => {
  it('clamps into the 25–75 window from both sides', () => {
    expect(clampSplit(45)).toBe(45);
    expect(clampSplit(10)).toBe(25);
    expect(clampSplit(0)).toBe(25);
    expect(clampSplit(90)).toBe(75);
  });

  it('guards persisted values', () => {
    expect(isSplitRatio(45)).toBe(true);
    expect(isSplitRatio(25)).toBe(true);
    expect(isSplitRatio(75)).toBe(true);
    expect(isSplitRatio(10)).toBe(false);
    expect(isSplitRatio(80)).toBe(false);
    expect(isSplitRatio('45')).toBe(false);
    expect(isSplitRatio(Number.NaN)).toBe(false);
  });
});

describe('withTrailingEmpty (the add-row invariant)', () => {
  it('appends an empty add-row unless one is already trailing', () => {
    expect(withTrailingEmpty([])).toEqual([{ key: '', value: '', enabled: true }]);
    expect(withTrailingEmpty([{ key: 'A', value: '1', enabled: true }])).toEqual([
      { key: 'A', value: '1', enabled: true },
      { key: '', value: '', enabled: true },
    ]);
  });

  it('keeps a satisfied table untouched (same reference, no churn)', () => {
    const rows = [
      { key: 'A', value: '1', enabled: true },
      { key: '', value: '', enabled: true },
    ];
    expect(withTrailingEmpty(rows)).toBe(rows);
  });
});
