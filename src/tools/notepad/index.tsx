import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CodeOutlined,
  DeleteOutlined,
  EyeOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  SaveOutlined,
} from '@ant-design/icons';
import { Button, Dropdown, Form, Input, Modal, Space, Tabs, message } from 'antd';
import type { InputRef, MenuProps } from 'antd';
import { open, save } from '@tauri-apps/plugin-dialog';
import { readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';
import { openUrl as openExternal, revealItemInDir } from '@tauri-apps/plugin-opener';
import { EditorView, ViewUpdate } from '@codemirror/view';
import { useTranslation } from 'react-i18next';
import EditorContextMenu from '../../components/EditorContextMenu';
import EmptyState from '../../components/EmptyState';
import FontSizeControl from '../../components/FontSizeControl';
import StatusBar from '../../components/StatusBar';
import ToolLayout from '../../components/ToolLayout';
import { useCodemirror, type CodemirrorLanguage } from '../../hooks/useCodemirror';
import { applyFileSearch, clearFileSearchSession, getSavedFileSearch } from '../../hooks/cmSearchPanel';
import { useEditorFontSize } from '../../hooks/useEditorFontSize';
import { usePersistentState } from '../../hooks/usePersistentState';
import { detectLanguage } from '../../utils/detectLanguage';
import { formatJsonText } from '../../utils/jsonText';
import { isMacPlatform, isWindowsPlatform } from '../../utils/platform';
import {
  countCodePoints,
  detectPreviewKind,
  getUrlAtColumn,
  moveTab,
  normalizeUrl,
  pinTab,
  pruneOrphanedKeys,
  unpinTab,
} from './helpers';
import {
  VIEW_STATE_KEY_PREFIX,
  applyEditorViewState,
  clearSavedViewState,
  flushViewStates,
  getSavedViewState,
  saveViewState,
} from './viewState';
import './notepad.css';

// The rendered views are a lazy chunk: react-markdown + remark-gfm must stay
// out of the notepad's initial load and only download on the first preview toggle.
const NotepadPreview = lazy(() => import('./NotepadPreview'));

interface NoteTab {
  id: string;
  name: string;
  pinned?: boolean;
  sourcePath?: string;
  sourceName?: string;
}

interface PendingFileOpen {
  path: string;
  name: string;
  text: string;
}

interface EditorStats {
  chars: number;
  lines: number;
  selected: number;
}

const STORAGE_TABS_KEY = 'tool:notepad:tabs';
const STORAGE_ACTIVE_KEY = 'tool:notepad:active';
const CONTENT_KEY_PREFIX = 'tool:notepad:content:';
const MAX_TABS = 20;
const PERSIST_DEBOUNCE_MS = 250;
const LOCAL_TEXT_EXTENSIONS = [
  'txt',
  'md',
  'markdown',
  'json',
  'log',
  'csv',
  'yml',
  'yaml',
  'xml',
  'html',
  'js',
  'ts',
  'tsx',
  'jsx',
  'css',
];

function getContentKey(tabId: string) {
  return `${CONTENT_KEY_PREFIX}${tabId}`;
}

// The find-panel session key of a tab (see useCodemirror's searchSessionKey).
function getSearchSessionKey(tabId: string) {
  return `tool:notepad:search:${tabId}`;
}

function createTabId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function getFileNameFromPath(filePath: string) {
  return filePath.split(/[\\/]/).pop() || filePath;
}

function getDropPlacement(element: HTMLElement, clientX: number) {
  const rect = element.getBoundingClientRect();
  return clientX < rect.left + rect.width / 2 ? 'before' : 'after';
}

function getPreferredSaveName(tab: NoteTab | null, fallbackName: string) {
  if (tab?.sourceName?.trim()) {
    return tab.sourceName.trim();
  }

  return tab?.name.trim() || fallbackName.trim();
}

// Cmd/Ctrl+click adds a cursor at the pointer (VS Code / json-formatter parity), on
// the same platform modifier the URL opener below uses. The two gestures do not
// conflict: the opener's domEventHandlers run before CM's internal mousedown handler
// and its preventDefault() stops it entirely (runHandlers breaks on defaultPrevented),
// so a Cmd/Ctrl+click on a URL opens it while a click anywhere else adds a cursor.
// Multi-cursor otherwise stays on Mod-Alt+↑/↓ and Alt+drag (see useCodemirror).
const clickAddsCursor = EditorView.clickAddsSelectionRange.of((event) =>
  isMacPlatform() ? event.metaKey : event.ctrlKey,
);

export default function Notepad() {
  const { t } = useTranslation();
  const [tabs, setTabs] = usePersistentState<NoteTab[]>(STORAGE_TABS_KEY, [
    { id: 'default', name: t('notepad.untitled') },
  ]);
  const [activeTabId, setActiveTabId] = usePersistentState(STORAGE_ACTIVE_KEY, 'default');
  const [dialogMode, setDialogMode] = useState<'create' | 'rename' | null>(null);
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [submittingDialog, setSubmittingDialog] = useState(false);
  const [form] = Form.useForm<{ name: string }>();
  const nameInputRef = useRef<InputRef>(null);
  const { fontSize, increase, decrease } = useEditorFontSize();
  const isMac = isMacPlatform();
  const revealLabel = isMac
    ? t('notepad.revealInFinder')
    : isWindowsPlatform()
      ? t('notepad.revealInExplorer')
      : t('notepad.openContainingFolder');
  const [stats, setStats] = useState<EditorStats>({
    chars: 0,
    lines: 1,
    selected: 0,
  });
  const [activeLanguage, setActiveLanguage] = useState<CodemirrorLanguage>('plaintext');
  const [content, setContent] = useState(() =>
    activeTabId ? (localStorage.getItem(getContentKey(activeTabId)) ?? '') : '',
  );
  // The rendered preview is per-tab (VS Code previews one file, not the tool): each tab
  // remembers whether it was left in preview, so a JSON tab never renders as Markdown
  // just because another tab toggled it. Session-local by design — like IDEA editors,
  // a fresh app starts in source view. Cleaned up on tab delete (ids are never reused).
  const [previewTabIds, setPreviewTabIds] = useState<Record<string, boolean>>({});
  // A file picked from disk, waiting for the "current tab or new tab" answer.
  // Reading happens before the prompt so a failed read never opens a dialog.
  const [pendingFileOpen, setPendingFileOpen] = useState<PendingFileOpen | null>(null);

  const activeTabIdRef = useRef(activeTabId);
  // Guards the async picker: Cmd/Ctrl+O must not stack native dialogs, and a
  // pending choice modal must not be replaced by a second picker.
  const openingFileRef = useRef(false);
  const persistTimerRef = useRef<number | null>(null);
  const persistPayloadRef = useRef<{ id: string; value: string }>({
    id: '',
    value: '',
  });
  const statsRafRef = useRef<number | null>(null);
  // Indirection so callbacks passed into useCodemirror can reach the stats scheduler,
  // which itself needs the viewRef returned by the hook.
  const scheduleStatsRef = useRef<() => void>(() => {});
  // Same indirection for the per-tab reading-state write-through (cursor +
  // scroll), captured on every selection/scroll change so the outgoing tab's
  // state is already stored when the shared EditorView swaps its document.
  const captureViewStateRef = useRef<() => void>(() => {});
  // Guards the read-only restore transactions against re-capturing themselves.
  const applyingViewStateRef = useRef(false);
  const draggingTabRef = useRef<NoteTab | null>(null);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; placement: 'before' | 'after' } | null>(null);

  const activeTab = useMemo(() => tabs.find((tab) => tab.id === activeTabId) ?? null, [activeTabId, tabs]);

  const flushPersist = useCallback(() => {
    if (persistTimerRef.current !== null) {
      window.clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
      const { id, value } = persistPayloadRef.current;
      if (id) {
        try {
          localStorage.setItem(getContentKey(id), value);
        } catch {
          // Ignore storage failures and keep the in-memory state usable.
        }
      }
    }
  }, []);

  const schedulePersist = useCallback((id: string, value: string) => {
    if (persistTimerRef.current !== null) {
      window.clearTimeout(persistTimerRef.current);
    }
    persistPayloadRef.current = { id, value };
    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = null;
      try {
        localStorage.setItem(getContentKey(id), value);
      } catch {
        // Ignore storage failures and keep the in-memory state usable.
      }
    }, PERSIST_DEBOUNCE_MS);
  }, []);

  const handleEditorUpdate = useCallback((update: ViewUpdate) => {
    if (!update.docChanged && !update.selectionSet) {
      return;
    }

    scheduleStatsRef.current();
    captureViewStateRef.current();
  }, []);

  const handleEditorScroll = useCallback(() => {
    captureViewStateRef.current();
  }, []);

  const handleEditorReady = useCallback(
    (view: EditorView) => {
      scheduleStatsRef.current();
      applyingViewStateRef.current = true;
      try {
        applyEditorViewState(view, getSavedViewState(activeTabIdRef.current));
      } finally {
        applyingViewStateRef.current = false;
      }
      view.scrollDOM.addEventListener('scroll', handleEditorScroll);
    },
    [handleEditorScroll],
  );

  const onContentChange = useCallback(
    (value: string) => {
      setContent(value);
      // Re-detect on every change (typing, paste, and the format-JSON context action
      // all flow through here); otherwise a JSON body pasted into a plaintext tab
      // never gains highlighting/folding even after formatting.
      setActiveLanguage(detectLanguage(value));
      const id = activeTabIdRef.current;
      if (id) {
        schedulePersist(id, value);
      }
    },
    [schedulePersist],
  );

  const urlClickExtension = useMemo(
    () =>
      EditorView.domEventHandlers({
        mousedown: (event, view) => {
          if (event.button !== 0) return;
          const isModifierPressed = isMac ? event.metaKey : event.ctrlKey;
          if (!isModifierPressed) return;
          const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
          if (pos === null) return;
          const line = view.state.doc.lineAt(pos);
          const matched = getUrlAtColumn(line.text, pos - line.from + 1);
          if (!matched) return;
          event.preventDefault();
          void openExternal(normalizeUrl(matched)).catch((error) => {
            message.error(t('notepad.openLinkFailed', { error: String(error) }));
          });
        },
      }),
    [isMac, t],
  );

  // Session key of the find panel: the active tab's identity, read at call
  // time (every panel change is written through under the key that is current
  // when it happens, so a tab's find state always belongs to that tab). Null
  // while no tab is active — pauses the write-through sync.
  const searchSessionKey = useCallback(() => {
    const id = activeTabIdRef.current;
    return id ? getSearchSessionKey(id) : null;
  }, []);

  const { hostRef, viewRef } = useCodemirror({
    value: content,
    onChange: onContentChange,
    variant: 'code',
    language: activeLanguage,
    fontSize,
    extensions: [urlClickExtension, clickAddsCursor],
    onUpdate: handleEditorUpdate,
    onReady: handleEditorReady,
    searchSessionKey,
  });

  const captureViewState = useCallback(() => {
    if (applyingViewStateRef.current) return;
    const view = viewRef.current;
    const id = activeTabIdRef.current;
    if (!view || !id) return;

    const { anchor, head } = view.state.selection.main;
    saveViewState(id, { anchor, head, scrollTop: view.scrollDOM.scrollTop });
  }, [viewRef]);

  useEffect(() => {
    captureViewStateRef.current = captureViewState;
  }, [captureViewState]);

  const previewActive = Boolean(activeTabId && previewTabIds[activeTabId]);
  const previewKind = detectPreviewKind(activeTab?.sourceName || activeTab?.name || '', content);
  const previewLabel = previewActive
    ? t('notepad.viewSource')
    : previewKind === 'html'
      ? t('notepad.previewHtml')
      : previewKind === 'json'
        ? t('notepad.previewJson')
        : t('notepad.previewMarkdown');

  const handleTogglePreview = useCallback(() => {
    if (!activeTabId) return;
    setPreviewTabIds((current) => ({ ...current, [activeTabId]: !current[activeTabId] }));
  }, [activeTabId]);

  // Returning to the editor from the preview (toggle back, or switching to a raw tab):
  // the host sat at display:none, so CM's cached geometry is stale. A measure request
  // repaints the viewport on the next frame (safe to call any time, no-op while hidden).
  useEffect(() => {
    if (!previewActive) {
      viewRef.current?.requestMeasure();
    }
  }, [previewActive, viewRef]);

  const updateStats = useCallback(() => {
    const view = viewRef.current;
    if (!view) {
      setStats({ chars: 0, lines: 1, selected: 0 });
      return;
    }

    const { doc, selection } = view.state;
    let selected = 0;
    for (const range of selection.ranges) {
      if (range.empty) {
        continue;
      }
      selected += countCodePoints(doc.sliceString(range.from, range.to).replace(/\r?\n/g, ''));
    }

    setStats({
      chars: countCodePoints(doc.toString()),
      lines: doc.lines,
      selected,
    });
  }, [viewRef]);

  const cancelScheduledStatsUpdate = useCallback(() => {
    if (statsRafRef.current === null) {
      return;
    }

    cancelAnimationFrame(statsRafRef.current);
    statsRafRef.current = null;
  }, []);

  const scheduleStatsUpdate = useCallback(() => {
    if (statsRafRef.current !== null) {
      return;
    }

    statsRafRef.current = requestAnimationFrame(() => {
      statsRafRef.current = null;
      updateStats();
    });
  }, [updateStats]);

  useEffect(() => {
    scheduleStatsRef.current = scheduleStatsUpdate;
  }, [scheduleStatsUpdate]);

  // Resolve activeTabId when it becomes invalid (tab deleted / list emptied).
  useEffect(() => {
    if (tabs.length === 0) {
      if (activeTabId !== '') {
        setActiveTabId('');
      }
      return;
    }

    if (!tabs.some((tab) => tab.id === activeTabId)) {
      setActiveTabId(tabs[0].id);
    }
  }, [tabs, activeTabId, setActiveTabId]);

  // localStorage never forgets a tab's draft on its own. Deleting a tab removes
  // its content key synchronously, but an interrupted write (or a legacy build)
  // can still leave `tool:notepad:content:<id>` blobs referenced by nothing.
  // Sweep them (and the per-tab reading state) whenever the tab list settles so
  // deleted tabs cannot live on as orphan drafts holding real note content.
  useEffect(() => {
    const tabIds = tabs.map((tab) => tab.id);
    pruneOrphanedKeys(localStorage, CONTENT_KEY_PREFIX, tabIds);
    pruneOrphanedKeys(localStorage, VIEW_STATE_KEY_PREFIX, tabIds);
  }, [tabs]);

  // Load content into the editor whenever the active tab changes. The reload happens during
  // render (React's "adjust state when a value changes" pattern) so no frame ever shows the
  // outgoing tab's content under the new tab; the effect below handles the side effects.
  const [loadedTabId, setLoadedTabId] = useState(activeTabId);
  if (loadedTabId !== activeTabId) {
    setLoadedTabId(activeTabId);
    if (activeTabId) {
      const saved = localStorage.getItem(getContentKey(activeTabId)) ?? '';
      setContent(saved);
      setActiveLanguage(detectLanguage(saved));
    } else {
      setContent('');
      setActiveLanguage('plaintext');
    }
  }

  useEffect(() => {
    activeTabIdRef.current = activeTabId;
    // Flush the outgoing tab's pending debounced writes before the new tab's edits can
    // replace the pending payload.
    flushPersist();
    // External value pushes are marked applyingExternalValue in useCodemirror and skip the
    // updateListener, so the stats bar must be refreshed explicitly on tab switches.
    scheduleStatsUpdate();
    // The find panel is file-scoped (IDEA: each editor owns its find
    // component; the tabs share one EditorView, so the per-file state lives
    // in the module-level session store, written through on every change).
    // Restore the incoming tab's own session — open with its query, or still
    // closed if it was manually closed; first visit this session resets
    // (close + clear, so nothing crosses files). The write-through ran under
    // the outgoing tab's key while it was active, so no capture is needed
    // here. Keyed on tab identity, not on content: two tabs with identical
    // text are still different files.
    applyFileSearch(viewRef.current, activeTabId ? getSavedFileSearch(getSearchSessionKey(activeTabId)) : undefined);
  }, [activeTabId, flushPersist, scheduleStatsUpdate, viewRef]);

  // Restore the incoming tab's reading position (cursor + scroll). Runs after the
  // find panel is restored and is deferred while a preview covers the editor — a
  // hidden EditorView has no layout to scroll.
  useEffect(() => {
    if (previewActive) return;
    const view = viewRef.current;
    if (!view || !activeTabId) return;
    applyingViewStateRef.current = true;
    try {
      applyEditorViewState(view, getSavedViewState(activeTabId));
    } finally {
      applyingViewStateRef.current = false;
    }
  }, [activeTabId, previewActive, viewRef]);

  // Flush pending writes and cancel the stats rAF on unmount.
  useEffect(
    () => () => {
      flushPersist();
      flushViewStates();
      cancelScheduledStatsUpdate();
    },
    [cancelScheduledStatsUpdate, flushPersist],
  );

  const openFileInNewTab = useCallback(
    (file: PendingFileOpen) => {
      if (tabs.length >= MAX_TABS) {
        message.warning(t('notepad.maxTabs', { count: MAX_TABS }));
        return;
      }

      const id = createTabId();
      const nextTab: NoteTab = {
        id,
        name: file.name,
        sourcePath: file.path,
        sourceName: file.name,
      };

      localStorage.setItem(getContentKey(id), file.text);
      setTabs((currentTabs) => [...currentTabs, nextTab]);
      setActiveTabId(id);
      message.success(t('notepad.fileOpened', { name: file.name }));
    },
    [setActiveTabId, setTabs, t, tabs],
  );

  const openFileInCurrentTab = useCallback(
    (file: PendingFileOpen) => {
      const currentId = activeTabIdRef.current;
      const targetTab = currentId ? tabs.find((tab) => tab.id === currentId) : undefined;

      // No active tab (every tab was deleted): there is no slot to replace, so
      // the request degrades into a plain new tab.
      if (!currentId || !targetTab) {
        openFileInNewTab(file);
        return;
      }

      // The replaced tab is treated as deleted: flush its pending write, drop its
      // stored content, find-panel session and preview flag, and mount the new
      // file under a fresh tab id so no per-file state can leak across files.
      flushPersist();
      const id = createTabId();
      const nextTab: NoteTab = {
        id,
        name: file.name,
        sourcePath: file.path,
        sourceName: file.name,
        pinned: targetTab.pinned,
      };

      localStorage.setItem(getContentKey(id), file.text);
      localStorage.removeItem(getContentKey(currentId));
      clearFileSearchSession(getSearchSessionKey(currentId));
      clearSavedViewState(currentId);
      setPreviewTabIds((current) => {
        if (!(currentId in current)) return current;
        const next = { ...current };
        delete next[currentId];
        return next;
      });
      setTabs((currentTabs) => currentTabs.map((tab) => (tab.id === currentId ? nextTab : tab)));
      setActiveTabId(id);
      message.success(t('notepad.fileOpened', { name: file.name }));
    },
    [flushPersist, openFileInNewTab, setActiveTabId, setPreviewTabIds, setTabs, t, tabs],
  );

  const handleOpenLocalFile = useCallback(async () => {
    if (openingFileRef.current || pendingFileOpen) {
      return;
    }

    openingFileRef.current = true;

    try {
      const selected = await open({
        multiple: false,
        directory: false,
        filters: [{ name: t('notepad.textFiles'), extensions: LOCAL_TEXT_EXTENSIONS }],
      });

      if (!selected || Array.isArray(selected)) {
        return;
      }

      try {
        const fileText = await readTextFile(selected);
        const fileName = getFileNameFromPath(selected);
        const existingTab = tabs.find((tab) => tab.sourcePath === selected);

        // A file is never opened twice: an already-open file just activates its
        // tab and reloads it from disk (this is also what keeps duplicate rows
        // with the same sourcePath out of the tab strip).
        if (existingTab) {
          setTabs((currentTabs) =>
            currentTabs.map((tab) => {
              if (tab.id !== existingTab.id) {
                return tab;
              }

              return {
                id: tab.id,
                name: fileName,
                sourcePath: selected,
                sourceName: fileName,
              };
            }),
          );
          localStorage.setItem(getContentKey(existingTab.id), fileText);
          // Supersede any pending debounced write so stale text cannot overwrite the reload.
          schedulePersist(existingTab.id, fileText);
          setContent(fileText);
          setActiveLanguage(detectLanguage(fileText));
          setActiveTabId(existingTab.id);
          scheduleStatsUpdate();
          message.success(t('notepad.fileReloaded', { name: fileName }));
          return;
        }

        setPendingFileOpen({ path: selected, name: fileName, text: fileText });
      } catch (error) {
        message.error(
          t('notepad.openFailed', {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    } finally {
      openingFileRef.current = false;
    }
  }, [pendingFileOpen, schedulePersist, scheduleStatsUpdate, setActiveTabId, setTabs, t, tabs]);

  const handleSaveAs = useCallback(async () => {
    if (!activeTabId) {
      return;
    }

    const suggestedName = getPreferredSaveName(activeTab, t('notepad.untitled'));
    const targetPath = await save({
      defaultPath: activeTab?.sourcePath ?? suggestedName,
    });

    if (!targetPath) {
      return;
    }

    try {
      await writeTextFile(targetPath, content);
      const fileName = getFileNameFromPath(targetPath);

      setTabs((currentTabs) =>
        currentTabs.map((tab) => {
          if (tab.id !== activeTabId) {
            return tab;
          }

          return {
            id: tab.id,
            name: fileName,
            sourcePath: targetPath,
            sourceName: fileName,
          };
        }),
      );

      message.success(t('notepad.fileSaved', { name: fileName }));
    } catch (error) {
      message.error(
        t('notepad.saveFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }, [activeTab, activeTabId, content, setTabs, t]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const modifierPressed = isMac ? event.metaKey : event.ctrlKey;
      if (!modifierPressed || event.altKey || event.shiftKey) {
        return;
      }

      const key = event.key.toLowerCase();
      if (key === 'o') {
        event.preventDefault();
        void handleOpenLocalFile();
        return;
      }

      if (key === 's') {
        event.preventDefault();
        void handleSaveAs();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [handleOpenLocalFile, handleSaveAs, isMac]);

  const runFormatJson = useCallback(() => {
    const view = viewRef.current;
    if (!view) return;
    const text = view.state.doc.toString();
    const formatted = formatJsonText(text);
    if (formatted !== text) {
      view.dispatch({ changes: { from: 0, to: text.length, insert: formatted } });
    }
  }, [viewRef]);

  const openRenameDialog = useCallback(
    (tab: NoteTab) => {
      setEditingTabId(tab.id);
      form.setFieldsValue({ name: tab.name });
      setDialogMode('rename');
    },
    [form],
  );

  const handleToggleTabPin = useCallback(
    (tab: NoteTab) => {
      setTabs((currentTabs) => (tab.pinned ? unpinTab(currentTabs, tab.id) : pinTab(currentTabs, tab.id)));
    },
    [setTabs],
  );

  const handleTabDragStart = useCallback((tab: NoteTab, event: React.DragEvent<HTMLElement>) => {
    draggingTabRef.current = tab;
    setDraggingTabId(tab.id);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', tab.id);
  }, []);

  const handleTabDragOver = useCallback((tab: NoteTab, event: React.DragEvent<HTMLElement>) => {
    const source = draggingTabRef.current;
    if (!source || source.id === tab.id || Boolean(source.pinned) !== Boolean(tab.pinned)) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setDropTarget({ id: tab.id, placement: getDropPlacement(event.currentTarget, event.clientX) });
  }, []);

  const handleTabDrop = useCallback(
    (tab: NoteTab, event: React.DragEvent<HTMLElement>) => {
      const source = draggingTabRef.current;
      if (source) {
        event.preventDefault();
        const placement = getDropPlacement(event.currentTarget, event.clientX);
        setTabs((currentTabs) => moveTab(currentTabs, source.id, tab.id, placement));
      }
      draggingTabRef.current = null;
      setDraggingTabId(null);
      setDropTarget(null);
    },
    [setTabs],
  );

  const handleTabDragEnd = useCallback(() => {
    draggingTabRef.current = null;
    setDraggingTabId(null);
    setDropTarget(null);
  }, []);

  const tabItems = useMemo(
    () =>
      tabs.map((tab) => {
        const dropClass =
          dropTarget?.id === tab.id ? (dropTarget.placement === 'before' ? 'isDropBefore' : 'isDropAfter') : '';
        const labelClassName = [
          'firewood-notepad-tabLabel',
          tab.pinned ? 'isPinned' : '',
          draggingTabId === tab.id ? 'isDragging' : '',
          dropClass,
        ]
          .filter(Boolean)
          .join(' ');
        // File tabs show the plain file name (VS Code-style); the leading file
        // glyph marks a tab backed by a local file, and the full path stays on
        // hover (native title — no popup that could overflow near the top edge).
        const displayName = tab.name;

        return {
          key: tab.id,
          label: (
            <Dropdown
              trigger={['contextMenu']}
              menu={{
                items: [
                  { key: 'pin', label: tab.pinned ? t('notepad.unpinTab') : t('notepad.pinTab') },
                  { key: 'rename', label: t('action.rename') },
                  ...(tab.sourcePath ? [{ type: 'divider' as const }, { key: 'reveal', label: revealLabel }] : []),
                ],
                onClick: ({ key }) => {
                  if (key === 'pin') {
                    handleToggleTabPin(tab);
                    return;
                  }
                  if (key === 'reveal' && tab.sourcePath) {
                    void revealItemInDir(tab.sourcePath).catch((error) => {
                      message.error(t('notepad.revealFailed', { error: String(error) }));
                    });
                    return;
                  }
                  openRenameDialog(tab);
                },
              }}
            >
              <span
                className={labelClassName}
                title={tab.sourcePath}
                draggable
                onDragStart={(event) => handleTabDragStart(tab, event)}
                onDragOver={(event) => handleTabDragOver(tab, event)}
                onDragLeave={() => setDropTarget((current) => (current?.id === tab.id ? null : current))}
                onDrop={(event) => handleTabDrop(tab, event)}
                onDragEnd={handleTabDragEnd}
                onDoubleClick={() => openRenameDialog(tab)}
              >
                {tab.sourcePath && <FileTextOutlined className="firewood-notepad-tabFileIcon" aria-hidden="true" />}
                <span className="firewood-notepad-tabLabelText">{displayName}</span>
              </span>
            </Dropdown>
          ),
          closable: !tab.pinned,
          children: null,
        };
      }),
    [
      draggingTabId,
      dropTarget,
      handleTabDragEnd,
      handleTabDragOver,
      handleTabDragStart,
      handleTabDrop,
      handleToggleTabPin,
      openRenameDialog,
      revealLabel,
      t,
      tabs,
    ],
  );

  const handleSubmit = useCallback(async () => {
    if (submittingDialog) {
      return;
    }

    setSubmittingDialog(true);

    try {
      const values = await form.validateFields();
      const name = values.name.trim();

      if (dialogMode === 'rename' && editingTabId) {
        setTabs((currentTabs) => currentTabs.map((tab) => (tab.id === editingTabId ? { ...tab, name } : tab)));
        form.resetFields();
        setEditingTabId(null);
        setDialogMode(null);
        return;
      }

      if (tabs.length >= MAX_TABS) {
        message.warning(t('notepad.maxTabs', { count: MAX_TABS }));
        return;
      }

      const id = createTabId();
      localStorage.setItem(getContentKey(id), '');
      setTabs((currentTabs) => [...currentTabs, { id, name }]);
      setActiveTabId(id);

      form.resetFields();
      setEditingTabId(null);
      setDialogMode(null);
    } finally {
      setSubmittingDialog(false);
    }
  }, [dialogMode, editingTabId, form, setActiveTabId, setTabs, submittingDialog, t, tabs]);

  const handleRemoveTab = useCallback(
    (targetKey: string) => {
      flushPersist();
      const currentIndex = tabs.findIndex((tab) => tab.id === targetKey);
      if (currentIndex < 0 || tabs[currentIndex].pinned) {
        return;
      }

      const nextTabs = tabs.filter((tab) => tab.id !== targetKey);
      setTabs(nextTabs);
      localStorage.removeItem(getContentKey(targetKey));
      // The deleted tab's find-panel session dies with it (ids are never reused).
      clearFileSearchSession(getSearchSessionKey(targetKey));
      clearSavedViewState(targetKey);
      // ...and so does its per-tab preview flag (no stale preview states to leak).
      setPreviewTabIds((current) => {
        if (!(targetKey in current)) return current;
        const next = { ...current };
        delete next[targetKey];
        return next;
      });

      if (activeTabId === targetKey) {
        const fallback = nextTabs[currentIndex] ?? nextTabs[currentIndex - 1];
        setActiveTabId(fallback?.id ?? '');
      }
    },
    [activeTabId, flushPersist, setActiveTabId, setTabs, tabs],
  );

  const handleEdit = (targetKey: string | React.MouseEvent | React.KeyboardEvent, action: 'add' | 'remove') => {
    if (action === 'add') {
      if (tabs.length >= MAX_TABS) {
        message.warning(t('notepad.maxTabs', { count: MAX_TABS }));
        return;
      }
      const pool = (t('notepadNames', { returnObjects: true }) as string[] | null) ?? [];
      const base = pool.length ? pool[Math.floor(Math.random() * pool.length)] : 'Note';
      const suffix = Math.random().toString(36).slice(2, 5);
      form.setFieldsValue({ name: `${base}-${suffix}` });
      setDialogMode('create');
      return;
    }

    if (typeof targetKey === 'string') {
      const tab = tabs.find((item) => item.id === targetKey);
      if (tab?.pinned) {
        return;
      }
      Modal.confirm({
        title: t('notepad.deleteTab'),
        content: t('notepad.confirmDelete', {
          name: tab?.name ?? t('notepad.untitled'),
        }),
        okText: t('action.delete'),
        okButtonProps: { danger: true },
        cancelText: t('action.cancel'),
        onOk: () => handleRemoveTab(targetKey),
      });
    }
  };

  const handleClear = useCallback(() => {
    if (!activeTabId) {
      return;
    }
    flushPersist();
    localStorage.removeItem(getContentKey(activeTabId));
    setContent('');
    setActiveLanguage('plaintext');
    scheduleStatsUpdate();
  }, [activeTabId, flushPersist, scheduleStatsUpdate]);

  const focusNameInput = useCallback(() => {
    requestAnimationFrame(() => {
      const input = nameInputRef.current?.input;
      if (!input) {
        return;
      }

      input.focus();

      if (dialogMode === 'rename') {
        const extensionIndex = input.value.lastIndexOf('.');
        const selectionEnd = extensionIndex > 0 ? extensionIndex : input.value.length;
        input.setSelectionRange(0, selectionEnd);
      }
    });
  }, [dialogMode]);

  const activeExists = tabs.some((tab) => tab.id === activeTabId);
  const effectiveActive = activeExists ? activeTabId : undefined;
  const modalTitle = dialogMode === 'rename' ? t('action.rename') : t('notepad.newTab');
  const modalOkText = dialogMode === 'rename' ? t('action.save') : t('action.ok');

  const contextMenuExtraItems: MenuProps['items'] = useMemo(
    () => [{ type: 'divider' }, { key: 'formatJson', label: t('notepad.formatJson') }],
    [t],
  );

  const statusMeta = (
    <span className="firewood-notepad-statusMeta">
      {activeLanguage !== 'plaintext' && (
        <span className="firewood-notepad-statusLanguage">{activeLanguage.toUpperCase()}</span>
      )}
      <span>
        {t('notepad.chars')} {stats.chars}
      </span>
      <span>
        {t('notepad.line')} {stats.lines}
      </span>
      {stats.selected > 0 && (
        <span>
          {t('notepad.selected')} {stats.selected}
        </span>
      )}
    </span>
  );

  return (
    <ToolLayout>
      <div className="firewood-notepad-shell">
        <div className="firewood-notepad-toolbar">
          <Space wrap className="firewood-notepad-toolbarActions">
            <Button
              type="text"
              className="firewood-notepad-ghostButton"
              icon={<FolderOpenOutlined />}
              onClick={() => {
                void handleOpenLocalFile();
              }}
            >
              {t('notepad.openFile')}
            </Button>
            <Button
              type="text"
              className="firewood-notepad-ghostButton"
              icon={<SaveOutlined />}
              onClick={() => {
                void handleSaveAs();
              }}
              disabled={!activeTabId}
            >
              {t('notepad.saveAs')}
            </Button>
          </Space>
          {/* Right cluster: rendered preview toggle (VS Code-style render/source switch; the
              view follows the tab's kind — Markdown, JSON or an HTML page), then the shared
              danger clear button (same look as json-formatter / text-diff). */}
          <div className="firewood-notepad-toolbarTrailing">
            <Button
              type="text"
              className={`firewood-notepad-previewButton${previewActive ? ' isActive' : ''}`}
              icon={previewActive ? <CodeOutlined /> : <EyeOutlined />}
              title={previewLabel}
              aria-label={previewLabel}
              aria-pressed={previewActive}
              onClick={handleTogglePreview}
              disabled={!activeTabId}
            />
            <Button
              type="text"
              danger
              className="fw-tool-iconDangerButton"
              icon={<DeleteOutlined />}
              title={t('action.clear')}
              aria-label={t('action.clear')}
              onClick={handleClear}
              disabled={!activeTabId}
            />
          </div>
        </div>

        <Tabs
          className="firewood-notepad-tabs"
          type="editable-card"
          onEdit={handleEdit}
          activeKey={effectiveActive}
          items={tabItems}
          onChange={setActiveTabId}
        />

        <div className={`firewood-notepad-stage${activeTabId ? '' : ' firewood-notepad-stageEmpty'}`}>
          <EditorContextMenu
            viewRef={viewRef}
            hasSelection={stats.selected > 0}
            extraItems={contextMenuExtraItems}
            onExtraItemClick={(key) => {
              if (key === 'formatJson') {
                runFormatJson();
              }
            }}
          >
            {/*
              The host div must stay mounted for the whole Notepad lifetime: the EditorView
              created by useCodemirror is parented to this node once, so hiding it (instead
              of unmounting) keeps the view valid when all tabs are removed — and while the
              rendered preview is on for this tab.
            */}
            <div
              ref={hostRef}
              className="fw-cm-host"
              style={activeTabId && !previewActive ? undefined : { display: 'none' }}
            />
          </EditorContextMenu>
          {previewActive && activeTabId && (
            <Suspense fallback={null}>
              <NotepadPreview kind={previewKind} content={content} fontSize={fontSize} />
            </Suspense>
          )}
          {!activeTabId && <EmptyState title={t('notepad.newTab')} hint={t('notepad.newTabHint')} />}
        </div>
        <StatusBar
          left={statusMeta}
          right={<FontSizeControl fontSize={fontSize} onIncrease={increase} onDecrease={decrease} />}
        />
      </div>

      <Modal
        title={t('notepad.openFileTitle')}
        open={pendingFileOpen !== null}
        onCancel={() => setPendingFileOpen(null)}
        destroyOnHidden
        footer={
          <Space>
            <Button
              disabled={!activeTab}
              onClick={() => {
                const file = pendingFileOpen;
                setPendingFileOpen(null);
                if (file) {
                  openFileInCurrentTab(file);
                }
              }}
            >
              {t('notepad.openInCurrentTab')}
            </Button>
            <Button
              type="primary"
              disabled={tabs.length >= MAX_TABS}
              title={tabs.length >= MAX_TABS ? t('notepad.maxTabs', { count: MAX_TABS }) : undefined}
              onClick={() => {
                const file = pendingFileOpen;
                setPendingFileOpen(null);
                if (file) {
                  openFileInNewTab(file);
                }
              }}
            >
              {t('notepad.openInNewTab')}
            </Button>
          </Space>
        }
      >
        <div className="firewood-notepad-openChoice">
          <p>{pendingFileOpen ? t('notepad.openFileChoice', { name: pendingFileOpen.name }) : null}</p>
          {activeTab && (
            <p className="firewood-notepad-openChoiceHint">
              {t('notepad.replaceCurrentTabHint', { name: activeTab.name })}
            </p>
          )}
        </div>
      </Modal>

      <Modal
        title={modalTitle}
        open={dialogMode !== null}
        afterOpenChange={(open) => {
          if (open) {
            focusNameInput();
          }
        }}
        onCancel={() => {
          setDialogMode(null);
          setEditingTabId(null);
          form.resetFields();
        }}
        onOk={() => void handleSubmit()}
        okText={modalOkText}
        cancelText={t('action.cancel')}
        confirmLoading={submittingDialog}
        destroyOnHidden
      >
        <Form form={form} layout="vertical" requiredMark={false}>
          <Form.Item
            label={t('notepad.tabName')}
            name="name"
            rules={[
              {
                required: true,
                whitespace: true,
                message: t('notepad.enterName'),
              },
              { max: 60, message: t('notepad.maxNameLength', { count: 60 }) },
            ]}
          >
            <Input
              ref={nameInputRef}
              placeholder={t('notepad.namePlaceholder')}
              maxLength={60}
              onPressEnter={(event) => {
                event.preventDefault();
                void handleSubmit();
              }}
            />
          </Form.Item>
        </Form>
      </Modal>
    </ToolLayout>
  );
}
