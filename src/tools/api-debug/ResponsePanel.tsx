import { useMemo } from 'react';
import { Alert, Button, Spin, Tabs, Tooltip, message } from 'antd';
import { CopyOutlined, SaveOutlined } from '@ant-design/icons';
import { save } from '@tauri-apps/plugin-dialog';
import { writeFile } from '@tauri-apps/plugin-fs';
import { useTranslation } from 'react-i18next';
import EmptyState from '../../components/EmptyState';
import { useCodemirror } from '../../hooks/useCodemirror';
import { INLINE_BODY_LIMIT, formatBytes, formatMillis, inlineResponseBody, type HttpReply } from './utils';
import styles from './ApiDebug.module.css';

interface ResponsePanelProps {
  loading: boolean;
  error: string | null;
  reply: HttpReply | null;
}

function ResponseBodyEditor({ text, language }: { text: string; language: 'json' | 'plaintext' }) {
  const { hostRef } = useCodemirror({
    value: text,
    readOnly: true,
    variant: 'code',
    language,
    wrap: true,
    searchSessionKey: () => 'tool:api-debug:responseSearch',
  });
  return (
    <div className={styles.cmShell}>
      <div ref={hostRef} className="fw-cm-host" />
    </div>
  );
}

function extForContentType(contentType: string | null): string {
  const mime = (contentType ?? '').split(';')[0].trim().toLowerCase();
  const map: Record<string, string> = {
    'application/json': 'json',
    'text/html': 'html',
    'text/plain': 'txt',
    'text/css': 'css',
    'application/pdf': 'pdf',
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
    'application/zip': 'zip',
    'application/gzip': 'gz',
  };
  return map[mime] ?? 'bin';
}

function PlainRows({ rows }: { rows: { name: string; value: string }[] }) {
  if (rows.length === 0) {
    return <div className={styles.plainRowsEmpty}>&mdash;</div>;
  }
  return (
    <div className={styles.plainRows}>
      {rows.map((row, index) => (
        <div className={styles.plainRow} key={`${row.name}-${index}`}>
          <span className={styles.plainRowName}>{row.name}</span>
          <span className={styles.plainRowValue}>{row.value}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * Insomnia-style response area: status pill + time + size strip on top, then
 * Body / Headers tabs. Errors replace the panel with an Alert so the failure
 * reason is never hidden behind a status code.
 */
export function ResponsePanel({ loading, error, reply }: ResponsePanelProps) {
  const { t } = useTranslation();

  const bodyInfo = useMemo(() => {
    const raw = reply?.bodyText ?? null;
    const text = raw ? inlineResponseBody(raw, reply?.contentType ?? null) : null;
    const language: 'json' | 'plaintext' =
      raw && reply?.contentType && /json/i.test(reply.contentType) ? 'json' : 'plaintext';
    return { text, language };
  }, [reply]);

  const copyBody = () => {
    if (!bodyInfo.text) {
      return;
    }
    navigator.clipboard.writeText(bodyInfo.text).then(
      () => message.success(t('action.copied')),
      () => message.error(t('action.copyFailed')),
    );
  };

  const saveBinary = async () => {
    const base64 = reply?.bodyBase64;
    if (!base64) {
      return;
    }
    try {
      const path = await save({
        defaultPath: `response.${extForContentType(reply?.contentType ?? null)}`,
      });
      if (!path) {
        return;
      }
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      await writeFile(path, bytes);
      message.success(t('apiDebug.bodySaved'));
    } catch (err) {
      message.error(t('apiDebug.saveFailed', { error: String(err) }));
    }
  };

  if (loading) {
    return (
      <div className={styles.responseFill} role="status">
        <Spin />
        <div className={styles.loadingText}>{t('apiDebug.sending')}</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className={styles.responseFill}>
        <Alert
          type="error"
          showIcon
          message={t('apiDebug.errorTitle')}
          description={<span className={styles.errorDetail}>{error}</span>}
        />
      </div>
    );
  }

  if (!reply) {
    return (
      <div className={styles.responseFill}>
        <EmptyState title={t('apiDebug.emptyHint')} />
      </div>
    );
  }

  const statusClass = reply.status < 300 ? styles.statusOk : reply.status < 400 ? styles.statusWarn : styles.statusBad;

  return (
    <div className={styles.responsePane}>
      <div className={styles.responseStrip}>
        <span
          className={`${styles.statusPill} ${statusClass}`}
          role="status"
          aria-live="polite"
          aria-label={`HTTP ${reply.status} ${reply.reason}`}
        >
          {`${reply.status} ${reply.reason}`.trim()}
        </span>
        <span className={styles.metaText}>
          {t('apiDebug.time')} {formatMillis(reply.timeMs)}
        </span>
        <span className={styles.metaText}>
          {t('apiDebug.size')} {formatBytes(reply.size)}
        </span>
        {reply.finalUrl && (
          <span className={styles.finalUrl} title={reply.finalUrl}>
            {reply.finalUrl}
          </span>
        )}
        <span className={styles.stripActions}>
          {reply.truncated && (
            <span className={`${styles.flagPill} ${styles.statusWarn}`}>{t('apiDebug.truncated')}</span>
          )}
          {bodyInfo.text && (
            <Tooltip title={t('apiDebug.copyBody')}>
              <Button
                type="text"
                icon={<CopyOutlined />}
                className="fw-tool-iconDangerButton"
                aria-label={t('apiDebug.copyBody')}
                onClick={copyBody}
              />
            </Tooltip>
          )}
          {reply.bodyBase64 && (
            <Tooltip title={t('apiDebug.saveBody')}>
              <Button
                type="text"
                icon={<SaveOutlined />}
                className="fw-tool-iconDangerButton"
                aria-label={t('apiDebug.saveBody')}
                onClick={saveBinary}
              />
            </Tooltip>
          )}
        </span>
      </div>
      <Tabs
        size="small"
        className={styles.responseTabs}
        items={[
          {
            key: 'body',
            label: t('apiDebug.responseBody'),
            children: reply.bodyBase64 ? (
              <div className={styles.binaryBody}>
                <div className={styles.binaryText}>{t('apiDebug.binaryHint')}</div>
                <Button icon={<SaveOutlined />} onClick={saveBinary}>
                  {t('apiDebug.saveBody')}
                </Button>
              </div>
            ) : bodyInfo.text && bodyInfo.text.length <= INLINE_BODY_LIMIT ? (
              <ResponseBodyEditor text={bodyInfo.text} language={bodyInfo.language} />
            ) : bodyInfo.text ? (
              <div className={styles.hugeBody}>
                <div className={styles.hugeBodyNote}>{t('apiDebug.hugeBodyNote')}</div>
                <pre className={styles.hugePre}>{bodyInfo.text}</pre>
              </div>
            ) : (
              <div className={styles.responseFill}>
                <EmptyState title={t('apiDebug.noBody')} />
              </div>
            ),
          },
          {
            key: 'headers',
            label: t('apiDebug.responseHeaders'),
            children: (
              <div className={styles.tabScroll}>
                <PlainRows rows={reply.headers} />
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}
