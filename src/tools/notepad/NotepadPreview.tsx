import type { CSSProperties, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import EmptyState from '../../components/EmptyState';
import { CODE_FONT } from '../../hooks/useCodemirror';
import { formatJsonText } from '../../utils/jsonText';
import type { PreviewKind } from './helpers';
import MarkdownPreview from './MarkdownPreview';

const JSON_TOKEN_SOURCE = /("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(?:true|false|null)\b/;

function highlightJsonLine(line: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const token = new RegExp(JSON_TOKEN_SOURCE, 'g');
  let last = 0;
  let match: RegExpExecArray | null;

  while ((match = token.exec(line)) !== null) {
    if (match.index > last) {
      nodes.push(line.slice(last, match.index));
    }

    const [raw, stringToken, colon, numberToken] = match;
    if (stringToken !== undefined) {
      nodes.push(
        <span key={nodes.length} className={colon ? 'firewood-notepad-jsonKey' : 'firewood-notepad-jsonString'}>
          {stringToken}
        </span>,
      );
      if (colon) {
        nodes.push(colon);
      }
    } else if (numberToken !== undefined) {
      nodes.push(
        <span key={nodes.length} className="firewood-notepad-jsonNumber">
          {raw}
        </span>,
      );
    } else {
      nodes.push(
        <span key={nodes.length} className="firewood-notepad-jsonLiteral">
          {raw}
        </span>,
      );
    }

    last = match.index + raw.length;
  }

  if (last < line.length) {
    nodes.push(line.slice(last));
  }

  return nodes;
}

function JsonPreview({ content, fontSize }: { content: string; fontSize: number }) {
  const formatted = formatJsonText(content);
  const lines = formatted.split('\n');

  return (
    <div
      className="firewood-notepad-preview"
      style={{ fontSize: `${fontSize}px`, '--fw-md-code-font': CODE_FONT } as CSSProperties}
    >
      <div className="firewood-notepad-jsonPreview">
        <div className="firewood-notepad-jsonCode">
          {lines.map((line, index) => (
            <div className="firewood-notepad-jsonLine" key={index}>
              <span className="firewood-notepad-jsonLineNo" aria-hidden="true">
                {index + 1}
              </span>
              <span className="firewood-notepad-jsonLineText">{highlightJsonLine(line)}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function HtmlPreview({ content }: { content: string }) {
  const { t } = useTranslation();

  return (
    <div className="firewood-notepad-preview firewood-notepad-htmlPreview">
      <iframe
        className="firewood-notepad-htmlFrame"
        title={t('notepad.previewHtmlTitle')}
        sandbox=""
        referrerPolicy="no-referrer"
        srcDoc={content}
      />
    </div>
  );
}

interface NotepadPreviewProps {
  kind: PreviewKind;
  content: string;
  fontSize: number;
}

export default function NotepadPreview({ kind, content, fontSize }: NotepadPreviewProps) {
  const { t } = useTranslation();

  if (!content.trim()) {
    return (
      <div className="firewood-notepad-preview firewood-notepad-previewEmpty">
        <EmptyState title={t('notepad.previewEmpty')} hint={t('notepad.previewEmptyHint')} />
      </div>
    );
  }

  if (kind === 'html') {
    return <HtmlPreview content={content} />;
  }

  if (kind === 'json') {
    return <JsonPreview content={content} fontSize={fontSize} />;
  }

  return <MarkdownPreview content={content} fontSize={fontSize} />;
}
