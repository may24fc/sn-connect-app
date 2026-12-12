import { beforeEach, describe, expect, it, vi } from 'vitest';

/** PR4: `onSettled` reports the saved insight message even after a client abort. Fictional data. */

const mocks = vi.hoisted(() => ({ insertMessage: vi.fn(), touchConversation: vi.fn() }));
vi.mock('@/lib/performance/insights/conversations', () => ({
  insertMessage: mocks.insertMessage,
  touchConversation: mocks.touchConversation,
}));
vi.mock('@/lib/audit', () => ({ logActivity: vi.fn() }));
vi.mock('langwatch/observability', () => {
  const span = {
    setType: () => span,
    setRequestModel: () => span,
    setAttribute: () => span,
    setMetrics: () => span,
    end: () => span,
  };
  return { getLangWatchTracer: () => ({ startSpan: () => span }) };
});

import {
  type InsightAnswerSettled,
  type InsightAnswerStreamParams,
  createInsightAnswerStream,
} from '@/lib/performance/insights/answer-stream';

const MESSAGE_ID = '00000000-0000-4000-8000-000000000301';

function params(
  signal: AbortSignal,
  generate: InsightAnswerStreamParams['generate'],
  onSettled: (result: InsightAnswerSettled) => Promise<void>
): InsightAnswerStreamParams {
  return {
    supabase: {} as InsightAnswerStreamParams['supabase'],
    supabaseAdmin: {} as InsightAnswerStreamParams['supabaseAdmin'],
    userId: '00000000-0000-4000-8000-000000000001',
    conversation: {
      id: '00000000-0000-4000-8000-000000000201',
      title: 'Fictional',
      evaluationKind: 'five_percent',
      periodKey: '2026-11',
      monthsBack: 3,
    } as InsightAnswerStreamParams['conversation'],
    created: false,
    question: 'How did the fictional team reflect?',
    rendered: {
      snapshotHash: 'hash',
      tokenEstimate: 10,
      meta: {
        periodKey: '2026-11',
        monthsIncluded: ['2026-11'],
        submittedCount: 1,
        pendingCount: 0,
        truncationLevel: 0,
        priorMode: 'none',
      },
    } as unknown as InsightAnswerStreamParams['rendered'],
    systemPrompt: 'system',
    modelMessages: [{ role: 'user', content: 'question' }],
    dataChangedSinceLastAnswer: false,
    requestSignal: signal,
    requestStartedAt: 0,
    route: '/test',
    pseudonymizer: {
      createStreamRestorer: () => ({ push: (text: string) => text, flush: () => '' }),
      tokenCount: 0,
      mentionCount: () => 0,
    } as unknown as InsightAnswerStreamParams['pseudonymizer'],
    ...(generate ? { generate } : {}),
    onSettled,
  };
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

describe('createInsightAnswerStream onSettled', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.insertMessage.mockResolvedValue(MESSAGE_ID);
    mocks.touchConversation.mockResolvedValue(undefined);
  });

  it('reports the saved message before the stream closes', async () => {
    const settled: Array<InsightAnswerSettled> = [];
    const body = await drain(
      createInsightAnswerStream(
        params(
          new AbortController().signal,
          async function* () {
            yield { type: 'text_delta', text: 'Fictional answer.' };
            yield { type: 'done', usage: { inputTokens: 5, outputTokens: 2 } };
          },
          async (result) => {
            settled.push(result);
          }
        )
      )
    );
    expect(body).toContain('Fictional answer.');
    expect(settled).toEqual([
      {
        messageId: MESSAGE_ID,
        outcome: 'complete',
        persistFailed: false,
        usage: { inputTokens: 5, outputTokens: 2 },
      },
    ]);
  });

  it('still reports the saved message, as aborted, after the client leaves', async () => {
    const controller = new AbortController();
    const settled: Array<InsightAnswerSettled> = [];
    await drain(
      createInsightAnswerStream(
        params(
          controller.signal,
          async function* () {
            yield { type: 'text_delta', text: 'Partial ' };
            controller.abort();
            yield { type: 'text_delta', text: 'answer.' };
          },
          async (result) => {
            settled.push(result);
          }
        )
      )
    );
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ messageId: MESSAGE_ID, outcome: 'aborted' });
  });

  it('starts aborted when the request signal is already aborted (S3)', async () => {
    const controller = new AbortController();
    controller.abort();
    const seen: Array<boolean> = [];
    const settled: Array<InsightAnswerSettled> = [];
    await drain(
      createInsightAnswerStream(
        params(
          controller.signal,
          async function* ({ signal }) {
            seen.push(signal.aborted);
            yield { type: 'text_delta', text: 'Should not stream.' };
          },
          async (result) => {
            settled.push(result);
          }
        )
      )
    );
    // The model call sees a cancelled signal; nothing is generated or billed past it.
    expect(seen.every((aborted) => aborted)).toBe(true);
    expect(settled[0]?.outcome).toBe('aborted');
  });

  it('closes the stream even when onSettled throws', async () => {
    const body = await drain(
      createInsightAnswerStream(
        params(
          new AbortController().signal,
          async function* () {
            yield { type: 'text_delta', text: 'Fictional.' };
          },
          async () => {
            throw new Error('caller failure');
          }
        )
      )
    );
    expect(body).toContain('"type":"done"');
  });
});
