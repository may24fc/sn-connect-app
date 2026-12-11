'use client';

import { Square, SquareCheck } from 'lucide-react';
import * as React from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AppLink } from '../primitives/app-link';
import { cn } from './cn';
import { remarkLiteralCitations, remarkSoftBreaks } from './markdown-plugins';

/**
 * AI answers can echo documents and meeting notes, so the markdown is untrusted:
 * - raw HTML is never rendered (react-markdown's default; no `rehype-raw`);
 * - images render as their alt text, so no remote request fires;
 * - links keep only `http:`, `https:`, single-address `mailto:` and internal `/` page paths
 *   (never `/api` or `/auth`), and internal links never prefetch; anything else is text.
 */

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

type SafeHref = { kind: 'internal' | 'external' | 'mailto'; href: string };

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

// One address: no separators that would add recipients, no quoting or comments.
const MAIL_ADDRESS = /^[^\s@,;:<>()[\]"\\]+@[^\s@,;:<>()[\]"\\]+\.[^\s@,;:<>()[\]"\\]+$/;

/** `mailto:` with exactly one address and at most a `subject`; no cc/bcc/to/body headers. */
function isSafeMailto(value: string): boolean {
  const rest = value.slice('mailto:'.length);
  if (rest.includes('#')) return false;
  const queryStart = rest.indexOf('?');
  const rawAddress = queryStart === -1 ? rest : rest.slice(0, queryStart);
  let address: string;
  try {
    address = decodeURIComponent(rawAddress);
  } catch {
    return false;
  }
  if (hasControlCharacter(address) || !MAIL_ADDRESS.test(address)) return false;
  if (queryStart === -1) return true;
  const params = [...new URLSearchParams(rest.slice(queryStart + 1))];
  return (
    params.every(
      ([key, paramValue]) => key.toLowerCase() === 'subject' && !hasControlCharacter(paramValue)
    ) && params.length <= 1
  );
}

/** True for `/api` and `/api/...`, after dot-segment and percent-decoding normalization. */
const BLOCKED_PATH = /^\/(?:api|auth)(?:\/|$)/i;

/**
 * True for `/api` and `/auth` paths (and anything below them). The path is normalized
 * the way a server might read it before matching: percent-decoding (repeated, so double
 * encoding cannot hide a slash), backslashes as slashes, repeated slashes collapsed and
 * dot segments resolved. Anything that cannot be decoded counts as blocked.
 */
function isBlockedPath(value: string): boolean {
  let path = value;
  try {
    for (let round = 0; round < 3; round += 1) {
      const decoded = decodeURIComponent(path);
      if (decoded === path) break;
      path = decoded;
    }
    path = path.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    path = new URL(path, 'http://internal.invalid').pathname.replace(/\/{2,}/g, '/');
  } catch {
    return true;
  }
  return BLOCKED_PATH.test(path);
}

/** Classifies a link target, or returns null when it must render as plain text. */
export function toSafeHref(href: string | undefined): SafeHref | null {
  const value = href?.trim();
  if (!value) return null;
  if (value.startsWith('/')) {
    // `//host` and `/\host` are protocol-relative in browsers, so they are not internal.
    if (value.startsWith('//') || value.startsWith('/\\')) return null;
    // API and auth routes are not pages to send a reader to (e.g. an OAuth start or
    // sign-out route), so links to them stay text.
    if (isBlockedPath(value)) return null;
    return { kind: 'internal', href: value };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) return null;
  if (url.protocol === 'mailto:') {
    return isSafeMailto(value) ? { kind: 'mailto', href: value } : null;
  }
  return { kind: 'external', href: value };
}

const linkClassName =
  'font-medium text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary dark:text-primary-300 dark:decoration-primary-300/50 dark:hover:decoration-primary-300';

const headingBase = 'font-semibold tracking-tight text-foreground';

// Module-level so the streaming path (many renders per second) reuses the same objects.
const remarkPlugins = [remarkGfm, remarkLiteralCitations, remarkSoftBreaks];

const components: Components = {
  h1: ({ node: _node, ...props }) => (
    <h1 className={cn(headingBase, 'mb-3 mt-6 text-lg leading-7')} {...props} />
  ),
  h2: ({ node: _node, ...props }) => (
    <h2 className={cn(headingBase, 'mb-2 mt-6 text-base leading-6')} {...props} />
  ),
  h3: ({ node: _node, ...props }) => (
    <h3 className={cn(headingBase, 'mb-2 mt-5 text-sm leading-6')} {...props} />
  ),
  h4: ({ node: _node, ...props }) => (
    <h4
      className={cn(headingBase, 'mb-1.5 mt-4 text-sm leading-6 text-foreground/85')}
      {...props}
    />
  ),
  h5: ({ node: _node, ...props }) => (
    <h5
      className={cn(headingBase, 'mb-1.5 mt-4 text-sm leading-6 text-foreground/85')}
      {...props}
    />
  ),
  h6: ({ node: _node, ...props }) => (
    <h6
      className={cn(headingBase, 'mb-1.5 mt-4 text-sm leading-6 text-foreground/85')}
      {...props}
    />
  ),
  p: ({ node: _node, ...props }) => <p className="my-3" {...props} />,
  ul: ({ node: _node, className, ...props }) => (
    <ul
      className={cn(
        'my-3 space-y-1.5 pl-6 marker:text-muted-foreground',
        className?.includes('contains-task-list') ? 'list-none pl-1' : 'list-disc'
      )}
      {...props}
    />
  ),
  ol: ({ node: _node, className: _className, ...props }) => (
    <ol className="my-3 list-decimal space-y-1.5 pl-6 marker:text-muted-foreground" {...props} />
  ),
  li: ({ node: _node, className: _className, ...props }) => (
    <li
      className="pl-1 [&>ol]:mb-0 [&>ol]:mt-1.5 [&>p]:my-1 [&>ul]:mb-0 [&>ul]:mt-1.5"
      {...props}
    />
  ),
  // GFM task-list checkbox: a static glyph instead of an inert form control.
  input: ({ checked, type }) => {
    if (type !== 'checkbox') return null;
    const Icon = checked ? SquareCheck : Square;
    return (
      <Icon
        role="img"
        aria-label={checked ? 'Done' : 'Not done'}
        className={cn(
          'mr-2 inline-block h-4 w-4 -translate-y-px align-middle',
          checked ? 'text-primary dark:text-primary-300' : 'text-muted-foreground'
        )}
      />
    );
  },
  blockquote: ({ node: _node, ...props }) => (
    <blockquote
      className="my-3 border-l-2 border-primary/40 pl-4 text-muted-foreground dark:border-primary-300/50"
      {...props}
    />
  ),
  hr: () => <hr className="my-6 border-0 border-t border-border" />,
  strong: ({ node: _node, ...props }) => <strong className="font-semibold" {...props} />,
  em: ({ node: _node, ...props }) => <em className="italic" {...props} />,
  del: ({ node: _node, ...props }) => <del className="line-through" {...props} />,
  pre: ({ node: _node, ...props }) => (
    <pre
      className="my-3 overflow-x-auto rounded-lg border border-border bg-muted p-4 font-mono text-xs leading-5 text-foreground [&>code]:rounded-none [&>code]:border-0 [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-[length:inherit]"
      {...props}
    />
  ),
  code: ({ node: _node, className: _className, ...props }) => (
    <code
      className="rounded border border-border/70 bg-muted px-1.5 py-0.5 font-mono text-[0.85em] text-foreground"
      {...props}
    />
  ),
  table: ({ node: _node, ...props }) => (
    <div className="my-4 w-full max-w-full overflow-x-auto rounded-lg border border-border">
      <table className="w-full border-collapse text-left text-sm" {...props} />
    </div>
  ),
  thead: ({ node: _node, ...props }) => (
    <thead className="border-b border-border bg-muted" {...props} />
  ),
  tbody: ({ node: _node, ...props }) => <tbody className="divide-y divide-border/80" {...props} />,
  // GFM column alignment arrives as an inline `textAlign` style, which overrides `text-left`.
  th: ({ node: _node, ...props }) => (
    <th
      className="whitespace-nowrap px-3 py-2 text-left font-semibold text-foreground"
      {...props}
    />
  ),
  td: ({ node: _node, ...props }) => (
    <td className="min-w-[6rem] px-3 py-2 text-left align-top" {...props} />
  ),
  a: ({ node: _node, href, children }) => {
    const safe = toSafeHref(href);
    if (!safe) return <span>{children}</span>;
    if (safe.kind === 'internal') {
      return (
        // No prefetch: merely displaying an answer must never fire a request.
        <AppLink href={safe.href} prefetch={false} className={linkClassName}>
          {children}
        </AppLink>
      );
    }
    return (
      <a
        href={safe.href}
        className={linkClassName}
        {...(safe.kind === 'external' ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
      >
        {children}
      </a>
    );
  },
  // Never fetch a remote image; show its alt text instead.
  img: ({ alt }) => (alt ? <span>{alt}</span> : null),
};

export interface MarkdownContentProps {
  content: string;
  className?: string;
  /**
   * Set while this answer is still streaming. Re-parsing the whole answer on every chunk
   * is quadratic over a stream, so parses are throttled to one per `STREAMING_PARSE_MS`
   * (always including the latest text); the final content is parsed as soon as it ends.
   */
  streaming?: boolean;
}

export const STREAMING_PARSE_MS = 120;

/** Trailing throttle: returns `content` at most once per interval while `active`. */
function useThrottledContent(content: string, active: boolean): string {
  const [shown, setShown] = React.useState(content);
  const lastParseRef = React.useRef(0);

  React.useEffect(() => {
    if (!active) {
      setShown(content);
      return;
    }
    const wait = STREAMING_PARSE_MS - (Date.now() - lastParseRef.current);
    if (wait <= 0) {
      lastParseRef.current = Date.now();
      setShown(content);
      return;
    }
    const timer = setTimeout(() => {
      lastParseRef.current = Date.now();
      setShown(content);
    }, wait);
    return () => clearTimeout(timer);
  }, [content, active]);

  return active ? shown : content;
}

/**
 * Renders AI answer markdown (CommonMark + GFM: tables, task lists, strikethrough,
 * autolinks) with design-system styling. Safe for untrusted and partially streamed text.
 */
export const MarkdownContent = React.memo(function MarkdownContent({
  content,
  className,
  streaming = false,
}: MarkdownContentProps): React.ReactNode {
  const parsedContent = useThrottledContent(content, streaming);
  // Memoized so renders between throttled parses reuse the element and skip re-parsing.
  const rendered = React.useMemo(
    () => (
      <ReactMarkdown remarkPlugins={remarkPlugins} components={components}>
        {parsedContent}
      </ReactMarkdown>
    ),
    [parsedContent]
  );

  return (
    <div
      className={cn(
        'min-w-0 break-words text-sm leading-6 [&>:first-child]:mt-0 [&>:last-child]:mb-0',
        className
      )}
    >
      {rendered}
    </div>
  );
});
