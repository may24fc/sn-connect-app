import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RedactingSpanExporter } from '@/lib/observability/redacting-span-exporter';
import { trace } from '@opentelemetry/api';
import { vi } from 'vitest';

// Drives the real `register()` from instrumentation.ts, with no span processors configured by the
// test, so that whatever `@vercel/otel` installs by default is what runs. Every place a span could
// leave the process is a local sink: the LangWatch endpoint, an OTLP collector (from the
// environment or from VERCEL_OTEL_ENDPOINTS), and the Vercel runtime's `reportSpans` hook.

export const SENTINEL_FILTER = 'SentinelRegisterFilter4b1e';
export const SENTINEL_BOT_TOKEN = 'SentinelRegisterBotToken8c2f';
export const BOT_ID = '987654321';

interface Sink {
  origin: string;
  bodies: Array<string>;
  close: () => Promise<void>;
}

async function startSink(responseBody: string): Promise<Sink> {
  const bodies: Array<string> = [];
  const server: Server = createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('latin1'));
      response.setHeader('content-type', 'application/json');
      response.statusCode = 200;
      response.end(responseBody);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    bodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const REQUEST_CONTEXT = Symbol.for('@vercel/request-context');

/** Pretends to be the Vercel runtime, which `@vercel/otel` reports spans to when it finds it. */
function installFakeVercelRuntime(reports: Array<unknown>): () => void {
  const holder = globalThis as Record<symbol, unknown>;
  holder[REQUEST_CONTEXT] = {
    get: () => ({
      headers: {},
      url: 'http://127.0.0.1/',
      waitUntil: () => undefined,
      telemetry: { reportSpans: (data: unknown) => reports.push(data) },
    }),
  };
  return () => Reflect.deleteProperty(holder, REQUEST_CONTEXT);
}

async function flushTracerProvider(): Promise<void> {
  // The global provider is a proxy around the real one, and @vercel/otel can bring its own copy of
  // the API package, so look at the shape instead of using `instanceof`.
  let provider: unknown = trace.getTracerProvider();
  if (typeof provider === 'object' && provider !== null && 'getDelegate' in provider) {
    const getDelegate = provider.getDelegate;
    if (typeof getDelegate === 'function') provider = Reflect.apply(getDelegate, provider, []);
  }
  if (typeof provider === 'object' && provider !== null && 'forceFlush' in provider) {
    const forceFlush = provider.forceFlush;
    if (typeof forceFlush === 'function') await Reflect.apply(forceFlush, provider, []);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface RegisterEvidence {
  /** The spans as the redacting exporter received them, which is what the app produced. */
  rawIntoRedaction: string;
  /** Request bodies the LangWatch endpoint received. */
  langwatch: Array<string>;
  /** Request bodies the OTLP collector received. */
  collector: Array<string>;
  /** What the Vercel runtime hook was handed. */
  runtime: Array<unknown>;
}

interface ScenarioOptions {
  /** Environment that points an OTLP collector at the given origin. */
  collectorEnv: (collector: { origin: string; port: string }) => Record<string, string>;
}

export async function runRegisterScenario(options: ScenarioOptions): Promise<RegisterEvidence> {
  const app = await startSink('[]');
  const langwatch = await startSink('{}');
  const collector = await startSink('{}');
  const runtime: Array<unknown> = [];
  const removeRuntime = installFakeVercelRuntime(runtime);

  const rawSpans: Array<string> = [];
  const original = RedactingSpanExporter.prototype.export;
  const exportSpy = vi
    .spyOn(RedactingSpanExporter.prototype, 'export')
    .mockImplementation(function (this: RedactingSpanExporter, spans, callback) {
      rawSpans.push(JSON.stringify(spans.map((span) => [span.name, span.attributes])));
      return original.call(this, spans, callback);
    });

  vi.stubEnv('NEXT_RUNTIME', 'nodejs');
  vi.stubEnv('LANGWATCH_API_KEY', 'stub-key'); // credential-check-allow: dummy value for a local stub endpoint, not a secret
  vi.stubEnv('LANGWATCH_ENDPOINT', langwatch.origin);
  for (const [name, value] of Object.entries(
    options.collectorEnv({ origin: collector.origin, port: new URL(collector.origin).port })
  )) {
    vi.stubEnv(name, value);
  }

  try {
    const { register } = await import('@/instrumentation');
    await register();

    const response = await fetch(
      `${app.origin}/bot${BOT_ID}:${SENTINEL_BOT_TOKEN}/getMe?email=eq.${SENTINEL_FILTER}`
    );
    await response.text();

    // The instrumentation ends the span once the body is read, and the processors batch, so flush
    // until the redacting exporter has seen the fetch span.
    for (let attempt = 0; attempt < 50 && rawSpans.length === 0; attempt++) {
      await sleep(20);
      await flushTracerProvider();
    }
    await flushTracerProvider();
    await sleep(100);

    return {
      rawIntoRedaction: rawSpans.join('\n'),
      langwatch: [...langwatch.bodies],
      collector: [...collector.bodies],
      runtime: [...runtime],
    };
  } finally {
    exportSpy.mockRestore();
    vi.unstubAllEnvs();
    removeRuntime();
    trace.disable();
    await Promise.all([app.close(), langwatch.close(), collector.close()]);
  }
}
