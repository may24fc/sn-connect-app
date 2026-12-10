import { beforeAll, describe, expect, it } from 'vitest';
// @vitest-environment node
import {
  BOT_ID,
  type RegisterEvidence,
  SENTINEL_BOT_TOKEN,
  SENTINEL_FILTER,
  runRegisterScenario,
} from '../fixtures/trace-export-harness';

// `register()` is called exactly as Next.js calls it, with no span processors passed in by the
// test. If `@vercel/otel` falls back to its default `auto` processors, they export the original
// span to the Vercel runtime and to an OTLP collector from OTEL_EXPORTER_OTLP_ENDPOINT, and the
// sentinels reach those sinks unredacted.

describe('register(): OTLP collector from OTEL_EXPORTER_OTLP_ENDPOINT, Vercel runtime present', () => {
  let evidence: RegisterEvidence;

  beforeAll(async () => {
    evidence = await runRegisterScenario({
      collectorEnv: ({ origin }) => ({ OTEL_EXPORTER_OTLP_ENDPOINT: origin }),
    });
  }, 30_000);

  it('produced a fetch span that carries the secrets before redaction', () => {
    // Control: without this the checks below would pass on an empty export.
    expect(evidence.rawIntoRedaction).toContain(SENTINEL_FILTER);
    expect(evidence.rawIntoRedaction).toContain(SENTINEL_BOT_TOKEN);
    expect(evidence.rawIntoRedaction).toContain(BOT_ID);
  });

  it('sends the span to LangWatch, redacted', () => {
    const body = evidence.langwatch.join('\n');
    expect(body).toContain('bot<redacted>/getMe');
    expect(body).not.toContain(SENTINEL_FILTER);
    expect(body).not.toContain(SENTINEL_BOT_TOKEN);
    expect(body).not.toContain(BOT_ID);
  });

  it('sends nothing unredacted to the OTLP collector', () => {
    const body = evidence.collector.join('\n');
    expect(body).not.toContain(SENTINEL_FILTER);
    expect(body).not.toContain(SENTINEL_BOT_TOKEN);
    expect(body).not.toContain(BOT_ID);
  });

  it('reports nothing unredacted to the Vercel runtime', () => {
    const reported = JSON.stringify(evidence.runtime);
    expect(reported).not.toContain(SENTINEL_FILTER);
    expect(reported).not.toContain(SENTINEL_BOT_TOKEN);
    expect(reported).not.toContain(BOT_ID);
  });
});
