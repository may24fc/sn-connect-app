'use client';

import { Square, SquareCheck } from 'lucide-react';
import * as React from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AppLink } from '../primitives/app-link';
import { Button } from '../primitives/button';
import { cn } from './cn';
import { remarkLiteralCitations, remarkSoftBreaks } from './markdown-plugins';
import { type RemarkCitationsOptions, remarkCitations } from './remark-citations';

/**
 * AI answers can echo documents and meeting notes, so the markdown is untrusted:
 * - raw HTML is never rendered (react-markdown's default; no `rehype-raw`);
 * - images render as their alt text, so no remote request fires;
 * - links follow a strict allow-list that never looks at the host (see `toSafeHref`);
 *   anything else is text.
 */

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

// Strict link allow-list. It never compares hosts or origins: every rule reads the href as
// written, plus one WHATWG parse for the /api and /auth block.

/** `http://` or `https://` (any case) followed by a host character. */
const ABSOLUTE_HTTP = /^https?:\/\/[^/\\?#]/i;
/** `/` followed by a character that is neither `/` nor `\` (rules out `//host`, `/\host`). */
const ROOT_RELATIVE = /^\/[^/\\]/;
const MAILTO = /^mailto:/i;

/** First path segments no answer may link to, on any host (API routes, auth flows). */
const BLOCKED_FIRST_SEGMENTS = new Set(['api', 'auth']);

/** Fixed base for the one WHATWG parse; only its `pathname` is read, never its host. */
const PARSE_BASE = 'https://placeholder.invalid';

/** The path as written: after `scheme://host` for absolute links, before `?` or `#`. */
function writtenPath(value: string, isAbsolute: boolean): string {
  let path = value;
  if (isAbsolute) {
    const afterScheme = value.slice(value.indexOf('//') + 2);
    // `\` ends the host too (WHATWG reads it as `/`), so it starts the checked path.
    const pathStart = afterScheme.search(/[/\\?#]/);
    path = pathStart === -1 ? '' : afterScheme.slice(pathStart);
  }
  return path.split(/[?#]/, 1)[0] ?? '';
}

/** Rule (c): no `%`, no `\`, no `.`/`..` segment and no empty segment in the written path. */
function isPlainPath(path: string): boolean {
  if (path.includes('%') || path.includes('\\')) return false;
  return path
    .split('/')
    .slice(1)
    .every((segment, index, segments) => {
      if (segment === '.' || segment === '..') return false;
      // An empty segment is only allowed as a trailing slash.
      return segment !== '' || index === segments.length - 1;
    });
}

/** Rule (d): the parsed path must not start with `/api` or `/auth`, whatever the host. */
function isBlockedPath(value: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(value, PARSE_BASE).pathname;
  } catch {
    return true;
  }
  const firstSegment = pathname.split('/')[1] ?? '';
  return BLOCKED_FIRST_SEGMENTS.has(firstSegment.toLowerCase());
}

/**
 * Classifies a link target, or returns null when it must render as plain text.
 * - Absolute: only `http://host…` or `https://host…`; rendered as an external anchor
 *   whatever the host (a link to this app's own origin is external too).
 * - Root-relative: only `/` + a character other than `/` or `\`; rendered through the
 *   router link with prefetch off.
 * - `mailto:`: one address and at most a subject.
 * Both link kinds also need a plain written path (rule c) and a parsed path that does not
 * start with `/api` or `/auth` (rule d). Everything else, including `https:/x`, `https:x`
 * and `//host`, is text.
 */
export function toSafeHref(href: string | undefined): SafeHref | null {
  const value = href?.trim();
  if (!value || hasControlCharacter(value) || /\s/.test(value)) return null;
  if (MAILTO.test(value)) return isSafeMailto(value) ? { kind: 'mailto', href: value } : null;

  const isAbsolute = ABSOLUTE_HTTP.test(value);
  if (!(isAbsolute || ROOT_RELATIVE.test(value))) return null;
  if (!isPlainPath(writtenPath(value, isAbsolute)) || isBlockedPath(value)) return null;
  return { kind: isAbsolute ? 'external' : 'internal', href: value };
}

const linkClassName =
  'font-medium text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary dark:text-primary-300 dark:decoration-primary-300/50 dark:hover:decoration-primary-300';

function renderLink(href: string | undefined, children: React.ReactNode): React.ReactNode {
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
}

const headingBase = 'font-semibold tracking-tight text-foreground';

// Module-level so the streaming path (many renders per second) reuses the same objects.
type RemarkPlugins = NonNullable<React.ComponentProps<typeof ReactMarkdown>['remarkPlugins']>;
const remarkPlugins: RemarkPlugins = [remarkGfm, remarkLiteralCitations, remarkSoftBreaks];

const CHIP_ATTRIBUTE = 'data-citation';

/** The chip `remarkCitations` marks with `data-citation`; `onChipClick` is wired per instance. */
function citationChip(
  onChipClick: ((n: number) => void) | null
): NonNullable<Components['button']> {
  return ({ node: _node, children, className: _className, type: _type, ...props }) => (
    <Button
      {...props}
      type="button"
      variant="secondary"
      size={null}
      onClick={() => onChipClick?.(Number((props as Record<string, unknown>)[CHIP_ATTRIBUTE]))}
      className="h-5 min-w-5 rounded px-1.5 align-baseline text-xs font-medium leading-none tabular-nums shadow-none"
    >
      {children}
    </Button>
  );
}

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
  a: ({ node: _node, href, children }) => renderLink(href, children),
  // Never fetch a remote image; show its alt text instead.
  img: ({ alt }) => (alt ? <span>{alt}</span> : null),
  // Raw HTML is never rendered, so the only buttons in an answer are the citation chips that
  // `remarkCitations` produces.
  button: citationChip(null),
};

/**
 * How links in an answer are treated. Left unset, every link that passes `toSafeHref` is live.
 * - `'inert'`: no link is live (a draft that has not been checked yet);
 * - `{ allowedHrefs }`: only a link whose exact href is in the set is live. The unified assistant
 *   passes the URLs that appear in a source sent for the turn, so a model cannot add a link of its
 *   own (the same rule as for citations).
 * Anything not live renders as its link text.
 */
export type MarkdownLinkPolicy = 'inert' | { allowedHrefs: ReadonlySet<string> };

/** Citation chips (see `remarkCitations`). `valid: null` leaves markers as literal text. */
export interface MarkdownCitations {
  valid: ReadonlySet<number> | null;
  onSelect: (n: number) => void;
  labelFor?: ((n: number) => string) | undefined;
}

function componentsFor(
  policy: MarkdownLinkPolicy | undefined,
  onChipClick: ((n: number) => void) | null
): Components {
  if (!(policy || onChipClick)) return components;
  return {
    ...components,
    ...(policy
      ? {
          a: ({ node: _node, href, children }) =>
            policy !== 'inert' && href !== undefined && policy.allowedHrefs.has(href.trim()) ? (
              renderLink(href, children)
            ) : (
              <span>{children}</span>
            ),
        }
      : {}),
    ...(onChipClick ? { button: citationChip(onChipClick) } : {}),
  };
}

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
  /** Turns validated `[n]` markers into clickable chips; see `MarkdownCitations`. */
  citations?: MarkdownCitations | undefined;
  /** Restricts which links are live; see `MarkdownLinkPolicy`. */
  linkPolicy?: MarkdownLinkPolicy | undefined;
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
  citations,
  linkPolicy,
}: MarkdownContentProps): React.ReactNode {
  const parsedContent = useThrottledContent(content, streaming);
  const onRenderRef = React.useRef(onRender);
  onRenderRef.current = onRender;
  // The chip click handler is read through a ref so a new callback each render does not re-parse.
  const citationsRef = React.useRef(citations);
  citationsRef.current = citations;
  const hasCitations = citations !== undefined;
  const validNumbers = citations?.valid ?? null;
  const labelFor = citations?.labelFor;
  const plugins = React.useMemo((): RemarkPlugins => {
    if (!hasCitations) return remarkPlugins;
    const options: RemarkCitationsOptions = { valid: validNumbers, labelFor };
    return [remarkGfm, [remarkCitations, options], remarkLiteralCitations, remarkSoftBreaks];
  }, [hasCitations, validNumbers, labelFor]);
  const onChipClick = React.useMemo(
    () => (hasCitations ? (n: number) => citationsRef.current?.onSelect(n) : null),
    [hasCitations]
  );
  const componentMap = React.useMemo(
    () => componentsFor(linkPolicy, onChipClick),
    [linkPolicy, onChipClick]
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run only when the displayed text changes; the callback is read from a ref
  React.useEffect(() => {
    onRenderRef.current?.();
  }, [parsedContent]);
  // Memoized so renders between throttled parses reuse the element and skip re-parsing.
  const rendered = React.useMemo(
    () => (
      <ReactMarkdown remarkPlugins={plugins} components={componentMap}>
        {parsedContent}
      </ReactMarkdown>
    ),
    [parsedContent, plugins, componentMap]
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
