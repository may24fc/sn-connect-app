import { appendServerTiming, recordTiming, startTiming } from '@/lib/observability/timing';
import { createInsightAnswerStream } from '@/lib/performance/insights/answer-stream';
import {
  type InsightConversation,
  getConversation,
} from '@/lib/performance/insights/conversations';
import { checkInsightRateLimit, prepareInsightTurn } from '@/lib/performance/insights/turn';
import { performanceInsightChatSchema } from '@/lib/schemas/performance.schema';
import { type NextRequest, NextResponse } from 'next/server';
import { requireInsightAdmin } from '../_lib';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const ROUTE = '/api/performance/insights/chat';
const TIMING_SCOPE = 'insight';

function timing(operation: string, layer: string, startedAt: number): number {
  return recordTiming({ scope: TIMING_SCOPE, layer, operation, route: ROUTE, startedAt });
}

export async function POST(request: NextRequest) {
  const requestStartedAt = startTiming();

  try {
    const auth = await requireInsightAdmin();
    if (!auth.ok) return auth.response;
    const authMs = timing('auth', 'api', requestStartedAt);

    const parsed = performanceInsightChatSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid question', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    if (!process.env.OPENAI_API_KEY) {
      return NextResponse.json({ error: 'AI is not configured' }, { status: 503 });
    }

    const { supabase, supabaseAdmin, user } = auth.context;
    const input = parsed.data;

    const limit = await checkInsightRateLimit(supabaseAdmin, user.id);
    if (!limit.allowed) {
      return NextResponse.json(
        {
          error: 'Question limit reached. Try again later.',
          details: { retryAfterSeconds: limit.retryAfterSeconds },
        },
        { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } }
      );
    }

    const existing: InsightConversation | null = input.conversationId
      ? await getConversation(supabase, input.conversationId)
      : null;
    if (input.conversationId && !existing) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }

    const prepared = await prepareInsightTurn({
      supabase,
      supabaseAdmin,
      userId: user.id,
      existing,
      evaluationKind: input.evaluationKind,
      periodKey: input.periodKey,
      monthsBack: input.monthsBack,
      question: input.message,
      requestSignal: request.signal,
      requestStartedAt,
      route: ROUTE,
      timingScope: TIMING_SCOPE,
    });
    if (!prepared.ok) {
      return NextResponse.json(
        { error: 'No reflections are available for this month or the months before it.' },
        { status: 422 }
      );
    }
    const { contextMs, persistMs } = prepared;
    const stream = createInsightAnswerStream(prepared.params);

    const headers = new Headers({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    appendServerTiming(headers, 'insight_auth', authMs, 'Auth and role');
    appendServerTiming(headers, 'insight_context', contextMs, 'Load and render context');
    appendServerTiming(headers, 'insight_persist', persistMs, 'Save question');

    return new Response(stream, { headers });
  } catch (error) {
    console.error('POST /api/performance/insights/chat error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
