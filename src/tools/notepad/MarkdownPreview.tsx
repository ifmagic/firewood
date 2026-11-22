import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { CheckOutlined, CopyOutlined } from '@ant-design/icons';
import { Button, message } from 'antd';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import { openUrl as openExternal } from '@tauri-apps/plugin-opener';
import EmptyState from '../../components/EmptyState';
import { CODE_FONT } from '../../hooks/useCodemirror';

interface MarkdownPreviewProps {
  content: string;
  /** Editor font size (shared FontSizeControl) — the preview scales with it. */
  fontSize: number;
}

// Only these schemes may leave the app. Everything else (relative paths, javascript:, data:)
// would either break the webview or escape the local-first trust boundary, so those anchors
// render without a navigable href.
const EXTERNAL_LINK = /^(https?:|mailto:)/i;

// GitHub READMEs are full of raw HTML — centered badge stacks (<p align="center"><a><img>),
// <picture><source> light/dark variants — which react-markdown does not render by default.
// rehype-raw parses it; rehype-sanitize then keeps the document safe (script elements, event
// handlers and javascript: URLs never pass). The default schema already allows the badge
// vocabulary (picture/source/details/summary, align, http(s) src); the two extensions below:
// - 'className' on every element: GFM task lists mark ul/li (contains-task-list /
//   task-list-item) and the default strips all classes, which would break their styling.
// - img srcSet/sizes/width/height: README badges size themselves with these.
const sanitizeSchema: typeof defaultSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    '*': [...(defaultSchema.attributes?.['*'] ?? []), 'className'],
    img: [...(defaultSchema.attributes?.img ?? []), 'srcSet', 'sizes', 'width', 'height'],
  },
};

function externalHref(href: string | undefined): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  const withScheme = trimmed.startsWith('www.') ? `https://${trimmed}` : trimmed;
  return EXTERNAL_LINK.test(withScheme) ? withScheme : undefined;
}

// Plain-text content of a code block (the copy payload) plus the fenced language label.
// Walks the React children instead of the hast node: the same walker covers markdown
// fences (pre > code.language-x) and raw-HTML <pre> blocks injected by rehype-raw.
function inspectPreChildren(children: ReactNode): { language: string | null; text: string } {
  let language: string | null = null;
  const visit = (child: ReactNode): string => {
    if (child === null || child === undefined || typeof child === 'boolean') return '';
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    if (Array.isArray(child)) return child.map(visit).join('');
    const props = (child as { props?: { className?: unknown; children?: ReactNode } }).props;
    if (language === null && typeof props?.className === 'string') {
      const matched = /language-([\w+#.-]+)/.exec(props.className);
      if (matched) language = matched[1];
    }
    return visit(props?.children);
  };
  const text = visit(children);
  // visit() mutates the closure's `language` — it must run before the value is read
  // (object shorthand would capture the pre-walk null otherwise). GitHub's copy also
  // drops the single trailing newline every fenced block carries.
  return { language, text: text.replace(/\n$/, '') };
}

// GitHub-style copy control on every code block: icon swap + color feedback for 1.6s.
function CodeCopyButton({ text }: { text: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  // The revert timeout outlives the button when the preview closes mid-feedback.
  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = () => {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => {
        message.error(t('notepad.copyFailed'));
      });
  };

  return (
    <Button
      type="text"
      className={`firewood-notepad-codeCopyButton${copied ? ' isCopied' : ''}`}
      icon={copied ? <CheckOutlined /> : <CopyOutlined />}
      title={copied ? t('notepad.codeCopied') : t('notepad.copyCode')}
      aria-label={copied ? t('notepad.codeCopied') : t('notepad.copyCode')}
      aria-pressed={copied}
      onClick={handleCopy}
    />
  );
}

/**
 * Rendered Markdown view for a notepad tab (VS Code-style preview). Lazy-loaded
 * by the notepad so react-markdown/remark-gfm stay out of the tool's initial
 * chunk. Styling lives in notepad.css (scoped under .firewood-notepad-preview).
 */
export default function MarkdownPreview({ content, fontSize }: MarkdownPreviewProps) {
  const { t } = useTranslation();

  if (!content.trim()) {
    // Same centering treatment as the no-tabs stage; the grid fills the pane so the
    // EmptyState centers vertically instead of sitting at the top of the column.
    return (
      <div className="firewood-notepad-preview firewood-notepad-previewEmpty">
        <EmptyState title={t('notepad.previewEmpty')} hint={t('notepad.previewEmptyHint')} />
      </div>
    );
  }

  return (
    <div
      className="firewood-notepad-preview"
      style={{ fontSize: `${fontSize}px`, '--fw-md-code-font': CODE_FONT } as CSSProperties}
    >
      <div className="firewood-notepad-previewBody">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[rehypeRaw, [rehypeSanitize, sanitizeSchema]]}
          components={{
            a: ({ href, children }) => {
              const url = externalHref(href);
              return (
                <a
                  href={url}
                  onClick={(event) => {
                    // The webview must never navigate away from the app: swallow every
                    // click, and only http(s)/mailto leave through the OS opener.
                    event.preventDefault();
                    if (!url) return;
                    void openExternal(url).catch((error) => {
                      message.error(t('notepad.openLinkFailed', { error: String(error) }));
                    });
                  }}
                >
                  {children}
                </a>
              );
            },
            img: ({ src, alt }) => (
              <img src={typeof src === 'string' ? src : undefined} alt={alt ?? ''} loading="lazy" />
            ),
            // GitHub-style code block: slim header (language label + copy button) above
            // the scrollable code surface. Every markdown fence and every raw-HTML
            // <pre> routes through here, so all block code gets the copy affordance —
            // inline code never does (no pre ancestor).
            pre: ({ children, className }) => {
              const { language, text } = inspectPreChildren(children);
              return (
                <div className="firewood-notepad-codeBlock">
                  <div className="firewood-notepad-codeHead">
                    {language && <span className="firewood-notepad-codeLang">{language}</span>}
                    <CodeCopyButton text={text} />
                  </div>
                  <pre className={className}>{children}</pre>
                </div>
              );
            },
          }}
        >
          {content}
        </ReactMarkdown>
      </div>
    </div>
  );
}
