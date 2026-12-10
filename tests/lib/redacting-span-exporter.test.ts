// @vitest-environment node
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RedactingSpanExporter } from '@/lib/observability/redacting-span-exporter';
import { SpanKind } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type SpanExporter,
} from '@opentelemetry/sdk-trace-base';
import { registerOTel } from '@vercel/otel';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Spans are built on a real BasicTracerProvider. Two processors see the same span object: `raw`
// keeps what the app produced (to prove the originals are not mutated), and `redacted` is behind
// the exporter under test, which is what LangWatch would receive.

const HOST = 'proj.supabase.co';
const SENTINEL_FILTER = 'SentinelFilter7a1c';
const SENTINEL_NAME_FILTER = 'SentinelIlike2e9d';
const SENTINEL_TARGET = 'SentinelTarget5b30';
const SENTINEL_KEY = 'SentinelObjectKey91fe';
const SENTINEL_TOKEN = 'SentinelToken3c68';
const SENTINEL_FRAGMENT = 'SentinelFragment0d42';
const SENTINEL_EVENT = 'SentinelEvent8a57';
const SENTINEL_NAME_QUERY = 'SentinelNameQuery64bd';
const SENTINEL_QUERY_ATTR = 'SentinelQueryAttr1f93';
const SENTINEL_CREDENTIAL = 'SentinelCredential4e0a';
const SENTINEL_BAD = 'SentinelUnparsable27c5';
const ALL_SENTINELS = [
  SENTINEL_FILTER,
  SENTINEL_NAME_FILTER,
  SENTINEL_TARGET,
  SENTINEL_KEY,
  SENTINEL_TOKEN,
  SENTINEL_FRAGMENT,
  SENTINEL_EVENT,
  SENTINEL_NAME_QUERY,
  SENTINEL_QUERY_ATTR,
  SENTINEL_CREDENTIAL,
  SENTINEL_BAD,
];

const raw = new InMemorySpanExporter();
const redacted = new InMemorySpanExporter();
const provider = new BasicTracerProvider({
  spanProcessors: [
    new SimpleSpanProcessor(raw),
    new SimpleSpanProcessor(new RedactingSpanExporter(redacted)),
  ],
});
const tracer = provider.getTracer('redacting-span-exporter-test');

type AttributeInput = Record<string, string | number | boolean>;

function makeSpan(
  name: string,
  attributes: AttributeInput,
  options: { kind?: SpanKind; events?: Array<[string, AttributeInput]> } = {}
): void {
  const span = tracer.startSpan(name, { kind: options.kind ?? SpanKind.CLIENT, attributes });
  for (const [eventName, eventAttributes] of options.events ?? []) {
    span.addEvent(eventName, eventAttributes);
  }
  span.end();
}

function exportedSpans() {
  return redacted.getFinishedSpans();
}

function rawSpans() {
  return raw.getFinishedSpans();
}

/** Everything the exporter handed on: names, attributes, event names and event attributes. */
function everythingExported(): string {
  return JSON.stringify(
    exportedSpans().map((span) => ({
      name: span.name,
      attributes: span.attributes,
      status: span.status,
      events: span.events.map((event) => ({ name: event.name, attributes: event.attributes })),
    }))
  );
}

function onlySpan<T extends { name: string }>(spans: Array<T>, startsWith: string): T {
  const found = spans.find((span) => span.name.startsWith(startsWith));
  if (!found) throw new Error(`no span named ${startsWith}…`);
  return found;
}

beforeEach(() => {
  raw.reset();
  redacted.reset();
});

describe('RedactingSpanExporter', () => {
  describe('query strings', () => {
    it('strips a Supabase REST filter from the fetch URL, the span name and resource.name', async () => {
      const restUrl = `https://${HOST}/rest/v1/employees`;
      const query = `?select=id&email=eq.${SENTINEL_FILTER}%40example.com&name=ilike.*${SENTINEL_NAME_FILTER}*`;
      makeSpan(`fetch GET ${restUrl}${query}`, {
        'http.method': 'GET',
        'http.url': `${restUrl}${query}`,
        'http.host': HOST,
        'http.scheme': 'https',
        'net.peer.name': HOST,
        'net.peer.port': '',
        'http.status_code': 200,
        'resource.name': restUrl,
        'operation.name': 'fetch.GET',
        'http.client.name': 'fetch',
      });

      const [span] = exportedSpans();
      expect(span?.name).toBe(`fetch GET ${restUrl}`);
      expect(span?.attributes['http.url']).toBe(restUrl);
      expect(span?.attributes['resource.name']).toBe(restUrl);
      expect(everythingExported()).not.toContain(SENTINEL_FILTER);
      expect(everythingExported()).not.toContain(SENTINEL_NAME_FILTER);
    });

    it('strips the query from an incoming request target, name and next.span_name', async () => {
      makeSpan(
        `GET /api/employees?search=${SENTINEL_TARGET}`,
        {
          'http.method': 'GET',
          'http.target': `/api/employees?search=${SENTINEL_TARGET}`,
          'next.span_name': `GET /api/employees?search=${SENTINEL_TARGET}`,
          'next.route': '/api/employees/[id]',
          'http.route': '/api/employees/[id]',
          'http.status_code': 200,
        },
        { kind: SpanKind.SERVER }
      );

      const [span] = exportedSpans();
      expect(span?.name).toBe('GET /api/employees');
      expect(span?.attributes['http.target']).toBe('/api/employees');
      expect(span?.attributes['next.span_name']).toBe('GET /api/employees');
      expect(span?.attributes['next.route']).toBe('/api/employees/[id]');
      expect(span?.attributes['http.route']).toBe('/api/employees/[id]');
      expect(everythingExported()).not.toContain(SENTINEL_TARGET);
    });

    it('drops url.query and url.fragment, and cleans url.full and url.path', async () => {
      makeSpan('GET /rest/v1/vendors', {
        'url.full': `https://${HOST}/rest/v1/vendors?name=eq.${SENTINEL_QUERY_ATTR}`,
        'url.path': `/rest/v1/vendors?name=eq.${SENTINEL_QUERY_ATTR}`,
        'url.query': `name=eq.${SENTINEL_QUERY_ATTR}`,
        'url.fragment': SENTINEL_FRAGMENT,
        'http.request.method': 'GET',
      });

      const [span] = exportedSpans();
      expect(span?.attributes['url.full']).toBe(`https://${HOST}/rest/v1/vendors`);
      expect(span?.attributes['url.path']).toBe('/rest/v1/vendors');
      expect(span?.attributes).not.toHaveProperty('url.query');
      expect(span?.attributes).not.toHaveProperty('url.fragment');
      expect(everythingExported()).not.toContain(SENTINEL_QUERY_ATTR);
      expect(everythingExported()).not.toContain(SENTINEL_FRAGMENT);
    });

    it('strips a fragment from a URL and from a span name', async () => {
      makeSpan(`fetch GET https://${HOST}/page?x=1#${SENTINEL_FRAGMENT}`, {
        'http.url': `https://${HOST}/page?x=1#${SENTINEL_FRAGMENT}`,
      });

      const [span] = exportedSpans();
      expect(span?.name).toBe(`fetch GET https://${HOST}/page`);
      expect(span?.attributes['http.url']).toBe(`https://${HOST}/page`);
      expect(everythingExported()).not.toContain(SENTINEL_FRAGMENT);
    });

    it('drops credentials embedded in a URL', async () => {
      makeSpan('fetch GET', {
        'http.url': `https://svc:${SENTINEL_CREDENTIAL}@${HOST}/rest/v1/x?k=v`,
      });

      expect(exportedSpans()[0]?.attributes['http.url']).toBe(`https://${HOST}/rest/v1/x`);
      expect(everythingExported()).not.toContain(SENTINEL_CREDENTIAL);
    });

    it('strips a URL in an event attribute and in an event name', async () => {
      makeSpan(
        'fetch GET',
        { 'http.url': `https://${HOST}/rest/v1/x` },
        {
          events: [
            [
              'redirect',
              {
                'http.url': `https://${HOST}/rest/v1/y?q=${SENTINEL_EVENT}`,
                'url.full': `https://${HOST}/rest/v1/y?q=${SENTINEL_EVENT}`,
                'http.target': `/rest/v1/y?q=${SENTINEL_EVENT}`,
                note: 'kept as is',
              },
            ],
          ],
        }
      );

      const [event] = exportedSpans()[0]?.events ?? [];
      expect(event?.attributes?.['http.url']).toBe(`https://${HOST}/rest/v1/y`);
      expect(event?.attributes?.['http.target']).toBe('/rest/v1/y');
      expect(event?.attributes?.note).toBe('kept as is');
      expect(everythingExported()).not.toContain(SENTINEL_EVENT);
    });

    it('strips a query that is only in the span name', async () => {
      makeSpan(
        `RSC GET /directory?q=${SENTINEL_NAME_QUERY}`,
        { 'http.method': 'GET' },
        { kind: SpanKind.SERVER }
      );

      expect(exportedSpans()[0]?.name).toBe('RSC GET /directory');
      expect(everythingExported()).not.toContain(SENTINEL_NAME_QUERY);
    });
  });

  describe('storage object paths', () => {
    const base = `https://${HOST}/storage/v1`;
    const cases: Array<[string, string, string]> = [
      ['direct object', `/object/avatars/uid/${SENTINEL_KEY}.png`, '/object/avatars/<redacted>'],
      [
        'signed URL',
        `/object/sign/avatars/uid/${SENTINEL_KEY}.png`,
        '/object/sign/avatars/<redacted>',
      ],
      [
        'public URL',
        `/object/public/avatars/uid/${SENTINEL_KEY}.png`,
        '/object/public/avatars/<redacted>',
      ],
      [
        'authenticated URL',
        `/object/authenticated/avatars/uid/${SENTINEL_KEY}.png`,
        '/object/authenticated/avatars/<redacted>',
      ],
      [
        'object info',
        `/object/info/avatars/uid/${SENTINEL_KEY}.png`,
        '/object/info/avatars/<redacted>',
      ],
      [
        'object info (public)',
        `/object/info/public/avatars/uid/${SENTINEL_KEY}.png`,
        '/object/info/public/avatars/<redacted>',
      ],
      [
        'signed upload',
        `/object/upload/sign/avatars/uid/${SENTINEL_KEY}.png`,
        '/object/upload/sign/avatars/<redacted>',
      ],
      [
        'image render',
        `/render/image/public/avatars/uid/${SENTINEL_KEY}.png`,
        '/render/image/public/avatars/<redacted>',
      ],
      [
        'a key with one segment',
        `/object/avatars/${SENTINEL_KEY}.png`,
        '/object/avatars/<redacted>',
      ],
    ];

    it.each(cases)('keeps the bucket and redacts the key: %s', async (_label, path, expected) => {
      makeSpan(`fetch GET ${base}${path}?token=${SENTINEL_TOKEN}`, {
        'http.method': 'GET',
        'http.url': `${base}${path}?token=${SENTINEL_TOKEN}`,
        'resource.name': `${base}${path}`,
        'http.status_code': 200,
      });

      const [span] = exportedSpans();
      expect(span?.attributes['http.url']).toBe(`${base}${expected}`);
      expect(span?.attributes['resource.name']).toBe(`${base}${expected}`);
      expect(span?.name).toBe(`fetch GET ${base}${expected}`);
      expect(everythingExported()).not.toContain(SENTINEL_KEY);
      expect(everythingExported()).not.toContain(SENTINEL_TOKEN);
    });

    it('redacts the key in an incoming target and in a path-only value', async () => {
      makeSpan('GET', {
        'http.target': `/storage/v1/object/sign/avatars/${SENTINEL_KEY}.png?token=${SENTINEL_TOKEN}`,
        'url.path': `/storage/v1/object/public/avatars/${SENTINEL_KEY}.png`,
      });

      const [span] = exportedSpans();
      expect(span?.attributes['http.target']).toBe('/storage/v1/object/sign/avatars/<redacted>');
      expect(span?.attributes['url.path']).toBe('/storage/v1/object/public/avatars/<redacted>');
      expect(everythingExported()).not.toContain(SENTINEL_KEY);
    });

    it('leaves a non-storage path alone', async () => {
      makeSpan(`fetch GET https://${HOST}/auth/v1/user`, {
        'http.url': `https://${HOST}/auth/v1/user`,
      });

      expect(exportedSpans()[0]?.attributes['http.url']).toBe(`https://${HOST}/auth/v1/user`);
    });
  });

  describe('fail-closed', () => {
    it('replaces a URL value that does not parse, and a non-string under a URL key', async () => {
      makeSpan('fetch GET', {
        'http.url': `not a url ${SENTINEL_BAD}`,
        'url.full': 42,
      });

      const [span] = exportedSpans();
      expect(span?.attributes['http.url']).toBe('<redacted>');
      expect(span?.attributes['url.full']).toBe('<redacted>');
      expect(everythingExported()).not.toContain(SENTINEL_BAD);
    });

    it('replaces an http(s) token in a span name that does not parse', async () => {
      makeSpan(`fetch GET https://${SENTINEL_BAD}:notaport/x?y=1`, { 'http.method': 'GET' });

      expect(exportedSpans()[0]?.name).toBe('fetch GET <redacted>');
      expect(everythingExported()).not.toContain(SENTINEL_BAD);
    });
  });

  describe('what is kept', () => {
    it('keeps host, method, path, status, kind and timing of a redacted span', async () => {
      makeSpan(`fetch GET https://${HOST}/rest/v1/employees?email=eq.${SENTINEL_FILTER}`, {
        'http.method': 'GET',
        'http.url': `https://${HOST}/rest/v1/employees?email=eq.${SENTINEL_FILTER}`,
        'http.host': HOST,
        'net.peer.name': HOST,
        'http.status_code': 200,
      });

      const [out] = exportedSpans();
      const [original] = rawSpans();
      expect(out?.attributes['http.method']).toBe('GET');
      expect(out?.attributes['http.host']).toBe(HOST);
      expect(out?.attributes['net.peer.name']).toBe(HOST);
      expect(out?.attributes['http.status_code']).toBe(200);
      expect(String(out?.attributes['http.url'])).toBe(`https://${HOST}/rest/v1/employees`);
      expect(out?.kind).toBe(SpanKind.CLIENT);
      expect(out?.startTime).toEqual(original?.startTime);
      expect(out?.endTime).toEqual(original?.endTime);
      expect(out?.duration).toEqual(original?.duration);
      expect(out?.spanContext()).toEqual(original?.spanContext());
      expect(out?.status).toEqual(original?.status);
      expect(out?.instrumentationScope.name).toBe('redacting-span-exporter-test');
    });

    it('leaves attributes that are not URL-shaped untouched, even when they contain ? or #', async () => {
      makeSpan('ai-chat-request', {
        'ai.chat.role': 'admin',
        'ai.chat.question_chars': 55,
        'custom.free_text': 'what? item #3 at /not/a/url?really',
        'langwatch.user.id': '4f1c8a52-9d3e-4b7a-8c60-1e2d3f4a5b6c',
      });

      expect(exportedSpans()[0]?.attributes).toEqual({
        'ai.chat.role': 'admin',
        'ai.chat.question_chars': 55,
        'custom.free_text': 'what? item #3 at /not/a/url?really',
        'langwatch.user.id': '4f1c8a52-9d3e-4b7a-8c60-1e2d3f4a5b6c',
      });
    });

    it('does not mutate the span it was given', async () => {
      const url = `https://${HOST}/storage/v1/object/sign/avatars/uid/${SENTINEL_KEY}.png?token=${SENTINEL_TOKEN}`;
      makeSpan(
        `fetch GET ${url}`,
        { 'http.url': url, 'url.query': `token=${SENTINEL_TOKEN}`, 'http.method': 'GET' },
        { events: [['redirect', { 'http.url': `${url}#${SENTINEL_FRAGMENT}` }]] }
      );

      const [original] = rawSpans();
      expect(original?.name).toBe(`fetch GET ${url}`);
      expect(original?.attributes).toEqual({
        'http.url': url,
        'url.query': `token=${SENTINEL_TOKEN}`,
        'http.method': 'GET',
      });
      expect(original?.events[0]?.attributes?.['http.url']).toBe(`${url}#${SENTINEL_FRAGMENT}`);
    });
  });

  it('delegates shutdown and forceFlush to the inner exporter', async () => {
    const calls: Array<string> = [];
    const inner = Object.assign(new InMemorySpanExporter(), {
      shutdown: async () => {
        calls.push('shutdown');
      },
      forceFlush: async () => {
        calls.push('forceFlush');
      },
    });
    const exporter = new RedactingSpanExporter(inner);

    await exporter.forceFlush();
    await exporter.shutdown();

    expect(calls).toEqual(['forceFlush', 'shutdown']);
  });
});

// Dummy value for a local stub server; the exporter only needs some key to build its headers.
const STUB_OPTIONS = { apiKey: 'stub-key' }; // credential-check-allow: dummy value for a local stub endpoint, not a secret

describe('behind the real LangWatchExporter', () => {
  it('sends an OTLP request that holds the span but not the filter, the key or the fragment', async () => {
    const bodies: Array<Buffer> = [];
    const stub = createServer((request, response) => {
      const chunks: Array<Buffer> = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        bodies.push(Buffer.concat(chunks));
        response.statusCode = 200;
        response.end();
      });
    });
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    const { LangWatchExporter } = await import('langwatch/observability');

    const send = async (exporter: SpanExporter, spanName: string): Promise<void> => {
      const sender = new BasicTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      });
      const url = `https://${HOST}/storage/v1/object/sign/avatars/${SENTINEL_KEY}.png?token=${SENTINEL_TOKEN}&q=${SENTINEL_FILTER}#${SENTINEL_FRAGMENT}`;
      sender
        .getTracer('end-to-end')
        .startSpan(spanName, { kind: SpanKind.CLIENT, attributes: { 'http.url': url } })
        .end();
      await sender.forceFlush();
      await sender.shutdown();
    };

    try {
      await send(new LangWatchExporter({ ...STUB_OPTIONS, endpoint }), 'control-span');
      await send(
        new RedactingSpanExporter(new LangWatchExporter({ ...STUB_OPTIONS, endpoint })),
        'redacted-span'
      );
    } finally {
      await new Promise<void>((resolve) => stub.close(() => resolve()));
    }

    const [control, wrapped] = bodies;
    // The unwrapped exporter does put the values on the wire, so the wrapped one is doing the work.
    expect(control?.toString('latin1')).toContain(SENTINEL_KEY);
    expect(wrapped?.toString('latin1')).toContain('redacted-span');
    expect(wrapped?.toString('latin1')).toContain(
      `https://${HOST}/storage/v1/object/sign/avatars/<redacted>`
    );
    for (const sentinel of ALL_SENTINELS) {
      expect(wrapped?.toString('latin1')).not.toContain(sentinel);
    }
  });
});

describe('a real fetch through @vercel/otel', () => {
  let server: Server;
  let origin: string;
  const realRaw = new InMemorySpanExporter();
  const realRedacted = new InMemorySpanExporter();

  beforeAll(async () => {
    server = createServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end('[]');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    registerOTel({
      serviceName: 'redacting-span-exporter-test',
      spanProcessors: [
        new SimpleSpanProcessor(realRaw),
        new SimpleSpanProcessor(new RedactingSpanExporter(realRedacted)),
      ],
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('exports the fetch span with its method, host, path and status but not the filter', async () => {
    const path = '/rest/v1/employees';
    const response = await fetch(
      `${origin}${path}?email=eq.${SENTINEL_FILTER}#${SENTINEL_FRAGMENT}`
    );
    await response.text();
    // The instrumentation ends the span after it has read the response body, so wait for it.
    for (let attempt = 0; attempt < 50 && realRedacted.getFinishedSpans().length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    // The instrumentation really did record the filter, so the redaction below is doing the work.
    expect(JSON.stringify(realRaw.getFinishedSpans().map((s) => [s.name, s.attributes]))).toContain(
      SENTINEL_FILTER
    );

    const span = onlySpan(realRedacted.getFinishedSpans(), 'fetch GET');
    expect(span.name).toBe(`fetch GET ${origin}${path}`);
    expect(span.attributes['http.method']).toBe('GET');
    expect(span.attributes['http.url']).toBe(`${origin}${path}`);
    expect(span.attributes['http.status_code']).toBe(200);
    expect(span.attributes['net.peer.name']).toBe('127.0.0.1');
    const everything = JSON.stringify(
      realRedacted.getFinishedSpans().map((s) => [s.name, s.attributes, s.events])
    );
    for (const sentinel of ALL_SENTINELS) {
      expect(everything).not.toContain(sentinel);
    }
  });
});
