import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openUrl } from '@tauri-apps/plugin-opener';
import i18next from 'i18next';
import { clearAllFileSearchSessions } from '../../hooks/cmSearchPanel';
import Notepad from './index';
import '../../i18n';

// The preview opens links through the OS opener (plugin-opener); the editor's own
// Cmd/Ctrl+click URL opener shares the module, so one mock covers both.
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn(() => Promise.resolve()) }));

// jsdom ships no Clipboard API; the code-block copy button writes through it.
const clipboardWriteText = vi.fn(() => Promise.resolve());
Object.defineProperty(navigator, 'clipboard', {
  value: { writeText: clipboardWriteText },
  configurable: true,
  writable: true,
});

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

async function waitFor(cond: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!cond() && Date.now() < deadline) {
    await flush(20);
  }
  expect(cond(), 'timed out waiting for condition').toBe(true);
}

function seedTabs(...tabs: Array<{ name: string; content: string }>) {
  localStorage.setItem('tool:notepad:tabs', JSON.stringify(tabs.map((tab) => ({ id: tab.name, name: tab.name }))));
  localStorage.setItem('tool:notepad:active', JSON.stringify(tabs[0]?.name ?? ''));
  tabs.forEach((tab) => {
    localStorage.setItem(`tool:notepad:content:${tab.name}`, tab.content);
  });
}

function editorHost(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.fw-cm-host');
}

function previewButton(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>('.firewood-notepad-previewButton');
}

async function togglePreview() {
  const button = previewButton()!;
  expect(button, 'preview toggle button').toBeTruthy();
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  // The preview is a lazy chunk: the first toggle waits for the dynamic import.
  await waitFor(() => document.querySelector('.firewood-notepad-preview') !== null);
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

describe('Notepad Markdown preview (VS Code-style toggle)', () => {
  beforeEach(() => {
    localStorage.clear();
    // The find-panel session store is module-level; tests must reset it like localStorage.
    clearAllFileSearchSessions();
    vi.mocked(openUrl).mockClear();
    clipboardWriteText.mockClear();
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  it('toggles the editor for the rendered view and back', async () => {
    seedTabs({ name: 'Doc.md', content: '# Title\n\nHello **world**' });
    await mount();
    const host = editorHost()!;
    expect(host).toBeTruthy();
    expect(host.style.display).toBe('');
    expect(previewButton()!.getAttribute('aria-pressed')).toBe('false');

    await togglePreview();

    // The editor host stays mounted (the EditorView is parented to it for the tool's
    // lifetime) but is hidden; the rendered document takes over the stage.
    expect(host.style.display).toBe('none');
    expect(document.querySelector<HTMLElement>('.firewood-notepad-preview h1')?.textContent).toBe('Title');
    expect(document.querySelector<HTMLElement>('.firewood-notepad-preview strong')?.textContent).toBe('world');
    expect(previewButton()!.getAttribute('aria-pressed')).toBe('true');

    // Click again: back to the raw source, preview unmounted.
    await act(async () => {
      previewButton()!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await waitFor(() => document.querySelector('.firewood-notepad-preview') === null);
    expect(host.style.display).toBe('');
    expect(previewButton()!.getAttribute('aria-pressed')).toBe('false');
  });

  it('preview state is per-tab: raw tabs stay raw, preview returns per tab', async () => {
    seedTabs({ name: 'Doc.md', content: '# First Doc' }, { name: 'Plain.txt', content: 'plain text tab' });
    await mount();

    await togglePreview();
    expect(document.querySelector<HTMLElement>('.firewood-notepad-preview h1')?.textContent).toBe('First Doc');

    // Switching to a tab that never toggled shows the editor, not a preview.
    await switchTab('Plain.txt');
    const host = editorHost()!;
    expect(document.querySelector('.firewood-notepad-preview')).toBeNull();
    expect(host.style.display).toBe('');
    expect(previewButton()!.getAttribute('aria-pressed')).toBe('false');

    // Back on the previewed tab: its rendered view is restored.
    await switchTab('Doc.md');
    await waitFor(() => document.querySelector('.firewood-notepad-preview') !== null);
    expect(document.querySelector<HTMLElement>('.firewood-notepad-preview h1')?.textContent).toBe('First Doc');
    expect(editorHost()!.style.display).toBe('none');
  });

  it('renders GitHub-flavored Markdown: tables, task lists, strikethrough', async () => {
    seedTabs({
      name: 'GFM.md',
      content: '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n- [x] done\n\n~~gone~~',
    });
    await mount();

    await togglePreview();

    const table = document.querySelector<HTMLElement>('.firewood-notepad-preview table');
    expect(table).toBeTruthy();
    expect(table?.querySelectorAll('td')[0]?.textContent).toBe('1');
    expect(document.querySelector<HTMLInputElement>('.firewood-notepad-preview input[type="checkbox"]')).toBeTruthy();
    expect(document.querySelector<HTMLElement>('.firewood-notepad-preview del')?.textContent).toBe('gone');
  });

  it('GFM task lists keep their classes through sanitization (list styling survives)', async () => {
    seedTabs({ name: 'Tasks.md', content: '- [x] first\n- [ ] second' });
    await mount();

    await togglePreview();

    const list = document.querySelector<HTMLElement>('.firewood-notepad-preview ul');
    expect(list?.className).toContain('contains-task-list');
    const item = document.querySelector<HTMLElement>('.firewood-notepad-preview li');
    expect(item?.className).toContain('task-list-item');
  });

  // GitHub-style code blocks: every block pre gets a header bar with the fenced
  // language label and a copy button; inline code never does.
  describe('code block copy button', () => {
    const CODE = 'const first = 1;\nconst second = 2;';

    function copyButton(): HTMLButtonElement | null {
      return document.querySelector<HTMLButtonElement>('.firewood-notepad-codeCopyButton');
    }

    it('renders the language label and a copy button on fenced code blocks', async () => {
      seedTabs({ name: 'Code.md', content: '```ts\n' + CODE + '\n```' });
      await mount();

      await togglePreview();

      expect(document.querySelector('.firewood-notepad-codeBlock')).toBeTruthy();
      expect(document.querySelector<HTMLElement>('.firewood-notepad-codeLang')?.textContent).toBe('ts');
      expect(copyButton()?.getAttribute('aria-label')).toBe(i18next.t('notepad.copyCode'));
    });

    it('copies the code text to the clipboard and shows the copied feedback', async () => {
      seedTabs({ name: 'Code.md', content: '```ts\n' + CODE + '\n```' });
      await mount();

      await togglePreview();

      await act(async () => {
        copyButton()!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      await flush(20);

      expect(clipboardWriteText).toHaveBeenCalledWith(CODE);
      const button = copyButton()!;
      expect(button.getAttribute('aria-label')).toBe(i18next.t('notepad.codeCopied'));
      expect(button.classList.contains('isCopied')).toBe(true);

      // The feedback is momentary: it reverts after the timeout.
      await flush(1700);
      expect(copyButton()!.getAttribute('aria-label')).toBe(i18next.t('notepad.copyCode'));
      expect(copyButton()!.classList.contains('isCopied')).toBe(false);
    });

    it('unlabeled fences and raw-HTML pre blocks still get a copy button', async () => {
      seedTabs({
        name: 'Mixed.md',
        content: '```\nplain fence\n```\n\n<pre><code>raw html block</code></pre>',
      });
      await mount();

      await togglePreview();

      const blocks = document.querySelectorAll('.firewood-notepad-codeBlock');
      expect(blocks.length).toBe(2);
      // No fenced language → no label, but the copy button is still there.
      expect(document.querySelector('.firewood-notepad-codeLang')).toBeNull();
      expect(document.querySelectorAll('.firewood-notepad-codeCopyButton').length).toBe(2);

      await act(async () => {
        blocks[1]
          .querySelector<HTMLButtonElement>('.firewood-notepad-codeCopyButton')!
          .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      await flush(20);
      expect(clipboardWriteText).toHaveBeenCalledWith('raw html block');
    });

    it('inline code never gets a copy button', async () => {
      seedTabs({ name: 'Inline.md', content: '**bold** and `inlineCall()` done' });
      await mount();

      await togglePreview();

      expect(document.querySelector('.firewood-notepad-codeBlock')).toBeNull();
      expect(document.querySelector('.firewood-notepad-codeCopyButton')).toBeNull();
      expect(document.querySelector<HTMLElement>('.firewood-notepad-preview code')?.textContent).toBe('inlineCall()');
    });
  });

  // GitHub READMEs are saturated with raw HTML — centered badge rows, <picture> stacks
  // with light/dark sources. react-markdown skips raw HTML by default (it leaks as
  // literal text); rehype-raw + a rehype-sanitize pipeline renders it safely.
  describe('raw HTML (GitHub README badges)', () => {
    it('renders centered badge rows as elements, not literal text', async () => {
      seedTabs({
        name: 'Readme.md',
        content:
          '<h1 align="center">Title</h1>\n\n<p align="center"><a href="https://github.com/x/app"><img src="https://img.shields.io/badge/v1.0-orange" alt="version" /></a></p>',
      });
      await mount();

      await togglePreview();

      const preview = document.querySelector('.firewood-notepad-preview')!;
      // The raw markup must not leak as literal text anywhere in the rendered document.
      expect(preview.textContent).not.toContain('<img');
      expect(preview.textContent).not.toContain('<a href');

      const img = preview.querySelector<HTMLImageElement>('img');
      expect(img?.getAttribute('src')).toBe('https://img.shields.io/badge/v1.0-orange');
      expect(img?.getAttribute('alt')).toBe('version');
      // The align attribute (GitHub's centering idiom) survives sanitization.
      expect(img?.closest('p')?.getAttribute('align')).toBe('center');
      expect(preview.querySelector('h1')?.getAttribute('align')).toBe('center');

      const link = preview.querySelector<HTMLAnchorElement>('a');
      expect(link?.getAttribute('href')).toBe('https://github.com/x/app');
    });

    it('renders <picture> badge stacks with their source variants', async () => {
      seedTabs({
        name: 'Badge.md',
        content:
          '<picture><source media="(prefers-color-scheme: dark)" srcset="https://example.com/dark.svg" /><img src="https://example.com/light.svg" alt="badge" /></picture>',
      });
      await mount();

      await togglePreview();

      const picture = document.querySelector<HTMLElement>('.firewood-notepad-preview picture');
      expect(picture).toBeTruthy();
      const source = picture?.querySelector<HTMLSourceElement>('source');
      expect(source?.getAttribute('srcset')).toBe('https://example.com/dark.svg');
      expect(source?.getAttribute('media')).toBe('(prefers-color-scheme: dark)');
      expect(picture?.querySelector('img')?.getAttribute('src')).toBe('https://example.com/light.svg');
    });

    it('sanitizes hostile HTML: script elements and event handlers never render', async () => {
      seedTabs({
        name: 'Evil.md',
        content:
          '<script>window.pwned = true</script>\n\n<img src="https://x/y.png" onerror="window.pwned = true" />\n\n# Still a document',
      });
      await mount();

      await togglePreview();

      const preview = document.querySelector('.firewood-notepad-preview')!;
      expect(preview.querySelector('script')).toBeNull();
      expect(preview.querySelector('img')?.getAttribute('onerror')).toBeNull();
      // The document around the stripped payloads still renders.
      expect(preview.querySelector('h1')?.textContent).toBe('Still a document');
    });
  });

  it('http links open through the OS opener; relative links never navigate', async () => {
    seedTabs({ name: 'Links.md', content: '[site](https://example.com) and [rel](./other.md)' });
    await mount();

    await togglePreview();

    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('.firewood-notepad-preview a'));
    expect(links.length).toBe(2);

    await act(async () => {
      links[0].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(vi.mocked(openUrl)).toHaveBeenCalledWith('https://example.com');

    // A relative href would navigate the WKWebView to a broken in-app URL — it must
    // render without a navigable href and do nothing on click.
    expect(links[1].getAttribute('href')).toBeNull();
    await act(async () => {
      links[1].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(vi.mocked(openUrl)).toHaveBeenCalledTimes(1);
  });

  it('empty content shows the shared empty state instead of a blank pane', async () => {
    seedTabs({ name: 'Empty.md', content: '   ' });
    await mount();

    await togglePreview();

    expect(document.body.textContent?.includes(i18next.t('notepad.previewEmpty')), 'empty-preview hint rendered').toBe(
      true,
    );
    // The rendered document body is not mounted for empty content — only the EmptyState.
    expect(document.querySelector('.firewood-notepad-previewBody')).toBeNull();
  });

  describe('dynamic preview kind', () => {
    it('renders HTML tabs in a sandboxed frame', async () => {
      seedTabs({
        name: 'Page.html',
        content: '<!doctype html><html><body><h1 id="title">Hello</h1></body></html>',
      });
      await mount();
      expect(previewButton()!.getAttribute('aria-label')).toBe(i18next.t('notepad.previewHtml'));

      await togglePreview();

      const frame = document.querySelector<HTMLIFrameElement>('.firewood-notepad-htmlFrame');
      expect(frame, 'sandboxed html frame').toBeTruthy();
      expect(frame!.getAttribute('sandbox')).toBe('');
      expect(frame!.getAttribute('srcdoc')).toBe('<!doctype html><html><body><h1 id="title">Hello</h1></body></html>');
      expect(frame!.getAttribute('src')).toBeNull();
      // The Markdown renderer must not take over an HTML tab.
      expect(document.querySelector('.firewood-notepad-previewBody')).toBeNull();
    });

    it('pretty-prints JSON with highlighted tokens and line numbers', async () => {
      seedTabs({ name: 'data.json', content: '{"name":"firewood","count":3,"ok":true,"none":null}' });
      await mount();
      expect(previewButton()!.getAttribute('aria-label')).toBe(i18next.t('notepad.previewJson'));

      await togglePreview();

      const code = document.querySelector<HTMLElement>('.firewood-notepad-jsonCode');
      expect(code, 'json code surface').toBeTruthy();
      expect(code!.textContent).toContain('"name": "firewood"');
      expect(document.querySelectorAll('.firewood-notepad-jsonLine').length).toBe(6);
      expect(document.querySelector<HTMLElement>('.firewood-notepad-jsonKey')?.textContent).toBe('"name"');
      expect(document.querySelector<HTMLElement>('.firewood-notepad-jsonNumber')?.textContent).toBe('3');
      expect(document.querySelector<HTMLElement>('.firewood-notepad-jsonLiteral')?.textContent).toBe('true');
      expect(document.querySelector('.firewood-notepad-previewBody')).toBeNull();
    });

    it('sniffs extensionless tabs instead of forcing Markdown', async () => {
      seedTabs({ name: 'Snippet', content: '{\n  "a": 1\n}' });
      await mount();

      await togglePreview();

      expect(document.querySelector('.firewood-notepad-jsonCode')).toBeTruthy();
      expect(document.querySelector('.firewood-notepad-previewBody')).toBeNull();
    });
  });
});
