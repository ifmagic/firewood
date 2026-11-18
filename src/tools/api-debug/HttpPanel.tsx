import { useState } from 'react';
import { Button, InputNumber, Segmented, Switch, Tabs, message } from 'antd';
import { useTranslation } from 'react-i18next';
import EditorContextMenu from '../../components/EditorContextMenu';
import { useCodemirror } from '../../hooks/useCodemirror';
import { KeyValueEditor, QueryParamsEditor } from './KeyValueEditor';
import { splitUrlQuery, tryParseJson, withTrailingEmpty, type BodyType, type HttpState } from './utils';
import styles from './ApiDebug.module.css';

interface HttpPanelProps {
  state: HttpState;
  onPatch: (patch: Partial<HttpState>) => void;
}

/**
 * The body CodeMirror, as its own component: useCodemirror creates the
 * EditorView exactly once per mount (empty deps), so the host div must be in
 * the tree when the hook mounts. Keeping the editor here means it mounts
 * fresh whenever the user switches Body to json/raw — including from the
 * default 'none', where no host exists yet.
 */
function RequestBodyEditor({ state, onPatch }: HttpPanelProps) {
  const { t } = useTranslation();
  const [hasSelection, setHasSelection] = useState(false);

  const editorLanguage = state.bodyType === 'json' ? ('json' as const) : ('plaintext' as const);
  const { hostRef, viewRef } = useCodemirror({
    value: state.bodyText,
    onChange: (bodyText) => onPatch({ bodyText }),
    variant: 'code',
    language: editorLanguage,
    wrap: false,
    placeholder: t('apiDebug.bodyPlaceholder'),
    searchSessionKey: () => 'tool:api-debug:bodySearch',
    onUpdate: (update) => {
      if (!update.docChanged && !update.selectionSet) {
        return;
      }
      const next = update.state.selection.ranges.some((range) => !range.empty);
      setHasSelection((prev) => (prev === next ? prev : next));
    },
  });

  return (
    <EditorContextMenu viewRef={viewRef} hasSelection={hasSelection}>
      <div ref={hostRef} className="fw-cm-host" />
    </EditorContextMenu>
  );
}

/**
 * HTTP request editor: Params (a live projection of the URL query), Headers,
 * Body (JSON / form / raw, CodeMirror for text) and Settings (timeout,
 * redirects) — the four Insomnia request tabs, nothing more. Tabs carry a
 * count badge of enabled non-empty rows so what is configured is visible at
 * a glance.
 */
export function HttpPanel({ state, onPatch }: HttpPanelProps) {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState('params');

  const withCount = (label: string, count: number) => (
    <span className={styles.tabLabel}>
      {label}
      {count > 0 && <span className={styles.tabCount}>{count}</span>}
    </span>
  );
  const paramCount = splitUrlQuery(state.url).rows.filter((row) => row.enabled && row.key !== '').length;
  const headerCount = state.headers.filter((row) => row.enabled && row.key !== '').length;

  const formatJsonBody = () => {
    if (!state.bodyText.trim()) {
      return;
    }
    const parsed = tryParseJson(state.bodyText);
    if (!parsed.ok) {
      message.warning(t('apiDebug.bodyJsonInvalid', { error: parsed.error }));
      return;
    }
    onPatch({ bodyText: JSON.stringify(parsed.value, null, 2) });
  };

  return (
    <Tabs
      activeKey={activeTab}
      onChange={setActiveTab}
      size="small"
      className={styles.requestTabs}
      items={[
        {
          key: 'params',
          label: withCount(t('apiDebug.tabParams'), paramCount),
          children: (
            <div className={styles.tabScroll}>
              <QueryParamsEditor
                url={state.url}
                onChange={(url) => onPatch({ url })}
                enableLabel={t('apiDebug.enableRow')}
                removeLabel={t('apiDebug.removeRow')}
              />
            </div>
          ),
        },
        {
          key: 'headers',
          label: withCount(t('apiDebug.tabHeaders'), headerCount),
          children: (
            <div className={styles.tabScroll}>
              <KeyValueEditor
                rows={withTrailingEmpty(state.headers)}
                onChange={(headers) => onPatch({ headers })}
                keyPlaceholder={t('apiDebug.headerKeyPlaceholder')}
                valuePlaceholder={t('apiDebug.headerValuePlaceholder')}
                enableLabel={t('apiDebug.enableRow')}
                removeLabel={t('apiDebug.removeRow')}
              />
            </div>
          ),
        },
        {
          key: 'body',
          label: t('apiDebug.tabBody'),
          children: (
            <div className={styles.bodyTab}>
              <div className={styles.bodyTabActions}>
                <Segmented
                  size="small"
                  aria-label={t('apiDebug.bodyType')}
                  value={state.bodyType}
                  onChange={(next) => onPatch({ bodyType: next as BodyType })}
                  options={[
                    { label: t('apiDebug.bodyNone'), value: 'none' },
                    { label: t('apiDebug.bodyJson'), value: 'json' },
                    { label: t('apiDebug.bodyForm'), value: 'form' },
                    { label: t('apiDebug.bodyRaw'), value: 'raw' },
                  ]}
                />
                {state.bodyType === 'json' && (
                  <Button size="small" type="text" className={styles.formatButton} onClick={formatJsonBody}>
                    {t('apiDebug.formatJson')}
                  </Button>
                )}
              </div>
              {state.bodyType === 'none' && <div className={styles.bodyNoneHint}>{t('apiDebug.bodyNoneHint')}</div>}
              {state.bodyType === 'form' && (
                <div className={styles.tabScroll}>
                  <KeyValueEditor
                    rows={withTrailingEmpty(state.bodyForm)}
                    onChange={(bodyForm) => onPatch({ bodyForm })}
                    keyPlaceholder={t('apiDebug.formKeyPlaceholder')}
                    valuePlaceholder={t('apiDebug.valuePlaceholder')}
                    enableLabel={t('apiDebug.enableRow')}
                    removeLabel={t('apiDebug.removeRow')}
                  />
                </div>
              )}
              {(state.bodyType === 'json' || state.bodyType === 'raw') && (
                <RequestBodyEditor state={state} onPatch={onPatch} />
              )}
            </div>
          ),
        },
        {
          key: 'settings',
          label: t('apiDebug.tabSettings'),
          children: (
            <div className={styles.settingsTab}>
              <label className={styles.settingsLabel} htmlFor="api-debug-timeout">
                {t('apiDebug.timeout')}
              </label>
              <InputNumber
                id="api-debug-timeout"
                min={100}
                max={300_000}
                step={100}
                value={state.timeoutMs}
                onChange={(value) => onPatch({ timeoutMs: value ?? 30_000 })}
                addonAfter={t('apiDebug.timeoutUnit')}
                className={styles.timeoutInput}
              />
              <div className={styles.settingsRow}>
                <Switch
                  size="small"
                  checked={state.followRedirects}
                  onChange={(followRedirects) => onPatch({ followRedirects })}
                  aria-label={t('apiDebug.followRedirects')}
                />
                <span className={styles.settingsText}>{t('apiDebug.followRedirects')}</span>
              </div>
            </div>
          ),
        },
      ]}
    />
  );
}
