import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorView } from '@codemirror/view';
import { clearAllFileSearchSessions } from '../../hooks/cmSearchPanel';
import Notepad from './index';
import { open } from '@tauri-apps/plugin-dialog';
import { readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import '../../i18n';

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', () => ({ readTextFile: vi.fn(), writeTextFile: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: vi.fn(),
  revealItemInDir: vi.fn(() => Promise.resolve()),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver !== 'function') {
  (globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverStub;
}

if (typeof Range.prototype.getClientRects !== 'function') {
  Range.prototype.getClientRects = function () {
    return [new DOMRect(0, 0, 7, 14)] as unknown as DOMRectList;
  };
}

const TABS_KEY = 'tool:notepad:tabs';
const ACTIVE_KEY = 'tool:notepad:active';
const DEFAULT_CONTENT_KEY = 'tool:notepad:content:default';

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<Notepad />);
  });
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
  return EditorView.findFromDOM(el as HTMLElement) ?? null;
}

function clickButton(scope: string, text: string) {
  const buttons = Array.from(document.querySelectorAll(`${scope} button`)) as HTMLButtonElement[];
  const button = buttons.find((item) => item.textContent?.trim() === text);
  expect(button, `missing "${text}" button in ${scope}`).toBeTruthy();
  act(() => {
    button!.click();
  });
}

async function openPickedFile() {
  vi.mocked(open).mockResolvedValue('/tmp/opened.md');
  vi.mocked(readTextFile).mockResolvedValue('# opened');
  clickButton('.firewood-notepad-toolbar', 'Open Local File');
  // The picker + read are promises; the prompt appears once they settle.
  await flush(80);
  expect(document.querySelector('.ant-modal')?.textContent).toContain('opened.md');
}

function seedFileTab() {
  localStorage.setItem(
    TABS_KEY,
    JSON.stringify([
      { id: 'default', name: 'Untitled' },
      { id: 'file', name: 'notes.md', sourcePath: '/Users/me/docs/notes.md', sourceName: 'notes.md' },
    ]),
  );
  localStorage.setItem('tool:notepad:content:file', '# notes');
}

describe('Notepad open-file placement prompt', () => {
  beforeEach(() => {
    localStorage.clear();
    clearAllFileSearchSessions();
    localStorage.setItem(TABS_KEY, JSON.stringify([{ id: 'default', name: 'Untitled' }]));
    localStorage.setItem(ACTIVE_KEY, JSON.stringify('default'));
    localStorage.setItem(DEFAULT_CONTENT_KEY, 'untitled draft');
    vi.clearAllMocks();
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  it('sweeps orphaned content keys on mount, keeping live drafts', async () => {
    localStorage.setItem('tool:notepad:content:ghost', 'ghost draft');
    await mount();
    await flush(20);

    expect(localStorage.getItem('tool:notepad:content:ghost')).toBeNull();
    expect(localStorage.getItem(DEFAULT_CONTENT_KEY)).toBe('untitled draft');
  });

  it('opens the picked file in a fresh tab', async () => {
    await mount();
    await openPickedFile();

    clickButton('.ant-modal-footer', 'New Tab');
    await flush(50);

    const tabs = JSON.parse(localStorage.getItem(TABS_KEY) ?? '[]') as Array<{ name: string; sourcePath?: string }>;
    expect(tabs.map((tab) => tab.name)).toEqual(['Untitled', 'opened.md']);
    expect(tabs[1].sourcePath).toBe('/tmp/opened.md');
    // The untouched tab keeps its draft; the new tab carries the file text.
    expect(localStorage.getItem(DEFAULT_CONTENT_KEY)).toBe('untitled draft');
    expect(getToolView()?.state.doc.toString()).toBe('# opened');
    // Isolation invariant: opening + editing a local file never writes to disk.
    expect(writeTextFile).not.toHaveBeenCalled();
  });

  it('replaces the current tab, dropping the old tab state', async () => {
    await mount();
    await openPickedFile();

    clickButton('.ant-modal-footer', 'Current Tab');
    await flush(50);

    const tabs = JSON.parse(localStorage.getItem(TABS_KEY) ?? '[]') as Array<{ id: string; name: string }>;
    expect(tabs).toHaveLength(1);
    expect(tabs[0].name).toBe('opened.md');
    expect(tabs[0].id).not.toBe('default');
    // The replaced tab is deleted: its draft is gone and the new file is active.
    expect(localStorage.getItem(DEFAULT_CONTENT_KEY)).toBeNull();
    expect(JSON.parse(localStorage.getItem(ACTIVE_KEY) ?? '""')).toBe(tabs[0].id);
    expect(getToolView()?.state.doc.toString()).toBe('# opened');
    expect(writeTextFile).not.toHaveBeenCalled();
  });

  it('labels a file tab with its plain file name plus a local-file marker', async () => {
    seedFileTab();
    await mount();

    const labels = Array.from(document.querySelectorAll<HTMLElement>('.firewood-notepad-tabLabel'));
    const fileLabel = labels.find((el) => el.textContent?.includes('notes.md'))!;
    const scratchLabel = labels.find((el) => el.textContent?.includes('Untitled'))!;

    // The label is the file name only (no path prefix), the full path is the tooltip.
    expect(fileLabel.textContent?.trim()).toBe('notes.md');
    expect(fileLabel.getAttribute('title')).toBe('/Users/me/docs/notes.md');
    expect(fileLabel.querySelector('.firewood-notepad-tabFileIcon')).toBeTruthy();
    // Scratch notes are not file-backed and carry no marker.
    expect(scratchLabel.querySelector('.firewood-notepad-tabFileIcon')).toBeNull();
    expect(scratchLabel.getAttribute('title')).toBeNull();
  });

  it('reveals a local file in the system file manager from the tab context menu', async () => {
    seedFileTab();
    await mount();

    const fileLabel = Array.from(document.querySelectorAll<HTMLElement>('.firewood-notepad-tabLabel')).find((el) =>
      el.textContent?.includes('notes.md'),
    )!;
    act(() => {
      fileLabel.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    await flush(80);

    const revealItem = Array.from(document.querySelectorAll<HTMLElement>('.ant-dropdown-menu-item')).find((el) =>
      /Reveal in Finder|Reveal in File Explorer|Open Containing Folder|在 Finder 中显示|在文件资源管理器中显示|打开所在文件夹/.test(
        el.textContent ?? '',
      ),
    );
    expect(revealItem, 'reveal-in-folder menu item').toBeTruthy();

    act(() => {
      revealItem!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await flush(20);
    expect(revealItemInDir).toHaveBeenCalledWith('/Users/me/docs/notes.md');
  });
});
