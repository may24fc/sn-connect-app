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
 * - links keep only `http:`, `https:`, single-address `mailto:` and internal page paths
 *   (never `/api` or `/auth`, including same-origin absolute URLs), and internal links
 *   never prefetch; anything else is text.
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

// Fixed origin for resolving relative hrefs exactly as the router will (WHATWG URL rules).
const PLACEHOLDER_ORIGIN = 'https://placeholder.invalid';

// Encoded `/`, `\`, `.`, `?` or `#` can make a server or router read a different path than
// the one checked; answers never need them, so such links stay text.
const ENCODED_DELIMITER = /%(?:2f|5c|2e|3f|23)/i;

/** First path segments an answer may never link to (API routes, auth flows). */
const BLOCKED_FIRST_SEGMENTS = new Set(['api', 'auth']);

// After one decode, a remaining `%XX` means the href was double-encoded.
const STILL_ENCODED = /%[0-9a-f]{2}/i;

/**
 * True when a WHATWG-resolved pathname is safe to navigate to: no encoded delimiters, no
 * empty segments, every segment decodes exactly once (no double encoding), and the first
 * segment is not `api`/`auth`.
 */
export function isSafeInternalPathname(pathname: string): boolean {
  if (ENCODED_DELIMITER.test(pathname) || pathname.includes('//')) return false;
  const segments: Array<string> = [];
  for (const segment of pathname.split('/').slice(1)) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (STILL_ENCODED.test(decoded)) return false;
    segments.push(decoded.toLowerCase());
  }
  return !BLOCKED_FIRST_SEGMENTS.has(segments[0] ?? '');
}

function currentAppOrigin(): string | null {
  return typeof window === 'undefined' ? null : window.location.origin;
}

/** The path as written, without query or fragment (`start` = where the path begins). */
function writtenPathFrom(value: string, start: number): string {
  return value.slice(start).split(/[?#]/, 1)[0] ?? '';
}

/**
 * A root-relative href (`/...`), checked against both the path as written (WHATWG drops a
 * whole `%2E` segment while resolving) and the pathname the router will resolve.
 */
function internalHref(value: string): SafeHref | null {
  if (ENCODED_DELIMITER.test(writtenPathFrom(value, 0))) return null;
  let resolved: URL;
  try {
    resolved = new URL(value, PLACEHOLDER_ORIGIN);
  } catch {
    return null;
  }
  // `//host` and `/\host` resolve to another host: protocol-relative, not internal.
  if (resolved.origin !== PLACEHOLDER_ORIGIN) return null;
  return isSafeInternalPathname(resolved.pathname) ? { kind: 'internal', href: value } : null;
}

/** A same-origin absolute URL navigates inside the app, so it gets the internal rules. */
function sameOriginHref(value: string, url: URL): SafeHref | null {
  // The written path starts at the first `/`, `\`, `?` or `#` after `scheme://host[:port]`.
  const authorityStart = value.indexOf('//') + 2;
  const pathOffset = value.slice(authorityStart).search(/[/\\?#]/);
  const writtenPath = pathOffset === -1 ? '' : writtenPathFrom(value, authorityStart + pathOffset);
  if (ENCODED_DELIMITER.test(writtenPath) || !isSafeInternalPathname(url.pathname)) return null;
  return { kind: 'internal', href: `${url.pathname}${url.search}${url.hash}` };
}

/**
 * Classifies a link target, or returns null when it must render as plain text.
 * `appOrigin` defaults to the current page origin; same-origin absolute URLs are
 * treated as internal links and go through the same path check.
 */
export function toSafeHref(
  href: string | undefined,
  appOrigin: string | null = currentAppOrigin()
): SafeHref | null {
  const value = href?.trim();
  if (!value) return null;
  if (value.startsWith('/')) return internalHref(value);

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
  if (appOrigin && url.origin === appOrigin) return sameOriginHref(value, url);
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
  /**
   * Called after the displayed markdown changes (each throttled parse and the final one),
   * when its new height is in the DOM. Chats use it to keep the latest line in view.
   */
  onRender?: (() => void) | undefined;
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
  onRender,
}: MarkdownContentProps): React.ReactNode {
  const parsedContent = useThrottledContent(content, streaming);
  const onRenderRef = React.useRef(onRender);
  onRenderRef.current = onRender;

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run only when the displayed text changes; the callback is read from a ref
  React.useEffect(() => {
    onRenderRef.current?.();
  }, [parsedContent]);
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
