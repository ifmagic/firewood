import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { message } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorView } from '@codemirror/view';
// @ts-expect-error node types are deliberately absent from tsconfig.app.json (browser app). vitest runs this file under Node, so the import resolves at runtime; if node types are ever added, remove this line.
import { readFileSync } from 'node:fs';
import i18n from '../../i18n';
import ApiDebug from './index';
import styles from './ApiDebug.module.css';
import { DEFAULT_HTTP_STATE } from './utils';
import '../../i18n';

// The raw stylesheet text: vitest injects antd's cssinjs styles but not
// CSS-module sheets, so cascade conflicts in our own CSS must be guarded
// statically. (?raw and new URL(..., import.meta.url) are rewritten by
// vite's transform here — read via import.meta.dirname instead.)
const cssRaw = readFileSync(`${(import.meta as { dirname?: string }).dirname}/ApiDebug.module.css`, 'utf8');

// The page talks to Tauri commands (http_request) and to the file dialogs
// (save / writeFile) — none exist in jsdom. invoke is a plain vi.fn(); tests
// assert on its arguments, never its (undefined) result.
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', () => ({ writeFile: vi.fn() }));

// React 19 requires this flag for act(); without it act still works but warns on every call.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// antd Tabs / Segmented internals depend on ResizeObserver, which jsdom does not implement.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver !== 'function') {
  (globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverStub;
}

// jsdom's Range lacks getClientRects/getBoundingClientRect; CodeMirror needs it.
if (typeof Range.prototype.getClientRects !== 'function') {
  Range.prototype.getClientRects = function () {
    return [new DOMRect(0, 0, 7, 14)] as unknown as DOMRectList;
  };
}

const t = (key: string) => i18n.t(key);

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<ApiDebug />);
  });
}

async function flush(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

/** Wait for an antd message notice containing the given text. antd messages
 * live in their own portal on document.body and outlive the page unmount,
 * so tests must match on content, not just notice presence. */
async function pollNotice(text: string, deadline = 3000): Promise<boolean> {
  const end = Date.now() + deadline;
  while (Date.now() < end) {
    const notices = [...document.querySelectorAll('.ant-message-notice')];
    if (notices.some((el) => el.textContent?.includes(text))) return true;
    await flush(20);
  }
  return false;
}

async function pollEditor(selector: string, deadline = 3000): Promise<number> {
  const end = Date.now() + deadline;
  while (Date.now() < end) {
    const found = document.querySelectorAll(selector).length;
    if (found > 0) return found;
    await flush(20);
  }
  return document.querySelectorAll(selector).length;
}

/** Type into the URL bar the way a user would (native setter + input event). */
function setUrlInput(value: string) {
  setInputByLabel(t('apiDebug.url'), value);
}

function setInputByLabel(label: string, value: string) {
  // Visited tab panes stay in the DOM, and Params/Headers/Form all render the
  // same row labels — scope to the active pane first.
  const input = (document.querySelector(`.ant-tabs-content-active input[aria-label="${label}"]`) ??
    document.querySelector(`input[aria-label="${label}"]`)) as HTMLInputElement | null;
  expect(input, `input "${label}"`).toBeTruthy();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input!, value);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** Click an antd Segmented option by its visible label. HTMLElement.click()
 * runs the input's activation behavior, which dispatchEvent() does not —
 * without it the radio never checks and onChange never fires. */
async function clickSegmented(label: string) {
  const item = [...document.querySelectorAll('.ant-segmented-item')].find((el) => el.textContent?.includes(label));
  expect(item, `segmented option "${label}"`).toBeTruthy();
  await act(async () => {
    (item!.querySelector('input') as HTMLElement).click();
  });
}

/** Click an antd Tabs tab by its visible label (counts may trail the text). */
async function clickTab(label: string) {
  const tab = [...document.querySelectorAll('.ant-tabs-tab')].find((el) => el.textContent?.includes(label));
  expect(tab, `tab "${label}"`).toBeTruthy();
  await act(async () => {
    (tab as HTMLElement).click();
  });
}

function clickButtonByLabel(label: string) {
  const button = [...document.querySelectorAll('button')].find((el) => el.textContent === label);
  expect(button, `button "${label}"`).toBeTruthy();
  act(() => {
    (button as HTMLElement).click();
  });
}

/** The current URL state persisted by usePersistentState (bare JSON value). */
function persistedHttpState(): Record<string, unknown> {
  return JSON.parse(localStorage.getItem('tool:api-debug:http') ?? '{}') as Record<string, unknown>;
}

async function invokeMock() {
  const { invoke } = await import('@tauri-apps/api/core');
  return vi.mocked(invoke);
}

beforeEach(async () => {
  localStorage.clear();
  (await invokeMock()).mockReset();
});

afterEach(async () => {
  act(() => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
  // Clear antd static messages between tests. The portals live on body in
  // their own React root — removing their DOM nodes here would leave the
  // message holder rendering into a detached node, killing every later
  // notice in the same file. destroy() keeps the container reusable.
  const hadNotices = document.querySelector('.ant-message-notice') !== null;
  void message.destroy();
  // The message portals are their own React roots, so destroy() commits
  // (notices leave with a ~300ms motion). React schedules that passive-effect
  // flush on a later macrotask reading window.event; let it finish inside the
  // live jsdom env, otherwise vitest reports an unhandled "window is not
  // defined" after teardown.
  await flush(hadNotices ? 400 : 30);
});

describe('ApiDebug page smoke', () => {
  it('renders the request bar, panes and the draggable separator', async () => {
    await mount();

    // Request bar: one full-width row — method select (colored per verb), URL
    // input taking all remaining space, Send, then the quiet actions.
    expect(document.querySelector(`.${styles.requestBar}`)).toBeTruthy();
    expect(document.querySelector(`.${styles.methodGet}`)).toBeTruthy();
    expect(document.querySelector(`input[aria-label="${t('apiDebug.url')}"]`)).toBeTruthy();
    // cURL is icon-only and must carry its aria-label (icon-button rule).
    expect(document.querySelector(`button[aria-label="${t('apiDebug.copyCurl')}"]`)).toBeTruthy();
    // The primary action is the trailing-most control of the bar (HIG
    // Toolbars › Actions: one prominent action, on the trailing side).
    const barButtons = [...document.querySelectorAll(`.${styles.requestBar} button`)];
    expect(barButtons[barButtons.length - 1].textContent).toContain(t('apiDebug.send'));
    clickButtonByLabel(t('apiDebug.send'));

    // The four Insomnia request tabs (labels may carry count badges).
    for (const key of ['tabParams', 'tabHeaders', 'tabBody', 'tabSettings']) {
      expect(document.querySelector('.ant-tabs-nav-list')?.textContent).toContain(t(`apiDebug.${key}`));
    }

    // Left/right layout: a vertical separator sits between the two panes.
    const separator = document.querySelector('[role="separator"]');
    expect(separator?.getAttribute('aria-orientation')).toBe('vertical');

    // Response pane starts in its empty state.
    expect(document.body.textContent).toContain(t('apiDebug.emptyHint'));
  });

  it('bounds the antd 6 tabs height chain so bodies can actually scroll', async () => {
    await mount();

    // antd 6 DOM: .ant-tabs-body-holder > .ant-tabs-body > .ant-tabs-content >
    // pane children. Pin the exact chain — a missing unbounded level is how
    // the "response body cannot scroll" regression happened.
    const holder = document.querySelector('.fw-tool-editorShell .ant-tabs-body-holder');
    expect(holder).toBeTruthy();
    const body = holder?.firstElementChild ?? null;
    expect(body?.classList.contains('ant-tabs-body')).toBe(true);
    const content = body?.firstElementChild ?? null;
    expect(content?.classList.contains('ant-tabs-content')).toBe(true);

    // Response pane tabs render the same chain once a reply is shown; the
    // request pane's is present from the start.
    expect(document.querySelectorAll('.ant-tabs-body-holder').length).toBeGreaterThanOrEqual(1);
  });

  it('keeps inactive tab panes hidden — one pane may never hog the page', async () => {
    await mount();
    // Visit Body (its pane mounts), then leave it for Headers.
    await clickTab(t('apiDebug.tabBody'));
    await clickTab(t('apiDebug.tabHeaders'));

    const panes = [...document.querySelectorAll('.fw-tool-editorShell .ant-tabs-body > .ant-tabs-content')];
    // Params, Body (visited) + Headers (active) all exist now.
    expect(panes.length).toBe(3);
    // Exactly the Headers pane is showing; the other two carry antd's
    // .ant-tabs-content-hidden and compute to display:none. (vitest injects
    // antd's cssinjs styles but not CSS-module sheets, so this half proves we
    // did not fight antd's hidden mechanism from the DOM side; the cascade
    // half is pinned statically below.)
    const visible = panes.filter((pane) => !pane.classList.contains('ant-tabs-content-hidden'));
    expect(visible.length).toBe(1);
    // It is the Headers pane: its kv editor renders inputs (placeholders are
    // attributes, invisible to textContent).
    expect(visible[0].querySelectorAll('input').length).toBeGreaterThan(0);
    for (const pane of panes) {
      const el = pane as HTMLElement;
      if (el.classList.contains('ant-tabs-content-hidden')) {
        expect(getComputedStyle(el).display, `pane ${el.className}`).toBe('none');
      }
    }
  });

  it('module CSS never unhides antd tab panes (display on bare .ant-tabs-content)', () => {
    // antd hides inactive panes via `.ant-tabs-content-hidden { display:
    // none }`. A `display` declaration in a rule targeting bare
    // .ant-tabs-content outranks it and stacks every visited pane — the
    // "Body pane hogs the page, other tabs look dead" regression. Only the
    // -active variant may set display.
    const rules = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]+\{[^}]*\}/g) ?? [];
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      const selector = rule.slice(0, rule.indexOf('{'));
      if (/ant-tabs-content(?!-active|-hidden)/.test(selector)) {
        expect(rule, `rule for ${selector.trim()}`).not.toMatch(/display\s*:/);
      }
    }
  });

  it('module CSS bounds every tabs-chain level (blank-pane guard)', () => {
    // antd 6 styles NONE of its tabs wrappers as flex containers —
    // body-holder and body are plain blocks. Every chain level therefore
    // needs display:flex column + flex:1 + min-height:0 from this file; one
    // block-level link makes the level below (flex-basis:0) collapse in an
    // auto-height parent and the panes render blank ("Params/Headers are
    // empty" regression).
    const rules = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]+\{[^}]*\}/g) ?? [];
    const level = (pattern: RegExp) =>
      rules.filter((rule: string) => pattern.test(rule.slice(0, rule.indexOf('{')))).join('\n');
    const chain: [string, RegExp][] = [
      ['ant-tabs-body-holder', /ant-tabs-body-holder/],
      ['ant-tabs-body', /ant-tabs-body(?!-)/],
      ['ant-tabs-content-active', /ant-tabs-content-active/],
    ];
    for (const [name, pattern] of chain) {
      const decls = level(pattern);
      expect(decls, `no rules for ${name}`).not.toBe('');
      expect(decls, `${name} must be a flex container`).toMatch(/display\s*:\s*flex/);
      expect(decls, `${name} must grow into its parent`).toMatch(/flex\s*:\s*1/);
      expect(decls, `${name} must bound its height`).toMatch(/min-height\s*:\s*0/);
      expect(decls, `${name} must stack children`).toMatch(/flex-direction\s*:\s*column/);
    }
  });

  it('shows header counts on the tabs as they are configured', async () => {
    await mount();

    // Type a URL with two query params — the Params tab grows a "2" count pill.
    setUrlInput('https://api.example.com/v1?a=1&b=2');
    const paramsTab = [...document.querySelectorAll('.ant-tabs-tab')].find((el) =>
      el.textContent?.includes(t('apiDebug.tabParams')),
    );
    expect(paramsTab?.textContent).toContain(t('apiDebug.tabParams'));
    expect(paramsTab?.textContent).toContain('2');
    // The count renders as a pill, not plain text.
    expect(paramsTab?.querySelector(`.${styles.tabCount}`)?.textContent).toBe('2');

    // Add one enabled header — Headers gets a "1" pill.
    await clickTab(t('apiDebug.tabHeaders'));
    // antd 6 panes are .ant-tabs-content with -active/-hidden state classes.
    const firstKeyInput = document.querySelector('.ant-tabs-content-active input') as HTMLInputElement | null;
    expect(firstKeyInput).toBeTruthy();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(firstKeyInput!, 'Accept');
      firstKeyInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const headersTab = [...document.querySelectorAll('.ant-tabs-tab')].find((el) =>
      el.textContent?.includes(t('apiDebug.tabHeaders')),
    );
    expect(headersTab?.querySelector(`.${styles.tabCount}`)?.textContent).toBe('1');
  });

  it('warns instead of invoking when the URL is empty', async () => {
    await mount();
    clickButtonByLabel(t('apiDebug.send'));
    expect(await pollNotice(t('apiDebug.urlRequired'))).toBe(true);
    expect((await invokeMock()).mock.calls).toHaveLength(0);
  });

  it('rejects malformed URLs and non-http(s) schemes before invoking', async () => {
    await mount();

    setUrlInput('not a url');
    clickButtonByLabel(t('apiDebug.send'));
    expect(await pollNotice(t('apiDebug.urlInvalid'))).toBe(true);

    setUrlInput('ftp://example.com/file');
    clickButtonByLabel(t('apiDebug.send'));
    expect(await pollNotice(t('apiDebug.urlSchemeInvalid'))).toBe(true);

    expect((await invokeMock()).mock.calls).toHaveLength(0);
  });

  it('sends via Cmd+Enter from the URL bar', async () => {
    await mount();
    setUrlInput('http://127.0.0.1:1/ping');
    const shell = document.querySelector('.fw-tool-stack');
    expect(shell).toBeTruthy();
    act(() => {
      shell!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    // Let the async command promise AND its trailing React work settle before
    // the test unmounts, otherwise the scheduler task outlives the jsdom env.
    await flush(0);
    const mock = await invokeMock();
    expect(mock).toHaveBeenCalledWith('http_request', expect.anything());
    expect(mock.mock.calls[0][0]).toBe('http_request');
  });

  it('sends the composed request spec to the backend', async () => {
    await mount();
    setUrlInput('https://api.example.com/v1?a=1');
    await clickTab(t('apiDebug.tabHeaders'));
    setInputByLabel(`${t('apiDebug.headerKeyPlaceholder')} 1`, 'Accept');
    setInputByLabel(`${t('apiDebug.headerValuePlaceholder')} 1`, 'application/json');
    clickButtonByLabel(t('apiDebug.send'));
    await flush(0);

    // Enabled, non-empty rows only; the trailing add-row is filtered out.
    expect(await invokeMock()).toHaveBeenCalledWith('http_request', {
      spec: {
        method: 'GET',
        url: 'https://api.example.com/v1?a=1',
        headers: [{ name: 'Accept', value: 'application/json' }],
        body: null,
        bodyContentType: null,
        timeoutMs: 30_000,
        followRedirects: true,
      },
    });
  });

  it('shows the effective request headers and copies one on double-click', async () => {
    const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
    Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
    (await invokeMock()).mockResolvedValue({
      status: 200,
      reason: 'OK',
      headers: [{ name: 'content-type', value: 'application/json' }],
      // The backend reports the built request map plus the wire headers hyper
      // appends (Host / Content-Length); the auto Content-Type must be there.
      requestHeaders: [
        { name: 'accept', value: 'application/vnd.api+json' },
        { name: 'content-type', value: 'application/json' },
        { name: 'content-length', value: '11' },
        { name: 'host', value: 'api.example.com' },
      ],
      bodyText: '{"ok":true}',
      bodyBase64: null,
      size: 11,
      truncated: false,
      timeMs: 42,
      finalUrl: 'https://api.example.com/v1',
      contentType: 'application/json',
    });

    await mount();
    setUrlInput('https://api.example.com/v1');
    clickButtonByLabel(t('apiDebug.send'));
    await flush(0);

    const tab = [...document.querySelectorAll('.ant-tabs-tab')].find((el) =>
      el.textContent?.includes(t('apiDebug.requestHeaders')),
    ) as HTMLElement | undefined;
    expect(tab, 'request headers tab').toBeTruthy();
    act(() => {
      tab!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush(0);

    // Only the value is copied (no `Name: ` prefix); the auto-added header is
    // present too.
    const autoRow = document.querySelector(
      `.${styles.plainRow}[aria-label^="content-type: application/json"]`,
    ) as HTMLElement;
    expect(autoRow, 'auto content-type row').toBeTruthy();
    act(() => {
      autoRow.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await flush(0);
    expect(clipboard.writeText).toHaveBeenCalledWith('application/json');

    // Keyboard path for the same action (rows are focusable buttons).
    const userRow = document.querySelector(
      `.${styles.plainRow}[aria-label^="accept: application/vnd.api+json"]`,
    ) as HTMLElement;
    act(() => {
      userRow.focus();
      userRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await flush(0);
    expect(clipboard.writeText).toHaveBeenCalledWith('application/vnd.api+json');
  });

  it('mounts the body editor when switching Body to JSON, formats and persists', async () => {
    await mount();
    await clickTab(t('apiDebug.tabBody'));
    // Default bodyType is 'none' — hint, no editor.
    expect(document.querySelector('.ant-tabs-content .fw-cm-host .cm-editor')).toBeNull();

    await clickSegmented(t('apiDebug.bodyJson'));
    const editors = await pollEditor('.ant-tabs-content .fw-cm-host .cm-editor');
    expect(editors).toBe(1);

    // Typing into the editor flows back into the persisted state object.
    const el = document.querySelector('.ant-tabs-content .fw-cm-host .cm-editor') as HTMLElement;
    const view = EditorView.findFromDOM(el);
    expect(view).toBeTruthy();
    act(() => {
      view!.dispatch({ changes: { from: 0, to: view!.state.doc.length, insert: '{"a":1}' } });
    });
    expect(persistedHttpState().bodyText).toBe('{"a":1}');

    // The Format JSON action pretty-prints the body.
    clickButtonByLabel(t('apiDebug.formatJson'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(persistedHttpState().bodyText).toBe('{\n  "a": 1\n}');
  });

  it('keeps an add-row available no matter what gets deleted (headers)', async () => {
    await mount();
    await clickTab(t('apiDebug.tabHeaders'));
    // Text inputs only — the checkboxes are inputs too and must not count.
    const textInputs = () =>
      [...document.querySelectorAll('.ant-tabs-content-active input:not([type="checkbox"])')] as HTMLInputElement[];
    const removeLabel = t('apiDebug.removeRow');
    // Scope to the active pane: hidden panes (Params) stay in the DOM and
    // their delete buttons carry the same generated labels.
    const deleteButtons = () =>
      [...document.querySelectorAll(`.ant-tabs-content-active button[aria-label^="${removeLabel}"]`)] as HTMLElement[];
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    const typeInto = (input: HTMLInputElement, value: string) =>
      act(() => {
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });

    // One empty add-row to start (key + value inputs).
    expect(textInputs()).toHaveLength(2);

    // Fill it — a fresh add-row spawns below.
    typeInto(textInputs()[0], 'Accept');
    expect(textInputs()).toHaveLength(4);

    // Delete the filled row: an empty add-row must remain.
    act(() => {
      deleteButtons()[0].click();
    });
    expect(textInputs()).toHaveLength(2);
    expect(textInputs()[0].value).toBe('');

    // Deleting the add-row itself cannot strand the table — it comes back.
    act(() => {
      deleteButtons()[0].click();
    });
    expect(textInputs()).toHaveLength(2);
    expect(textInputs()[0].value).toBe('');

    // And adding still works afterwards.
    typeInto(textInputs()[0], 'Token');
    expect(textInputs()).toHaveLength(4);

    // The stranding case the old code missed: with filled rows present,
    // deleting the trailing add-row itself must still leave an add-row
    // (filter alone would return [Token] with no way back in). The render
    // normalization masks this in the DOM, so pin the persisted state —
    // deletes must never save a stranded table either.
    typeInto(textInputs()[2], 'X');
    expect(textInputs()).toHaveLength(6);
    act(() => {
      deleteButtons()[2].click();
    });
    expect(textInputs()).toHaveLength(6);
    expect(textInputs()[4].value).toBe('');
    expect(textInputs()[5].value).toBe('');
    const persistedHeaders = (
      JSON.parse(localStorage.getItem('tool:api-debug:http') ?? '{}') as {
        headers: { key: string; value: string }[];
      }
    ).headers;
    expect(persistedHeaders[persistedHeaders.length - 1]).toEqual({ key: '', value: '', enabled: true });
  });

  it('renders an add-row even for a stranded persisted state', async () => {
    // localStorage can hold a table with no trailing empty row (saved by a
    // version without the invariant) — the page must repair it on mount.
    localStorage.setItem(
      'tool:api-debug:http',
      JSON.stringify({
        ...DEFAULT_HTTP_STATE,
        headers: [{ key: 'Accept', value: 'application/json', enabled: true }],
      }),
    );
    await mount();
    await clickTab(t('apiDebug.tabHeaders'));
    const textInputs = () =>
      [...document.querySelectorAll('.ant-tabs-content-active input:not([type="checkbox"])')] as HTMLInputElement[];
    // Accept row + the repaired add-row.
    expect(textInputs()).toHaveLength(4);
    expect(textInputs()[2].value).toBe('');
  });

  it('keeps only the 20 newest stored history entries', async () => {
    // A stored list may be oversized or unordered (older versions, hand
    // edits); the page trims it to the newest MAX_HISTORY by send time.
    const stored = Array.from({ length: 25 }, (_, index) => ({
      id: index + 1,
      label: `GET https://api.example.com/${index + 1}`,
      state: DEFAULT_HTTP_STATE,
    }));
    localStorage.setItem('tool:api-debug:history', JSON.stringify([...stored].reverse()));
    await mount();
    await flush(0);

    const persisted = JSON.parse(localStorage.getItem('tool:api-debug:history') ?? '[]') as { id: number }[];
    expect(persisted).toHaveLength(20);
    expect(persisted[0].id).toBe(25);
    expect(persisted[persisted.length - 1].id).toBe(6);
  });

  it('resizes the panes with the keyboard on the separator', async () => {
    await mount();
    const separator = document.querySelector('[role="separator"]') as HTMLDivElement;
    expect(separator).toBeTruthy();
    // A focusable separator is a range: it must expose its value to AT.
    expect(separator.getAttribute('aria-valuenow')).toBe('45');
    expect(separator.getAttribute('aria-valuemin')).toBe('25');
    expect(separator.getAttribute('aria-valuemax')).toBe('75');
    expect(JSON.parse(localStorage.getItem('tool:api-debug:split') ?? 'null')).toBe(45);

    act(() => {
      separator.focus();
      separator.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
    expect(JSON.parse(localStorage.getItem('tool:api-debug:split') ?? 'null')).toBe(47);
    expect(separator.getAttribute('aria-valuenow')).toBe('47');

    // Shift + arrow takes a larger step, matching the other resizable panes.
    act(() => {
      separator.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(JSON.parse(localStorage.getItem('tool:api-debug:split') ?? 'null')).toBe(52);

    act(() => {
      separator.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    });
    expect(JSON.parse(localStorage.getItem('tool:api-debug:split') ?? 'null')).toBe(50);
  });
});
