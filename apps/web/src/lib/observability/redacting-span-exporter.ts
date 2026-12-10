import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';

/**
 * Wraps a span exporter so URLs and the secrets inside them never leave the process. Spans keep
 * their latency, status, host, method and path; they lose the parts of a URL that carry values.
 *
 * Why: `@vercel/otel` records each server-side `fetch` with its full URL, and Supabase REST puts
 * filter values in the query string (`?email=eq.…`, `?name=ilike.*…*`). Next.js records the
 * incoming request target, query included, as `http.target` and in the root span's name. Supabase
 * Storage URLs carry the object key, which can contain an uploaded file's name, in the path.
 * Telegram puts the bot token in the path (`/bot<id>:<token>/…`), Inngest the event key
 * (`inn.gs/e/<key>`), n8n the webhook id (`/webhook/<id>`). The redaction applies whatever
 * `LANGWATCH_CAPTURE_CONTENT` is set to: these values are never needed.
 *
 * What it does, for every span, span event and span link:
 * - URL keys (`http.url`, `url.full`, `http.target`, `url.path`, `http.referer`,
 *   `vercel.matched_path`) are rebuilt as `protocol//host/path` or `/path`: query, fragment and
 *   credentials are dropped. A value that does not parse, or is not a string, becomes `<redacted>`.
 * - `http.target` becomes the route template (`/api/employees/[id]`) when the span has
 *   `http.route` or `next.route`; the target itself holds the real ids.
 * - `url.query` and `url.fragment` are dropped.
 * - Every other string, and the span name, the status message and the text keys (`resource.name`,
 *   `next.span_name`, `next.route`, `http.route`), has every URL in it cleaned the same way,
 *   found by pattern (`https://…`, `//host/…`) wherever it sits in the text, glued or not. A
 *   Telegram bot token is redacted wherever it appears, and so is a `/…` word in the names.
 * - Path segments: a `bot<id>:<token>` segment becomes `bot<redacted>`, a long token-like segment
 *   (32+ of `[A-Za-z0-9_-]` that is not a UUID or a slug) becomes `<redacted>`, `/webhook/…` and
 *   `/e/<key>` keep nothing after the keyword, and storage paths are redacted from the first
 *   segment that could be an object key (see `redactStoragePath`).
 * It never mutates the span it is given; the inner exporter receives a read-through view.
 */

const REDACTED = '<redacted>';

type Attributes = ReadableSpan['attributes'];
type AttributeValue = Attributes[string];
type Event = ReadableSpan['events'][number];
type Link = ReadableSpan['links'][number];

const URL_KEYS: ReadonlySet<string> = new Set([
  'http.url',
  'url.full',
  'http.target',
  'url.path',
  'http.referer',
  'vercel.matched_path',
]);
/** Keys that hold a name or a route: URLs and `/…` words in them are cleaned. */
const NAME_KEYS: ReadonlySet<string> = new Set([
  'resource.name',
  'next.span_name',
  'next.route',
  'http.route',
]);
const DROPPED_KEYS: ReadonlySet<string> = new Set(['url.query', 'url.fragment']);
const ROUTE_KEYS = ['http.route', 'next.route'] as const;

const STORAGE_MARKER = /\/storage\/v1\/(?:object|render\/image)\//i;
/**
 * The words that can follow `/object/` or `/render/image/` before the bucket, from storage-api's
 * routes (sign, public, authenticated, info, info/public, upload/sign, …). Longest first. A bare
 * `upload` is not one: `/object/upload/<x>` is a bucket called `upload`.
 */
const STORAGE_VARIANT_PREFIXES: ReadonlyArray<ReadonlyArray<string>> = [
  ['upload', 'sign'],
  ['info', 'public'],
  ['info', 'authenticated'],
  ['sign'],
  ['public'],
  ['authenticated'],
  ['info'],
];

/**
 * A storage path cannot be split into variant, bucket and key with certainty: `/object/sign/a/b`
 * is the signed route for bucket `a`, or the direct route for a bucket called `sign`. So after a
 * complete variant prefix everything is redacted, bucket included; on the plain direct route
 * (`/object/<bucket>/<key>`) the bucket is kept and the key redacted. A bucket named like a variant
 * word therefore never exposes a key segment.
 */
function redactStoragePath(path: string): string {
  const marker = STORAGE_MARKER.exec(path);
  if (!marker) return path;

  const head = path.slice(0, marker.index + marker[0].length);
  const segments = path.slice(head.length).split('/');
  const lowered = segments.map((segment) => segment.toLowerCase());

  const variant = STORAGE_VARIANT_PREFIXES.find(
    (prefix) => segments.length > prefix.length && prefix.every((word, i) => lowered[i] === word)
  );
  const keep = variant ? variant.length : 1;
  const kept = segments.slice(0, keep).join('/');
  return segments.length > keep ? `${head}${kept}/${REDACTED}` : `${head}${kept}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_LIKE = /^[A-Za-z0-9_-]{32,}$/;
const SLUG_LIKE = /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/;

/**
 * 32+ characters of `[A-Za-z0-9_-]`, and not a UUID or a slug: an API key, a Drive file id, a
 * signed token. A slug or a snake_case name (`match_knowledge_chunks_for_assistant_v2`) is made of
 * lowercase words with few digits; a random token is not. It is a heuristic, tuned to fail closed:
 * a long mixed-case or hex run is redacted.
 */
function isSecretPart(part: string): boolean {
  if (!TOKEN_LIKE.test(part) || UUID.test(part)) return false;
  if (SLUG_LIKE.test(part)) {
    const digits = part.replace(/\D/g, '').length;
    return digits / part.length > 0.2;
  }
  return true;
}

function isSecretSegment(segment: string): boolean {
  return segment.split('.').some(isSecretPart);
}

const BOT_TOKEN = /\bbot\d+:[A-Za-z0-9_-]+/gi;
const WEBHOOK_SEGMENTS: ReadonlySet<string> = new Set([
  'webhook',
  'webhook-test',
  'webhook-waiting',
]);

function redactBotTokens(text: string): string {
  return text.replace(BOT_TOKEN, 'bot<redacted>');
}

/** The path of a URL or request target, with secrets removed. No query or fragment in it. */
function redactPath(path: string): string {
  const segments = redactBotTokens(redactStoragePath(path)).split('/');

  // Inngest: https://inn.gs/e/<event key>
  if (segments.length === 3 && segments[0] === '' && segments[1] === 'e' && segments[2]) {
    return `/e/${REDACTED}`;
  }

  const out: Array<string> = [];
  for (const [index, segment] of segments.entries()) {
    // n8n: the webhook id, and anything after it, identifies the endpoint.
    if (index > 0 && WEBHOOK_SEGMENTS.has((segments[index - 1] ?? '').toLowerCase())) {
      out.push(REDACTED);
      break;
    }
    out.push(isSecretSegment(segment) ? REDACTED : segment);
  }
  return out.join('/');
}

/** One URL, absolute, protocol-relative or a request target: path only, no query, fragment or credentials. */
function redactUrl(value: string): string {
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      return `${url.protocol}//${url.host}${redactPath(url.pathname)}`;
    } catch {
      return REDACTED;
    }
  }
  if (value.startsWith('//')) {
    try {
      const url = new URL(`https:${value}`);
      return `//${url.host}${redactPath(url.pathname)}`;
    } catch {
      return REDACTED;
    }
  }
  if (value.startsWith('/')) {
    return redactPath(value.split(/[?#]/, 1)[0] ?? '');
  }
  return REDACTED;
}

/** `https://…` anywhere, or `//host.tld/…` that does not follow a word, colon or slash. */
const URL_IN_TEXT =
  /https?:\/\/[^\s"'`<>]+|(?<![\w:/.%@-])\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?[^\s"'`<>]*/gi;
const TRAILING_PUNCTUATION = /[)\]}.,;:!?]+$/;

/** Free text: every URL in it is cleaned wherever it sits, and bot tokens are redacted. */
function redactFreeText(value: string): string {
  const withoutUrls = value.replace(URL_IN_TEXT, (match) => {
    const trailing = TRAILING_PUNCTUATION.exec(match)?.[0] ?? '';
    return redactUrl(match.slice(0, match.length - trailing.length)) + trailing;
  });
  return redactBotTokens(withoutUrls);
}

/** A name: free text, plus every `/…` word is a request target and is cleaned too. */
function redactName(value: string): string {
  return redactFreeText(value).replace(/\S+/g, (word) =>
    word.startsWith('/') && !word.startsWith('//') ? redactUrl(word) : word
  );
}

function redactUrlValue(value: AttributeValue): AttributeValue {
  if (value === undefined) return value;
  if (typeof value === 'string') return redactUrl(value);
  if (Array.isArray(value))
    return value.map((item) => (typeof item === 'string' ? redactUrl(item) : REDACTED));
  return REDACTED;
}

function redactTextValue(value: AttributeValue, redact: (text: string) => string): AttributeValue {
  if (typeof value === 'string') return redact(value);
  // An array holds one kind of item; only a string array can hold text.
  if (Array.isArray(value) && value.some((item) => typeof item === 'string')) {
    return value.map((item) => {
      if (typeof item === 'string') return redact(item);
      return item === null || item === undefined ? item : REDACTED;
    });
  }
  return value;
}

function routeOf(attributes: Attributes): string | undefined {
  for (const key of ROUTE_KEYS) {
    const value = attributes[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}

function redactAttributes(attributes: Attributes): Attributes {
  const route = routeOf(attributes);
  const redacted: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (DROPPED_KEYS.has(key)) continue;
    if (key === 'http.target' && route !== undefined) {
      // The target holds the real ids and query; the route template says which endpoint it was.
      redacted[key] = redactName(route);
    } else if (URL_KEYS.has(key)) {
      redacted[key] = redactUrlValue(value);
    } else if (NAME_KEYS.has(key)) {
      redacted[key] = redactTextValue(value, redactName);
    } else {
      redacted[key] = redactTextValue(value, redactFreeText);
    }
  }
  return redacted;
}

function redactEvent(event: Event): Event {
  return {
    ...event,
    name: redactName(event.name),
    ...(event.attributes ? { attributes: redactAttributes(event.attributes) } : {}),
  };
}

function redactLink(link: Link): Link {
  return {
    ...link,
    ...(link.attributes ? { attributes: redactAttributes(link.attributes) } : {}),
  };
}

function redactStatus(status: ReadableSpan['status']): ReadableSpan['status'] {
  return status.message === undefined
    ? status
    : { ...status, message: redactFreeText(status.message) };
}

/** A read-through view of the span with redacted name, attributes, status, events and links. */
function redactedView(span: ReadableSpan): ReadableSpan {
  const overrides = new Map<string | symbol, unknown>([
    ['name', redactName(span.name)],
    ['attributes', redactAttributes(span.attributes)],
    ['status', redactStatus(span.status)],
    ['events', span.events.map(redactEvent)],
    ['links', span.links.map(redactLink)],
  ]);

  return new Proxy(span, {
    get(target, property) {
      if (overrides.has(property)) return overrides.get(property);
      // Read through the real span so getters and methods run against it, not the proxy.
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export class RedactingSpanExporter implements SpanExporter {
  constructor(private readonly inner: SpanExporter) {}

  export(spans: Array<ReadableSpan>, resultCallback: Parameters<SpanExporter['export']>[1]): void {
    let views: Array<ReadableSpan>;
    try {
      views = spans.map(redactedView);
    } catch (error) {
      // Fail closed: if a span cannot be redacted, none of this batch is exported.
      resultCallback({
        code: 1,
        error: error instanceof Error ? error : new Error('span redaction failed'),
      });
      return;
    }
    this.inner.export(views, resultCallback);
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve();
  }
}
