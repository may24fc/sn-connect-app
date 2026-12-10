import { beforeAll, describe, expect, it } from 'vitest';
// @vitest-environment node
import {
  BOT_ID,
  type RegisterEvidence,
  SENTINEL_BOT_TOKEN,
  SENTINEL_FILTER,
  runRegisterScenario,
} from '../fixtures/trace-export-harness';

// Same as instrumentation-trace-export.test.ts, but the second default sink is the local collector
// that `@vercel/otel` adds when VERCEL_OTEL_ENDPOINTS is set. Separate file because the global
// tracer provider can only be registered once per module graph.

describe('register(): local collector from VERCEL_OTEL_ENDPOINTS', () => {
  let evidence: RegisterEvidence;

  beforeAll(async () => {
    evidence = await runRegisterScenario({
      collectorEnv: ({ port }) => ({
        VERCEL_OTEL_ENDPOINTS: '1',
        VERCEL_OTEL_ENDPOINTS_PORT: port,
      }),
    });
  }, 30_000);

  it('produced a fetch span that carries the secrets before redaction', () => {
    expect(evidence.rawIntoRedaction).toContain(SENTINEL_FILTER);
    expect(evidence.rawIntoRedaction).toContain(SENTINEL_BOT_TOKEN);
  });

  it('sends the span to LangWatch, redacted', () => {
    const body = evidence.langwatch.join('\n');
    expect(body).toContain('bot<redacted>/getMe');
    expect(body).not.toContain(SENTINEL_FILTER);
    expect(body).not.toContain(SENTINEL_BOT_TOKEN);
  });

  it('sends nothing unredacted to the collector or the Vercel runtime', () => {
    const everything = [...evidence.collector, JSON.stringify(evidence.runtime)].join('\n');
    expect(everything).not.toContain(SENTINEL_FILTER);
    expect(everything).not.toContain(SENTINEL_BOT_TOKEN);
    expect(everything).not.toContain(BOT_ID);
  });
});
