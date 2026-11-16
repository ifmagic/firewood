import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Input } from 'antd';
import { DeleteOutlined } from '@ant-design/icons';
import { useTranslation } from 'react-i18next';
import { applyUrlQuery, emptyKeyValue, splitUrlQuery, withTrailingEmpty, type KeyValue } from './utils';
import styles from './ApiDebug.module.css';

interface KeyValueEditorProps {
  rows: KeyValue[];
  onChange: (next: KeyValue[]) => void;
  /** Visible placeholder + screen-reader label stem for the name cell. */
  keyPlaceholder: string;
  /** Visible placeholder + screen-reader label stem for the value cell. */
  valuePlaceholder: string;
  /** Announcement for the enabled checkbox, shown in aria-label. */
  enableLabel: string;
  removeLabel: string;
}

/**
 * Insomnia-style key/value row table. Rows carry their own enabled state so
 * a header can be kept but turned off; typing into the last row appends a
 * fresh empty row (the "+" affordance is the empty row itself, so adding
 * never needs a click). Empty rows are kept in state and filtered only at
 * send time.
 */
export function KeyValueEditor({
  rows,
  onChange,
  keyPlaceholder,
  valuePlaceholder,
  enableLabel,
  removeLabel,
}: KeyValueEditorProps) {
  const update = (index: number, patch: Partial<KeyValue>) => {
    const next = rows.map((row, i) => (i === index ? { ...row, ...patch } : row));
    // Typing into the final row grows the table, Postman-style.
    if (index === rows.length - 1) {
      const last = next[next.length - 1];
      if (last && (last.key !== '' || last.value !== '')) {
        next.push(emptyKeyValue());
      }
    }
    onChange(next);
  };

  const remove = (index: number) => {
    // A delete must never strand the table without its add-row: the empty
    // bottom row is the only way to grow the table (Insomnia model), so it
    // always comes back — deleting it is how "cannot add headers anymore"
    // happened. The filter alone drops it whenever the last row is removed.
    onChange(withTrailingEmpty(rows.filter((_, i) => i !== index)));
  };

  return (
    <div className={styles.kvTable}>
      {rows.map((row, index) => {
        // Placeholders vanish once a row has content, so the cells get stable
        // labels. They stay ordinal-only: a label that follows the typed key
        // would rename the field under the screen reader mid-edit.
        const cellLabel = `${index + 1}`;
        const rowName = row.key || cellLabel;
        return (
          <div className={styles.kvRow} key={index}>
            <Input
              className={styles.kvKey}
              placeholder={keyPlaceholder}
              aria-label={`${keyPlaceholder} ${cellLabel}`}
              value={row.key}
              onChange={(event) => update(index, { key: event.target.value })}
            />
            <Input
              className={styles.kvValue}
              placeholder={valuePlaceholder}
              aria-label={`${valuePlaceholder} ${cellLabel}`}
              value={row.value}
              onChange={(event) => update(index, { value: event.target.value })}
            />
            <Checkbox
              checked={row.enabled}
              onChange={(event) => update(index, { enabled: event.target.checked })}
              aria-label={`${enableLabel} ${rowName}`}
              className={styles.kvEnabled}
            />
            <Button
              type="text"
              danger
              icon={<DeleteOutlined />}
              className={styles.kvRemove}
              aria-label={`${removeLabel} ${rowName}`}
              onClick={() => remove(index)}
            />
          </div>
        );
      })}
    </div>
  );
}

/**
 * The Params tab is a live projection of the URL query: edits rewrite the
 * URL, URL edits rewrite the rows. The lastEmitted ref breaks the otherwise
 * infinite loop — the parent's url update coming back through props must not
 * clobber the row the user is typing in.
 */
export function QueryParamsEditor({
  url,
  onChange,
  enableLabel,
  removeLabel,
}: {
  url: string;
  onChange: (nextUrl: string) => void;
  enableLabel: string;
  removeLabel: string;
}) {
  const { t } = useTranslation();
  const lastEmittedRef = useRef<string | null>(null);
  const [rows, setRows] = useState<KeyValue[]>(() => withTrailingEmpty(splitUrlQuery(url).rows));

  useEffect(() => {
    if (url === lastEmittedRef.current) {
      return;
    }
    setRows(withTrailingEmpty(splitUrlQuery(url).rows));
  }, [url]);

  const commit = (next: KeyValue[]) => {
    setRows(next);
    const { base } = splitUrlQuery(url);
    const nextUrl = applyUrlQuery(base, next);
    lastEmittedRef.current = nextUrl;
    onChange(nextUrl);
  };

  return (
    <KeyValueEditor
      rows={rows}
      onChange={commit}
      keyPlaceholder={t('apiDebug.keyPlaceholder')}
      valuePlaceholder={t('apiDebug.valuePlaceholder')}
      enableLabel={enableLabel}
      removeLabel={removeLabel}
    />
  );
}
