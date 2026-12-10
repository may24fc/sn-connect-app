// @vitest-environment node
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RedactingSpanExporter } from '@/lib/observability/redacting-span-exporter';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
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
const SENTINEL_BOT_TOKEN = 'SentinelTelegramToken9d2b';
// A Drive file id, a Mux upload token or an Inngest event key: long, one run of mixed characters.
const SENTINEL_SECRET_SEGMENT = 'SentinelDriveFileId0123456789abcdefABCDEF';
const SENTINEL_EVENT_KEY = 'SentinelEvKey1';
const SENTINEL_WEBHOOK_PATH = 'SentinelWebhookPath7e';
const SENTINEL_STATUS = 'SentinelStatusQuery5a';
const SENTINEL_EXCEPTION = 'SentinelExceptionQuery2c';
const SENTINEL_GLUED = 'SentinelGluedToken0b';
const SENTINEL_PROTOCOL_RELATIVE = 'SentinelProtoRel8d';
const SENTINEL_EMBEDDED = 'SentinelEmbedded3f';
const SENTINEL_LINK = 'SentinelLinkQuery4f';
const SENTINEL_MATCHED = 'SentinelMatchedQuery6a';
const SENTINEL_BUCKET_WORD = 'SentinelBucketWord1b';
const SENTINEL_NO_DOT_HOST = 'SentinelNoDotHost6c';
const SENTINEL_GLUED_TARGET = 'SentinelGluedTarget2d';
const SENTINEL_BARE_WORD = 'SentinelBareWord9f';
const SENTINEL_CHAIN_FIRST = 'SentinelChainFirst1e';
const SENTINEL_CHAIN_SECOND = 'SentinelChainSecond7b';
const SENTINEL_QUERY_AFTER_SECRET = 'SentinelAfterSecret5c';
const SENTINEL_TEXT_FRAGMENT = 'SentinelTextFragment3a';
const BOT_ID = '123456789';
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
  SENTINEL_BOT_TOKEN,
  SENTINEL_SECRET_SEGMENT,
  SENTINEL_EVENT_KEY,
  SENTINEL_WEBHOOK_PATH,
  SENTINEL_STATUS,
  SENTINEL_EXCEPTION,
  SENTINEL_GLUED,
  SENTINEL_PROTOCOL_RELATIVE,
  SENTINEL_EMBEDDED,
  SENTINEL_LINK,
  SENTINEL_MATCHED,
  SENTINEL_BUCKET_WORD,
  SENTINEL_NO_DOT_HOST,
  SENTINEL_GLUED_TARGET,
  SENTINEL_BARE_WORD,
  SENTINEL_CHAIN_FIRST,
  SENTINEL_CHAIN_SECOND,
  SENTINEL_QUERY_AFTER_SECRET,
  SENTINEL_TEXT_FRAGMENT,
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

interface MakeSpanOptions {
  kind?: SpanKind;
  events?: Array<[string, AttributeInput]>;
  /** Sets an error status with this message. */
  statusMessage?: string;
  /** Records this as an exception event, as `recordException` does (message and stack trace). */
  error?: Error;
  links?: Array<AttributeInput>;
}

const LINKED_CONTEXT = { traceId: '1'.repeat(32), spanId: '2'.repeat(16), traceFlags: 1 };

function makeSpan(name: string, attributes: AttributeInput, options: MakeSpanOptions = {}): void {
  const span = tracer.startSpan(name, {
    kind: options.kind ?? SpanKind.CLIENT,
    attributes,
    links: (options.links ?? []).map((linkAttributes) => ({
      context: LINKED_CONTEXT,
      attributes: linkAttributes,
    })),
  });
  for (const [eventName, eventAttributes] of options.events ?? []) {
    span.addEvent(eventName, eventAttributes);
  }
  if (options.error) span.recordException(options.error);
  if (options.statusMessage !== undefined) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: options.statusMessage });
  }
  span.end();
}

function exportedSpans() {
  return redacted.getFinishedSpans();
}

function rawSpans() {
  return raw.getFinishedSpans();
}

interface DumpableSpan {
  name: string;
  attributes: unknown;
  status: unknown;
  events: Array<{ name: string; attributes?: unknown }>;
  links: Array<{ attributes?: unknown }>;
}

/** Every text a span carries: name, attributes, status, event names and attributes, link attributes. */
function dump(spans: Array<DumpableSpan>): string {
  return JSON.stringify(
    spans.map((span) => ({
      name: span.name,
      attributes: span.attributes,
      status: span.status,
      events: span.events.map((event) => ({ name: event.name, attributes: event.attributes })),
      links: span.links.map((link) => link.attributes),
    }))
  );
}

/** Everything the exporter handed on. */
function everythingExported(): string {
  return dump(exportedSpans());
}

/** Controls: proves the input really carried each value, so the redaction is what removed it. */
function expectRawToContain(...sentinels: Array<string>): void {
  const everything = dump(rawSpans());
  for (const sentinel of sentinels) {
    expect(everything, `the raw span should carry ${sentinel}`).toContain(sentinel);
  }
}

function expectNothingExportedFrom(...sentinels: Array<string>): void {
  const everything = everythingExported();
  for (const sentinel of sentinels) {
    expect(everything, `the exported span should not carry ${sentinel}`).not.toContain(sentinel);
  }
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

    it('strips the query from an incoming request name and next.span_name', async () => {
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
      expect(span?.attributes['next.span_name']).toBe('GET /api/employees');
      expect(span?.attributes['next.route']).toBe('/api/employees/[id]');
      expect(span?.attributes['http.route']).toBe('/api/employees/[id]');
      expectRawToContain(SENTINEL_TARGET);
      expectNothingExportedFrom(SENTINEL_TARGET);
    });

    it('replaces http.target with the route template when the span has a route', async () => {
      const employeeId = '4f1c8a52-9d3e-4b7a-8c60-1e2d3f4a5b6c';
      makeSpan(
        `GET /api/employees/${employeeId}`,
        {
          'http.target': `/api/employees/${employeeId}?search=${SENTINEL_TARGET}`,
          'http.route': '/api/employees/[id]',
        },
        { kind: SpanKind.SERVER }
      );
      makeSpan(
        'GET /api/vendors/x',
        {
          'http.target': `/api/vendors/${SENTINEL_KEY}?search=${SENTINEL_TARGET}`,
          'next.route': '/api/vendors/[id]',
        },
        { kind: SpanKind.SERVER }
      );

      const [withHttpRoute, withNextRoute] = exportedSpans();
      expect(withHttpRoute?.attributes['http.target']).toBe('/api/employees/[id]');
      expect(withNextRoute?.attributes['http.target']).toBe('/api/vendors/[id]');
      expectRawToContain(SENTINEL_TARGET, SENTINEL_KEY);
      expectNothingExportedFrom(SENTINEL_TARGET, SENTINEL_KEY);
    });

    it('keeps the path of http.target, minus query, fragment and secrets, when there is no route', async () => {
      makeSpan(
        'GET /api/employees',
        {
          'http.target': `/api/employees?search=${SENTINEL_TARGET}#${SENTINEL_FRAGMENT}`,
        },
        { kind: SpanKind.SERVER }
      );
      makeSpan(
        `GET /bot${BOT_ID}:${SENTINEL_BOT_TOKEN}/relay`,
        { 'http.target': `/bot${BOT_ID}:${SENTINEL_BOT_TOKEN}/relay?x=1` },
        { kind: SpanKind.SERVER }
      );

      const [plain, withSecret] = exportedSpans();
      expect(plain?.attributes['http.target']).toBe('/api/employees');
      expect(withSecret?.attributes['http.target']).toBe('/bot<redacted>/relay');
      expectRawToContain(SENTINEL_TARGET, SENTINEL_FRAGMENT, SENTINEL_BOT_TOKEN);
      expectNothingExportedFrom(SENTINEL_TARGET, SENTINEL_FRAGMENT, SENTINEL_BOT_TOKEN);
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
    // From storage-api's routes. The first segment after /object/ or /render/image/ can be a
    // variant keyword or a bucket of the same name, so everything after a known variant prefix is
    // redacted (bucket included), and the bucket is kept only on the plain direct route.
    const cases: Array<[string, string, string]> = [
      ['direct object', `/object/avatars/uid/${SENTINEL_KEY}.png`, '/object/avatars/<redacted>'],
      [
        'a key with one segment',
        `/object/avatars/${SENTINEL_KEY}.png`,
        '/object/avatars/<redacted>',
      ],
      ['signed URL', `/object/sign/avatars/uid/${SENTINEL_KEY}.png`, '/object/sign/<redacted>'],
      ['public URL', `/object/public/avatars/uid/${SENTINEL_KEY}.png`, '/object/public/<redacted>'],
      [
        'authenticated URL',
        `/object/authenticated/avatars/uid/${SENTINEL_KEY}.png`,
        '/object/authenticated/<redacted>',
      ],
      ['object info', `/object/info/avatars/uid/${SENTINEL_KEY}.png`, '/object/info/<redacted>'],
      [
        'object info (public)',
        `/object/info/public/avatars/uid/${SENTINEL_KEY}.png`,
        '/object/info/public/<redacted>',
      ],
      [
        'object info (authenticated)',
        `/object/info/authenticated/avatars/uid/${SENTINEL_KEY}.png`,
        '/object/info/authenticated/<redacted>',
      ],
      [
        'signed upload',
        `/object/upload/sign/avatars/uid/${SENTINEL_KEY}.png`,
        '/object/upload/sign/<redacted>',
      ],
      [
        'a bucket named upload, whose key starts with a bucket-like segment',
        `/object/upload/${SENTINEL_BUCKET_WORD}/uid/${SENTINEL_KEY}.png`,
        '/object/upload/<redacted>',
      ],
      [
        'image render (public)',
        `/render/image/public/avatars/uid/${SENTINEL_KEY}.png`,
        '/render/image/public/<redacted>',
      ],
      [
        'image render (authenticated)',
        `/render/image/authenticated/avatars/uid/${SENTINEL_KEY}.png`,
        '/render/image/authenticated/<redacted>',
      ],
      [
        'image render (signed)',
        `/render/image/sign/avatars/uid/${SENTINEL_KEY}.png`,
        '/render/image/sign/<redacted>',
      ],
    ];

    it.each(cases)(
      'redacts from the first ambiguous segment: %s',
      async (_label, path, expected) => {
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
        expectRawToContain(SENTINEL_KEY, SENTINEL_TOKEN);
        expectNothingExportedFrom(SENTINEL_KEY, SENTINEL_TOKEN, SENTINEL_BUCKET_WORD);
      }
    );

    it('redacts the key in an incoming target and in a path-only value', async () => {
      makeSpan('GET', {
        'http.target': `/storage/v1/object/sign/avatars/${SENTINEL_KEY}.png?token=${SENTINEL_TOKEN}`,
        'url.path': `/storage/v1/object/public/avatars/${SENTINEL_KEY}.png`,
      });

      const [span] = exportedSpans();
      expect(span?.attributes['http.target']).toBe('/storage/v1/object/sign/<redacted>');
      expect(span?.attributes['url.path']).toBe('/storage/v1/object/public/<redacted>');
      expectRawToContain(SENTINEL_KEY, SENTINEL_TOKEN);
      expectNothingExportedFrom(SENTINEL_KEY, SENTINEL_TOKEN);
    });

    it('leaves a non-storage path alone', async () => {
      makeSpan(`fetch GET https://${HOST}/auth/v1/user`, {
        'http.url': `https://${HOST}/auth/v1/user`,
      });

      expect(exportedSpans()[0]?.attributes['http.url']).toBe(`https://${HOST}/auth/v1/user`);
    });
  });

  describe('secrets in the path', () => {
    const uuid = '4f1c8a52-9d3e-4b7a-8c60-1e2d3f4a5b6c';

    it('redacts a Telegram bot token in /bot…/ and /file/bot…/ URLs, in the name and in attributes', async () => {
      const send = `https://api.telegram.org/bot${BOT_ID}:${SENTINEL_BOT_TOKEN}/sendMessage`;
      const file = `https://api.telegram.org/file/bot${BOT_ID}:${SENTINEL_BOT_TOKEN}/photos/file_1.jpg`;
      makeSpan(`fetch POST ${send}`, {
        'http.url': send,
        'resource.name': send,
        'http.method': 'POST',
      });
      makeSpan(`fetch GET ${file}`, { 'http.url': file, 'resource.name': file });

      const [sendSpan, fileSpan] = exportedSpans();
      expect(sendSpan?.name).toBe('fetch POST https://api.telegram.org/bot<redacted>/sendMessage');
      expect(sendSpan?.attributes['http.url']).toBe(
        'https://api.telegram.org/bot<redacted>/sendMessage'
      );
      expect(sendSpan?.attributes['resource.name']).toBe(
        'https://api.telegram.org/bot<redacted>/sendMessage'
      );
      expect(fileSpan?.attributes['http.url']).toBe(
        'https://api.telegram.org/file/bot<redacted>/photos/file_1.jpg'
      );
      expectRawToContain(SENTINEL_BOT_TOKEN, BOT_ID);
      expectNothingExportedFrom(SENTINEL_BOT_TOKEN, BOT_ID);
    });

    it('redacts a bot token wherever it appears in a message, URL or not', async () => {
      makeSpan(
        'telegram.send',
        {},
        {
          error: new Error(
            `connect ETIMEDOUT api.telegram.org /bot${BOT_ID}:${SENTINEL_BOT_TOKEN}/getMe`
          ),
        }
      );

      const [event] = exportedSpans()[0]?.events ?? [];
      expect(String(event?.attributes?.['exception.message'])).toBe(
        'connect ETIMEDOUT api.telegram.org /bot<redacted>/getMe'
      );
      expectRawToContain(SENTINEL_BOT_TOKEN);
      expectNothingExportedFrom(SENTINEL_BOT_TOKEN, BOT_ID);
    });

    it('redacts the Inngest event key and an n8n webhook id', async () => {
      const inngest = `https://inn.gs/e/${SENTINEL_EVENT_KEY}`;
      const webhook = `https://n8n.example.test/webhook/${SENTINEL_WEBHOOK_PATH}`;
      const test = `https://n8n.example.test/webhook-test/${SENTINEL_WEBHOOK_PATH}`;
      makeSpan(`fetch POST ${inngest}`, { 'http.url': inngest });
      makeSpan(`fetch POST ${webhook}`, { 'http.url': webhook });
      makeSpan(`fetch POST ${test}`, { 'http.url': test });

      const [a, b, c] = exportedSpans();
      expect(a?.attributes['http.url']).toBe('https://inn.gs/e/<redacted>');
      expect(a?.name).toBe('fetch POST https://inn.gs/e/<redacted>');
      expect(b?.attributes['http.url']).toBe('https://n8n.example.test/webhook/<redacted>');
      expect(c?.attributes['http.url']).toBe('https://n8n.example.test/webhook-test/<redacted>');
      expectRawToContain(SENTINEL_EVENT_KEY, SENTINEL_WEBHOOK_PATH);
      expectNothingExportedFrom(SENTINEL_EVENT_KEY, SENTINEL_WEBHOOK_PATH);
    });

    it('redacts a long token-like segment, also with an extension and at the 32 character boundary', async () => {
      const drive = `https://www.googleapis.com/drive/v3/files/${SENTINEL_SECRET_SEGMENT}`;
      const withExtension = `https://files.example.test/d/${SENTINEL_SECRET_SEGMENT}.png`;
      const hex = '0123456789abcdef'.repeat(2);
      const mixed = 'aB'.repeat(16);
      makeSpan(`fetch GET ${drive}?fields=id`, { 'http.url': `${drive}?fields=id` });
      makeSpan('fetch GET', { 'http.url': withExtension });
      makeSpan('fetch GET', { 'http.url': `https://files.example.test/x/${hex}/${mixed}` });

      const [a, b, c] = exportedSpans();
      expect(a?.attributes['http.url']).toBe(
        'https://www.googleapis.com/drive/v3/files/<redacted>'
      );
      expect(a?.name).toBe('fetch GET https://www.googleapis.com/drive/v3/files/<redacted>');
      expect(b?.attributes['http.url']).toBe('https://files.example.test/d/<redacted>');
      expect(c?.attributes['http.url']).toBe('https://files.example.test/x/<redacted>/<redacted>');
      expectRawToContain(SENTINEL_SECRET_SEGMENT, hex, mixed);
      expectNothingExportedFrom(SENTINEL_SECRET_SEGMENT, hex, mixed);
    });

    it('keeps UUIDs, long slugs, snake_case names and ordinary paths', async () => {
      const urls = [
        `https://${HOST}/rest/v1/employees`,
        `https://${HOST}/rest/v1/employees/${uuid}`,
        `https://${HOST}/rest/v1/rpc/match_knowledge_chunks_for_assistant_v2`,
        'https://www.example.test/docs/a-very-long-kebab-case-slug-about-onboarding-policy',
        'https://www.example.test/files/report-2024-quarterly-financial-summary.pdf',
        `https://${HOST}/functions/v1/transcribe-recording`,
      ];
      for (const url of urls) {
        makeSpan(`fetch GET ${url}`, { 'http.url': url, 'resource.name': url });
      }

      const out = exportedSpans();
      expect(out.map((span) => span.attributes['http.url'])).toEqual(urls);
      expect(out.map((span) => span.name)).toEqual(urls.map((url) => `fetch GET ${url}`));
    });
  });

  describe('messages, status and exceptions', () => {
    it('redacts URLs in the status message', async () => {
      makeSpan(
        'fetch GET',
        { 'http.method': 'GET' },
        {
          statusMessage: `fetch failed: GET https://${HOST}/rest/v1/x?select=${SENTINEL_STATUS} 503`,
        }
      );

      expect(exportedSpans()[0]?.status).toEqual({
        code: SpanStatusCode.ERROR,
        message: `fetch failed: GET https://${HOST}/rest/v1/x 503`,
      });
      expectRawToContain(SENTINEL_STATUS);
      expectNothingExportedFrom(SENTINEL_STATUS);
    });

    it('redacts URLs in exception.message and exception.stacktrace', async () => {
      const error = new Error(
        `request to https://${HOST}/rest/v1/x?q=${SENTINEL_EXCEPTION} failed`
      );
      makeSpan('fetch GET', { 'http.method': 'GET' }, { error });

      const [event] = exportedSpans()[0]?.events ?? [];
      expect(event?.name).toBe('exception');
      expect(event?.attributes?.['exception.message']).toBe(
        `request to https://${HOST}/rest/v1/x failed`
      );
      expect(String(event?.attributes?.['exception.stacktrace'])).toContain(
        `Error: request to https://${HOST}/rest/v1/x failed`
      );
      // The stack frames are untouched, so the stack is still useful.
      expect(String(event?.attributes?.['exception.stacktrace'])).toContain('\n    at ');
      expect(event?.attributes?.['exception.type']).toBe('Error');
      expectRawToContain(SENTINEL_EXCEPTION);
      expectNothingExportedFrom(SENTINEL_EXCEPTION);
    });

    it('redacts a URL that is glued to other text: brackets, quotes and colons', async () => {
      makeSpan(
        `fetch GET (https://${HOST}/rest/v1/x?token=${SENTINEL_GLUED})`,
        {
          'error.message': `failed:https://${HOST}/rest/v1/y?k=${SENTINEL_GLUED} ok`,
          'custom.payload': `{"url":"https://${HOST}/rest/v1/z?k=${SENTINEL_EMBEDDED}","ok":false}`,
        },
        { statusMessage: `[${`https://${HOST}/rest/v1/w?k=${SENTINEL_STATUS}`}]` }
      );

      const [span] = exportedSpans();
      expect(span?.name).toBe(`fetch GET (https://${HOST}/rest/v1/x)`);
      expect(span?.attributes['error.message']).toBe(`failed:https://${HOST}/rest/v1/y ok`);
      expect(span?.attributes['custom.payload']).toBe(
        `{"url":"https://${HOST}/rest/v1/z","ok":false}`
      );
      expect(span?.status.message).toBe(`[https://${HOST}/rest/v1/w]`);
      expectRawToContain(SENTINEL_GLUED, SENTINEL_EMBEDDED, SENTINEL_STATUS);
      expectNothingExportedFrom(SENTINEL_GLUED, SENTINEL_EMBEDDED, SENTINEL_STATUS);
    });

    it('redacts a protocol-relative URL in text and in a URL attribute', async () => {
      makeSpan(
        'fetch GET',
        { 'http.url': `//${HOST}/rest/v1/x?k=${SENTINEL_PROTOCOL_RELATIVE}` },
        { statusMessage: `redirected to //${HOST}/rest/v1/y?k=${SENTINEL_PROTOCOL_RELATIVE} now` }
      );

      const [span] = exportedSpans();
      expect(span?.attributes['http.url']).toBe(`//${HOST}/rest/v1/x`);
      expect(span?.status.message).toBe(`redirected to //${HOST}/rest/v1/y now`);
      expectRawToContain(SENTINEL_PROTOCOL_RELATIVE);
      expectNothingExportedFrom(SENTINEL_PROTOCOL_RELATIVE);
    });

    it('redacts a URL in an event attribute that is not a URL key', async () => {
      makeSpan(
        'ai-chat-request',
        {},
        {
          events: [
            ['retry', { reason: `see https://${HOST}/rest/v1/x?k=${SENTINEL_EVENT} for details` }],
          ],
        }
      );

      const [event] = exportedSpans()[0]?.events ?? [];
      expect(event?.attributes?.reason).toBe(`see https://${HOST}/rest/v1/x for details`);
      expectRawToContain(SENTINEL_EVENT);
      expectNothingExportedFrom(SENTINEL_EVENT);
    });

    it('leaves text without a URL alone', async () => {
      makeSpan(
        'ai-chat-request',
        {},
        { statusMessage: 'what? item #3 at /not/a/url?really // done' }
      );

      expect(exportedSpans()[0]?.status.message).toBe('what? item #3 at /not/a/url?really // done');
    });
  });

  describe('query-shaped text anywhere in free text', () => {
    interface Case {
      label: string;
      text: string;
      expected: string;
      sentinels: Array<string>;
    }
    const cases: Array<Case> = [
      {
        label: 'protocol-relative URL without a dotted host',
        text: `redirect failed (//localhost/api/resources/mux/webhook?token=${SENTINEL_NO_DOT_HOST})`,
        expected: 'redirect failed (//localhost/api/resources/mux/webhook?<redacted>)',
        sentinels: [SENTINEL_NO_DOT_HOST],
      },
      {
        label: 'request target glued to punctuation',
        text: `POST (/api/resources/mux/webhook?token=${SENTINEL_GLUED_TARGET})`,
        expected: 'POST (/api/resources/mux/webhook?<redacted>)',
        sentinels: [SENTINEL_GLUED_TARGET],
      },
      {
        label: 'query after a bare word',
        text: `retry webhook?token=${SENTINEL_BARE_WORD} later`,
        expected: 'retry webhook?<redacted> later',
        sentinels: [SENTINEL_BARE_WORD],
      },
      {
        label: 'an & chained second parameter',
        text: `POST (/api/x?page=${SENTINEL_CHAIN_FIRST}&token=${SENTINEL_CHAIN_SECOND}&b=1)`,
        expected: 'POST (/api/x?<redacted>)',
        sentinels: [SENTINEL_CHAIN_FIRST, SENTINEL_CHAIN_SECOND],
      },
      {
        label: 'a quoted target and a comma-separated list',
        text: `{"target":"/api/x?token=${SENTINEL_GLUED_TARGET}","next":"ok"} [/api/y?k=${SENTINEL_CHAIN_FIRST}, done]`,
        expected: '{"target":"/api/x?<redacted>","next":"ok"} [/api/y?<redacted>, done]',
        sentinels: [SENTINEL_GLUED_TARGET, SENTINEL_CHAIN_FIRST],
      },
      {
        label: 'path rules still run on the path before the query: webhook id',
        text: `POST (/webhook/${SENTINEL_WEBHOOK_PATH}/extra?token=${SENTINEL_QUERY_AFTER_SECRET})`,
        expected: 'POST (/webhook/<redacted>?<redacted>)',
        sentinels: [SENTINEL_WEBHOOK_PATH, SENTINEL_QUERY_AFTER_SECRET],
      },
      {
        label: 'path rules still run on the path before the query: Telegram token',
        text: `POST (/bot${BOT_ID}:${SENTINEL_BOT_TOKEN}/getMe?x=${SENTINEL_QUERY_AFTER_SECRET})`,
        expected: 'POST (/bot<redacted>/getMe?<redacted>)',
        sentinels: [SENTINEL_BOT_TOKEN, BOT_ID, SENTINEL_QUERY_AFTER_SECRET],
      },
      {
        label: 'path rules still run on the path before the query: Inngest key and long segment',
        text: `PUT (/e/${SENTINEL_EVENT_KEY}?x=1) GET (/files/${SENTINEL_SECRET_SEGMENT}?y=2)`,
        expected: 'PUT (/e/<redacted>?<redacted>) GET (/files/<redacted>?<redacted>)',
        sentinels: [SENTINEL_EVENT_KEY, SENTINEL_SECRET_SEGMENT],
      },
      {
        label: 'path rules on a protocol-relative target with a query',
        text: `moved (//localhost/webhook/${SENTINEL_WEBHOOK_PATH}?x=1)`,
        expected: 'moved (//localhost/webhook/<redacted>?<redacted>)',
        sentinels: [SENTINEL_WEBHOOK_PATH],
      },
      {
        label: 'a fragment after a path',
        text: `GET (/docs/page#${SENTINEL_TEXT_FRAGMENT})`,
        expected: 'GET (/docs/page)',
        sentinels: [SENTINEL_TEXT_FRAGMENT],
      },
      {
        label: 'a fragment after a query',
        text: `GET (/docs/page?a=1#${SENTINEL_TEXT_FRAGMENT}) done`,
        expected: 'GET (/docs/page?<redacted>) done',
        sentinels: [SENTINEL_TEXT_FRAGMENT],
      },
    ];

    function exportedTexts(text: string) {
      const error = new Error(text);
      makeSpan(text, { note: text }, { statusMessage: text, error });
      const [span] = exportedSpans();
      const [event] = span?.events ?? [];
      return {
        name: span?.name,
        status: span?.status.message,
        attribute: span?.attributes.note,
        exceptionMessage: event?.attributes?.['exception.message'],
        stackFirstLine: String(event?.attributes?.['exception.stacktrace']).split('\n')[0],
      };
    }

    it.each(cases)('redacts it in names, status, exception and attributes: $label', (testCase) => {
      const out = exportedTexts(testCase.text);

      expect(out.name).toBe(testCase.expected);
      expect(out.status).toBe(testCase.expected);
      expect(out.attribute).toBe(testCase.expected);
      expect(out.exceptionMessage).toBe(testCase.expected);
      expect(out.stackFirstLine).toBe(`Error: ${testCase.expected}`);
      expectRawToContain(...testCase.sentinels);
      expectNothingExportedFrom(...testCase.sentinels);
    });

    const prose = [
      'Is it ready? Yes, item #3 is done // really',
      'what is x ? y = z',
      'Did the upload finish? status=ok',
    ];

    it.each(prose)('leaves ordinary prose alone: %s', (text) => {
      const out = exportedTexts(text);

      expect(out.name).toBe(text);
      expect(out.status).toBe(text);
      expect(out.attribute).toBe(text);
      expect(out.exceptionMessage).toBe(text);
      expect(out.stackFirstLine).toBe(`Error: ${text}`);
    });
  });

  describe('other URL-bearing keys and links', () => {
    it('redacts vercel.matched_path and keeps its path', async () => {
      makeSpan(
        'GET /directory',
        { 'vercel.matched_path': `/directory?q=${SENTINEL_MATCHED}` },
        { kind: SpanKind.SERVER }
      );

      expect(exportedSpans()[0]?.attributes['vercel.matched_path']).toBe('/directory');
      expectRawToContain(SENTINEL_MATCHED);
      expectNothingExportedFrom(SENTINEL_MATCHED);
    });

    it('redacts link attributes with the same rules', async () => {
      makeSpan(
        'job',
        {},
        {
          links: [
            {
              'http.url': `https://${HOST}/storage/v1/object/sign/avatars/${SENTINEL_KEY}.png?token=${SENTINEL_LINK}`,
              note: `see https://${HOST}/rest/v1/x?k=${SENTINEL_LINK}`,
              keep: 'as is',
            },
          ],
        }
      );

      const [link] = exportedSpans()[0]?.links ?? [];
      expect(link?.attributes?.['http.url']).toBe(
        `https://${HOST}/storage/v1/object/sign/<redacted>`
      );
      expect(link?.attributes?.note).toBe(`see https://${HOST}/rest/v1/x`);
      expect(link?.attributes?.keep).toBe('as is');
      expect(link?.context).toEqual(LINKED_CONTEXT);
      expectRawToContain(SENTINEL_KEY, SENTINEL_LINK);
      expectNothingExportedFrom(SENTINEL_KEY, SENTINEL_LINK);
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

const WIRE_SENTINELS = [
  SENTINEL_KEY,
  SENTINEL_TOKEN,
  SENTINEL_FILTER,
  SENTINEL_FRAGMENT,
  SENTINEL_EXCEPTION,
  SENTINEL_STATUS,
];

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
      const span = sender
        .getTracer('end-to-end')
        .startSpan(spanName, { kind: SpanKind.CLIENT, attributes: { 'http.url': url } });
      span.recordException(
        new Error(`request to https://${HOST}/rest/v1/x?q=${SENTINEL_EXCEPTION} failed`)
      );
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: `GET (https://${HOST}/rest/v1/y?select=${SENTINEL_STATUS})`,
      });
      span.end();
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
    // The unwrapped exporter puts every one of these values on the wire, so the wrapped one is
    // doing the work.
    for (const sentinel of WIRE_SENTINELS) {
      expect(control?.toString('latin1'), `control should carry ${sentinel}`).toContain(sentinel);
    }
    expect(wrapped?.toString('latin1')).toContain('redacted-span');
    expect(wrapped?.toString('latin1')).toContain(
      `https://${HOST}/storage/v1/object/sign/<redacted>`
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

  beforeEach(() => {
    realRaw.reset();
    realRedacted.reset();
  });

  async function fetchAndWait(url: string): Promise<void> {
    const response = await fetch(url);
    await response.text();
    // The instrumentation ends the span after it has read the response body, so wait for it.
    for (let attempt = 0; attempt < 50 && realRedacted.getFinishedSpans().length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it('exports the Telegram-style fetch span without the token in its path', async () => {
    await fetchAndWait(`${origin}/bot${BOT_ID}:${SENTINEL_BOT_TOKEN}/getMe`);

    // The instrumentation really did record the token, so the redaction is doing the work.
    const rawText = JSON.stringify(realRaw.getFinishedSpans().map((s) => [s.name, s.attributes]));
    expect(rawText).toContain(SENTINEL_BOT_TOKEN);
    expect(rawText).toContain(BOT_ID);

    const span = onlySpan(realRedacted.getFinishedSpans(), 'fetch GET');
    expect(span.name).toBe(`fetch GET ${origin}/bot<redacted>/getMe`);
    expect(span.attributes['http.url']).toBe(`${origin}/bot<redacted>/getMe`);
    const everything = JSON.stringify(
      realRedacted.getFinishedSpans().map((s) => [s.name, s.attributes, s.events])
    );
    expect(everything).not.toContain(SENTINEL_BOT_TOKEN);
    expect(everything).not.toContain(BOT_ID);
  });

  it('exports the fetch span with its method, host, path and status but not the filter', async () => {
    const path = '/rest/v1/employees';
    await fetchAndWait(`${origin}${path}?email=eq.${SENTINEL_FILTER}#${SENTINEL_FRAGMENT}`);

    // The instrumentation really did record every value sent, so the redaction is doing the work.
    const rawText = JSON.stringify(realRaw.getFinishedSpans().map((s) => [s.name, s.attributes]));
    for (const sentinel of [SENTINEL_FILTER, SENTINEL_FRAGMENT]) {
      expect(rawText, `the raw span should carry ${sentinel}`).toContain(sentinel);
    }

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
