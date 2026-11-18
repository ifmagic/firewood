import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, Dropdown, Input, Select, Tooltip, message } from 'antd';
import type { MenuProps } from 'antd';
import { CodeOutlined, HistoryOutlined, SendOutlined } from '@ant-design/icons';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import ToolLayout from '../../components/ToolLayout';
import { usePersistentState } from '../../hooks/usePersistentState';
import { HttpPanel } from './HttpPanel';
import { ResponsePanel } from './ResponsePanel';
import {
  DEFAULT_HTTP_STATE,
  HTTP_METHODS,
  SPLIT_DEFAULT,
  SPLIT_MAX,
  SPLIT_MIN,
  buildCurl,
  clampSplit,
  isHistoryEntry,
  isHttpState,
  isSplitRatio,
  normalizeHistory,
  recordHistoryEntry,
  resolveHttpBody,
  type HttpHistoryEntry,
  type HttpReply,
  type HttpState,
} from './utils';
import styles from './ApiDebug.module.css';

/** Method accent (Insomnia-style): the verb reads as color, values stay in
 * the palette's ink tokens so both appearances keep AA contrast. */
const METHOD_COLOR: Record<string, string | undefined> = {
  GET: 'methodGet',
  POST: 'methodPost',
  PUT: 'methodPost',
  PATCH: 'methodPost',
  DELETE: 'methodDelete',
  HEAD: 'methodGet',
  OPTIONS: 'methodGet',
};

/**
 * API Debug — Insomnia-shaped, deliberately small: one request bar, request
 * pane on the left, response pane on the right, with a draggable divider
 * between them. HTTP/HTTPS only, straight through the Rust reqwest command.
 */
export default function ApiDebug() {
  const { t } = useTranslation();
  const [httpState, setHttpState] = usePersistentState<HttpState>(
    'tool:api-debug:http',
    DEFAULT_HTTP_STATE,
    isHttpState,
  );
  const [history, setHistory] = usePersistentState<HttpHistoryEntry[]>(
    'tool:api-debug:history',
    [],
    isHistoryEntry<HttpHistoryEntry>(isHttpState),
  );
  const [split, setSplit] = usePersistentState<number>('tool:api-debug:split', SPLIT_DEFAULT, isSplitRatio);

  const [loading, setLoading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reply, setReply] = useState<HttpReply | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  const shellRef = useRef<HTMLDivElement | null>(null);
  const paneRowRef = useRef<HTMLDivElement | null>(null);

  const patchHttp = (patch: Partial<HttpState>) => setHttpState((prev) => ({ ...prev, ...patch }));

  // A stored list can predate the newest-first cap (or be hand-edited):
  // normalize it once so the menu and the persisted copy obey the same
  // "20 newest, ordered by send time" rule. Identity-compare to avoid a
  // pointless localStorage write on every launch.
  useEffect(() => {
    setHistory((prev) => {
      const next = normalizeHistory(prev);
      const unchanged = next.length === prev.length && next.every((entry, index) => entry === prev[index]);
      return unchanged ? prev : next;
    });
  }, [setHistory]);

  const sendHttp = async () => {
    if (loading) {
      return;
    }
    const url = httpState.url.trim();
    if (!url) {
      message.warning(t('apiDebug.urlRequired'));
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      message.warning(t('apiDebug.urlInvalid'));
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      message.warning(t('apiDebug.urlSchemeInvalid'));
      return;
    }
    const body = resolveHttpBody(httpState);
    const spec = {
      method: httpState.method,
      url,
      headers: httpState.headers
        .filter((header) => header.enabled && header.key)
        .map((header) => ({ name: header.key, value: header.value })),
      body: body?.text ? body.text : null,
      bodyContentType: body?.contentType ?? null,
      timeoutMs: httpState.timeoutMs,
      followRedirects: httpState.followRedirects,
    };
    setLoading(true);
    setError(null);
    try {
      const next = await invoke<HttpReply>('http_request', { spec });
      setReply(next);
      setHistory((prev) =>
        recordHistoryEntry(prev, { id: Date.now(), label: `${httpState.method} ${url}`, state: httpState }),
      );
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  };

  // Cmd/Ctrl+Enter sends from anywhere in the tool — the URL input, the body
  // editor, wherever focus sits. Capture phase so CodeMirror's own keymap
  // never sees the chord (it would race its Enter bindings against the send).
  // sendRef tracks the latest send without re-binding the listener per render
  // (ref writes belong to an effect, not to the render body).
  const sendRef = useRef(sendHttp);
  useLayoutEffect(() => {
    sendRef.current = sendHttp;
  });
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === 'Enter') {
        event.preventDefault();
        event.stopImmediatePropagation();
        sendRef.current();
      }
    };
    shell.addEventListener('keydown', onKeyDown, true);
    return () => shell.removeEventListener('keydown', onKeyDown, true);
  }, []);

  const copyCurl = () => {
    const curl = buildCurl(httpState);
    navigator.clipboard.writeText(curl).then(
      () => message.success(t('apiDebug.curlCopied')),
      () => message.error(t('action.copyFailed')),
    );
  };

  const historyItems: MenuProps['items'] =
    history.length > 0
      ? [
          ...history.map((entry) => ({ key: entry.id, label: entry.label, title: entry.label })),
          { type: 'divider' },
          { key: 'clear', danger: true, label: t('apiDebug.clearHistory') },
        ]
      : [{ key: 'empty', label: t('apiDebug.historyEmpty'), disabled: true }];

  const onHistoryMenuClick: MenuProps['onClick'] = ({ key }) => {
    if (key === 'clear') {
      setHistory([]);
      return;
    }
    const entry = history.find((item) => String(item.id) === key);
    if (entry) {
      setHttpState(entry.state);
    }
  };

  // ---- draggable divider between the request and response panes ----

  const onSplitterPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  };
  const onSplitterPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging || !paneRowRef.current) {
      return;
    }
    const rect = paneRowRef.current.getBoundingClientRect();
    setSplit(clampSplit(((event.clientX - rect.left) / rect.width) * 100));
  };
  const onSplitterPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };
  const onSplitterKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      const step = event.shiftKey ? 5 : 2;
      setSplit((prev) => clampSplit(prev + (event.key === 'ArrowRight' ? step : -step)));
    }
  };

  return (
    <ToolLayout>
      <div className="fw-tool-stack" ref={shellRef}>
        <div className="fw-tool-editorShell">
          <div className="fw-tool-toolbar">
            <div className={styles.requestBar}>
              <Select
                value={httpState.method}
                onChange={(method) => patchHttp({ method })}
                options={HTTP_METHODS.map((method) => ({ value: method, label: method }))}
                popupMatchSelectWidth={false}
                className={`${styles.methodSelect} ${styles[METHOD_COLOR[httpState.method] ?? ''] ?? ''}`}
                aria-label={t('apiDebug.method')}
              />
              <Input
                value={httpState.url}
                onChange={(event) => patchHttp({ url: event.target.value })}
                onPressEnter={sendHttp}
                placeholder={t('apiDebug.urlPlaceholder')}
                allowClear
                className={styles.urlInput}
                aria-label={t('apiDebug.url')}
              />
              <Tooltip title={t('apiDebug.copyCurl')}>
                <Button
                  type="text"
                  icon={<CodeOutlined />}
                  className="fw-tool-iconDangerButton"
                  aria-label={t('apiDebug.copyCurl')}
                  disabled={!httpState.url.trim()}
                  onClick={copyCurl}
                />
              </Tooltip>
              <Dropdown
                menu={{ items: historyItems, onClick: onHistoryMenuClick }}
                trigger={['click']}
                placement="bottomRight"
                open={history.length > 0 ? historyOpen : false}
                onOpenChange={setHistoryOpen}
              >
                <Tooltip title={t('apiDebug.history')}>
                  <Button
                    type="text"
                    icon={<HistoryOutlined />}
                    className="fw-tool-iconDangerButton"
                    aria-label={t('apiDebug.history')}
                    aria-haspopup="menu"
                    aria-expanded={historyOpen}
                  />
                </Tooltip>
              </Dropdown>
              <Button
                type="primary"
                icon={<SendOutlined />}
                loading={loading}
                onClick={sendHttp}
                className={styles.sendButton}
              >
                {t('apiDebug.send')}
              </Button>
            </div>
          </div>

          <div className={dragging ? `${styles.paneRow} ${styles.paneRowDragging}` : styles.paneRow} ref={paneRowRef}>
            <div className={styles.requestPane} style={{ width: `${split}%` }}>
              <HttpPanel state={httpState} onPatch={patchHttp} />
            </div>
            <div
              className="fw-tool-divider"
              role="separator"
              aria-orientation="vertical"
              aria-label={t('apiDebug.splitter')}
              aria-valuenow={Math.round(split)}
              aria-valuemin={SPLIT_MIN}
              aria-valuemax={SPLIT_MAX}
              aria-valuetext={`${Math.round(split)}%`}
              tabIndex={0}
              onPointerDown={onSplitterPointerDown}
              onPointerMove={onSplitterPointerMove}
              onPointerUp={onSplitterPointerUp}
              onPointerCancel={onSplitterPointerUp}
              onKeyDown={onSplitterKeyDown}
            >
              <div className="fw-tool-dividerGrip" />
            </div>
            <div className={styles.responseOuter}>
              <ResponsePanel loading={loading} error={error} reply={reply} />
            </div>
          </div>
        </div>
      </div>
    </ToolLayout>
  );
}
