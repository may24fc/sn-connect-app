import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';

/**
 * Wraps a span exporter so URL-shaped data never leaves the process. Spans keep their latency,
 * status, host, method and path; they lose the parts of a URL that carry values.
 *
 * Why: `@vercel/otel` records each server-side `fetch` with its full URL, and Supabase REST puts
 * filter values in the query string (`?email=eq.…`, `?name=ilike.*…*`). Next.js records the
 * incoming request target, query included, as `http.target` and in the root span's name. Supabase
 * Storage URLs carry the object key, which can contain an uploaded file's name, in the path. The
 * redaction applies whatever `LANGWATCH_CAPTURE_CONTENT` is set to: these values are never needed.
 *
 * What it does, for every span and every span event:
 * - URL keys (`http.url`, `url.full`, `http.target`, `url.path`, `http.referer`) are rebuilt as
 *   `protocol//host/path` or `/path`: query, fragment and credentials are dropped. A value that
 *   does not parse, or is not a string, becomes `<redacted>`.
 * - `url.query` and `url.fragment` are dropped.
 * - Span names and the text keys (`resource.name`, `next.span_name`, `next.route`, `http.route`)
 *   have each `http(s)://…` or `/…` word cleaned the same way.
 * - A storage path keeps its bucket and replaces the object key with `<redacted>`.
 * It never mutates the span it is given; the inner exporter receives a read-through view.
 */

const REDACTED = '<redacted>';

type Attributes = ReadableSpan['attributes'];
type AttributeValue = Attributes[string];

const URL_KEYS: ReadonlySet<string> = new Set([
  'http.url',
  'url.full',
  'http.target',
  'url.path',
  'http.referer',
]);
const TEXT_KEYS: ReadonlySet<string> = new Set([
  'resource.name',
  'next.span_name',
  'next.route',
  'http.route',
]);
const DROPPED_KEYS: ReadonlySet<string> = new Set(['url.query', 'url.fragment']);

const STORAGE_MARKER = /\/storage\/v1\/(?:object|render\/image)\//i;
/** Route words that come before the bucket in storage paths (`sign`, `public`, `info/public`, …). */
const STORAGE_VARIANTS: ReadonlySet<string> = new Set([
  'sign',
  'public',
  'authenticated',
  'info',
  'upload',
]);

/**
 * Keeps a storage path up to and including the bucket and redacts the rest (the object key). A
 * variant word counts as one only while at least two segments remain after it, so a bucket that
 * is itself called `public` or `sign` is never mistaken for one and its first key segment kept.
 */
function redactStoragePath(path: string): string {
  const marker = STORAGE_MARKER.exec(path);
  if (!marker) return path;

  const head = path.slice(0, marker.index + marker[0].length);
  const segments = path.slice(head.length).split('/');
  let bucketIndex = 0;
  while (
    segments.length - bucketIndex > 2 &&
    STORAGE_VARIANTS.has((segments[bucketIndex] ?? '').toLowerCase())
  ) {
    bucketIndex++;
  }

  const kept = segments.slice(0, bucketIndex + 1).join('/');
  return segments.length > bucketIndex + 1 ? `${head}${kept}/${REDACTED}` : `${head}${kept}`;
}

/** An absolute URL or a request target, without query, fragment or credentials. */
function redactUrl(value: string): string {
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      return `${url.protocol}//${url.host}${redactStoragePath(url.pathname)}`;
    } catch {
      return REDACTED;
    }
  }
  if (value.startsWith('/') && !value.startsWith('//')) {
    return redactStoragePath(value.split(/[?#]/, 1)[0] ?? '');
  }
  return REDACTED;
}

/** Free text that may hold URLs or targets: each URL-looking word is cleaned, the rest is kept. */
function redactText(value: string): string {
  return value.replace(/\S+/g, (word) =>
    /^https?:\/\//i.test(word) || (word.startsWith('/') && !word.startsWith('//'))
      ? redactUrl(word)
      : word
  );
}

function redactUrlValue(value: AttributeValue): AttributeValue {
  if (value === undefined) return value;
  if (typeof value === 'string') return redactUrl(value);
  if (Array.isArray(value))
    return value.map((item) => (typeof item === 'string' ? redactUrl(item) : REDACTED));
  return REDACTED;
}

function redactAttributes(attributes: Attributes): Attributes {
  const redacted: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (DROPPED_KEYS.has(key)) continue;
    if (URL_KEYS.has(key)) {
      redacted[key] = redactUrlValue(value);
    } else if (TEXT_KEYS.has(key) && typeof value === 'string') {
      redacted[key] = redactText(value);
    } else {
      redacted[key] = value;
    }
  }
  return redacted;
}

/** A read-through view of the span with a redacted name, attributes and events. */
function redactedView(span: ReadableSpan): ReadableSpan {
  const overrides = new Map<string | symbol, unknown>([
    ['name', redactText(span.name)],
    ['attributes', redactAttributes(span.attributes)],
    [
      'events',
      span.events.map((event) => ({
        ...event,
        name: redactText(event.name),
        ...(event.attributes ? { attributes: redactAttributes(event.attributes) } : {}),
      })),
    ],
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
