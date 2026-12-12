import 'server-only';
import { randomUUID } from 'node:crypto';
import { getAdminClient, getAuthedSupabase } from '@/app/api/ai/_lib';
import { isPerformanceAdmin } from '@/app/api/performance/_lib';
import { isAiChatRoleAllowed } from '@/lib/ai/chat-access';
import {
  OUT_OF_SCOPE_REPLY,
  fastIntentCall,
  fastMapCall,
  fixedAnswer,
} from '@/lib/ai/rag/generate';
import {
  type PersistStatus,
  logDbError,
  persistTurnAnswer,
  readTurnAnswers,
} from '@/lib/ai/rag/persist';
import { rpcSearch } from '@/lib/ai/rag/retrieve';
import { type RetrievalScope, resolveRetrievalScope } from '@/lib/ai/rag/scope';
import {
  type RagIntent,
  type StreamEvent,
  encodeStreamEvent,
  streamErrorEvent,
} from '@/lib/ai/rag/stream-events';
import { type TurnOutcome, openAiEmbed, runRagTurn, turnSpanAttributes } from '@/lib/ai/rag/turn';
import type { CitationRecord } from '@/lib/ai/rag/types';
import { RATE_LIMITS, enforceRateLimit } from '@/lib/api/rate-limit';
import { logActivity } from '@/lib/audit';
import { appendServerTiming, recordTiming, startTiming } from '@/lib/observability/timing';
import { isTraceContentEnabled } from '@/lib/observability/trace-content';
import { recordTraceException } from '@/lib/observability/traced-span';
import {
  type InsightAnswerSettled,
  createInsightAnswerStream,
} from '@/lib/performance/insights/answer-stream';
import { INSIGHT_MODEL } from '@/lib/performance/insights/config';
import {
  type InsightConversation,
  getConversation,
} from '@/lib/performance/insights/conversations';
import { checkInsightRateLimit, prepareInsightTurn } from '@/lib/performance/insights/turn';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { getLangWatchTracer } from 'langwatch/observability';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/**
 * The unified assistant v2 (PR4): one streamed turn per request, behind `UNIFIED_RAG_PIPELINE`
 * (D19). The route file dispatches here; v1 stays the default until PR5 flips it.
 *
 * Gate order (criterion 9): parse 400 → auth 401 → role 403 → thread ownership through RLS 404 →
 * API key 503 → rate limits 429. A foreign thread gets 404 before any key or limit check.
 *
 * After the gates the response is an SSE stream of v2 events (`lib/ai/rag/stream-events.ts`):
 * `meta` first, then what `runRagTurn` yields, then `done`. The turn row is inserted through the
 * caller's RLS client (ownership proof), and the answer is stored only through
 * `persist_unified_turn_answer` (D15). Spans, audit rows and logs carry metadata only.
 */

const ROUTE = '/api/ai/unified-chat';
const TIMING_SCOPE = 'unified_rag';
const HISTORY_QUESTIONS = 6;
const NO_REFLECTIONS_REPLY = 'No reflections are available for this month or the months before it.';

const tracer = getLangWatchTracer('sn-connect-unified-rag');

export const v2InputSchema = z
  .object({
    message: z.string().trim().min(1).max(2000),
    threadId: z.string().uuid().optional(),
    scopeHint: z.enum(['performance']).optional(),
    /** v1 selector, accepted until PR5 removes it (D20); only `performance` has an effect. */
    context: z.enum(['auto', 'knowledge', 'bsb', 'performance']).optional(),
    /** v1 legacy-conversation import; v2 threads only (rejected below). */
    conversationId: z.string().uuid().optional(),
    periodKey: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .optional(),
    monthsBack: z.number().int().min(0).max(6).optional(),
  })
  .strict();

type V2Input = z.infer<typeof v2InputSchema>;

interface Thread {
  id: string;
  performance_conversation_id: string | null;
  period_key: string | null;
  months_back: number | null;
}

const THREAD_COLUMNS = 'id, performance_conversation_id, period_key, months_back';

interface Caller {
  supabase: SupabaseClient;
  user: User;
  role: string | null;
}

function invalid(): NextResponse {
  return NextResponse.json({ error: 'Invalid chat request' }, { status: 400 });
}

function currentMonth(): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date());
  return `${parts.find((part) => part.type === 'year')?.value}-${parts.find((part) => part.type === 'month')?.value}`;
}

/** Earlier questions in the thread (oldest first, never answers) and the last turn's sources. */
async function loadThreadContext(
  caller: Caller,
  admin: SupabaseClient,
  scope: RetrievalScope,
  threadId: string
): Promise<{ history: Array<string>; carrySourceIds: Array<string> }> {
  const { data, error } = await caller.supabase
    .from('unified_ai_turns')
    .select('id, question, answer_version, uses_bsb')
    .eq('thread_id', threadId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(HISTORY_QUESTIONS);
  if (error) {
    logDbError('load_thread_history', error);
    return { history: [], carrySourceIds: [] };
  }
  const rows = (data ?? []) as Array<{
    id: string;
    question: string;
    answer_version: number;
    uses_bsb: boolean;
  }>;
  const history = rows.map((row) => row.question).reverse();
  const last = rows[0];
  // D16: answers that used meeting notes are read only behind the full caller gate, which the
  // scope already encodes (and the kill switch turns off).
  if (!last || last.answer_version !== 2 || (last.uses_bsb && !scope.includeBsb)) {
    return { history, carrySourceIds: [] };
  }
  const answers = await readTurnAnswers(admin, [last.id]);
  const stored = answers?.get(last.id);
  if (!stored || stored.redacted) return { history, carrySourceIds: [] };
  const carry = new Set<string>();
  for (const citation of stored.citations) {
    if (citation.kind === 'bsb' && !scope.includeBsb) continue;
    carry.add(citation.sourceId);
  }
  return { history, carrySourceIds: [...carry] };
}

function contextUsed(
  outcome: Pick<TurnOutcome, 'sources' | 'bsbRefs'>
): 'knowledge' | 'bsb' | 'combined' {
  const usesBsb = outcome.bsbRefs.length > 0;
  const usesKnowledge = outcome.sources.some((source) => source.kind === 'knowledge');
  if (usesBsb && usesKnowledge) return 'combined';
  return usesBsb ? 'bsb' : 'knowledge';
}

interface TurnRecord {
  turnId: string;
  intent: RagIntent;
  status: PersistStatus;
  answer: string;
  citations: ReadonlyArray<CitationRecord>;
  model: string | null;
  promptTokens: number;
  completionTokens: number;
  bsbRefs: TurnOutcome['bsbRefs'];
  contextUsed: 'knowledge' | 'bsb' | 'performance' | 'combined';
  performanceMessageId: string | null;
}

/**
 * Inserts the turn through the caller's RLS client (the insert policy is the ownership proof),
 * then stores the answer through the RPC. A turn whose answer couldn't be stored is removed, so
 * a reload never shows a question with a silently missing answer.
 */
async function persistTurn(
  caller: Caller,
  admin: SupabaseClient,
  threadId: string,
  question: string,
  record: TurnRecord
): Promise<{ ok: boolean; stored: boolean }> {
  const { error: insertError } = await caller.supabase.from('unified_ai_turns').insert({
    id: record.turnId,
    thread_id: threadId,
    user_id: caller.user.id,
    question,
    context_used: record.contextUsed,
    performance_message_id: record.performanceMessageId,
  });
  if (insertError) {
    logDbError('insert_unified_turn', insertError);
    return { ok: false, stored: false };
  }
  const persisted = await persistTurnAnswer(admin, record);
  if (!persisted.ok) {
    const { error: cleanupError } = await admin
      .from('unified_ai_turns')
      .delete()
      .eq('id', record.turnId)
      .eq('user_id', caller.user.id);
    if (cleanupError) logDbError('delete_unpersisted_turn', cleanupError);
    return { ok: false, stored: false };
  }
  const { error: touchError } = await caller.supabase
    .from('unified_ai_threads')
    .update({ updated_at: new Date().toISOString() })
    .eq('id', threadId)
    .eq('user_id', caller.user.id);
  if (touchError) logDbError('touch_unified_thread', touchError);
  return { ok: true, stored: persisted.stored };
}

/** Parses the insight library's v1 SSE frames from a byte stream. */
async function* readInsightFrames(
  stream: ReadableStream<Uint8Array>
): AsyncGenerator<Record<string, unknown>> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
        if (!frame.startsWith('data: ')) continue;
        try {
          const parsed: unknown = JSON.parse(frame.slice(6));
          if (parsed && typeof parsed === 'object') yield parsed as Record<string, unknown>;
        } catch {
          // Not a frame this reader understands.
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

interface PerformanceResult {
  status: PersistStatus;
  answer: string;
  messageId: string | null;
  usage: { inputTokens: number; outputTokens: number };
  model: string | null;
  outcome: 'answered' | 'not_admin' | 'rate_limited' | 'no_reflections' | 'failed';
}

/**
 * D10: a performance turn runs alone through the Insights library (RLS reads, pseudonymized
 * names, the insight tables and their 30-day purge, the insight rate limits). The unified turn
 * keeps only a pointer to the insight answer.
 */
async function* performanceTurn(
  caller: Caller,
  admin: SupabaseClient,
  thread: Thread,
  input: V2Input,
  signal: AbortSignal,
  requestStartedAt: number
): AsyncGenerator<StreamEvent, PerformanceResult> {
  const none = { inputTokens: 0, outputTokens: 0 };
  if (!isPerformanceAdmin(caller.role)) {
    yield* fixedAnswer(OUT_OF_SCOPE_REPLY);
    return {
      status: 'complete',
      answer: OUT_OF_SCOPE_REPLY,
      messageId: null,
      usage: none,
      model: null,
      outcome: 'not_admin',
    };
  }

  const limit = await checkInsightRateLimit(admin, caller.user.id);
  if (!limit.allowed) {
    yield streamErrorEvent('rate_limited');
    return {
      status: 'error',
      answer: '',
      messageId: null,
      usage: none,
      model: null,
      outcome: 'rate_limited',
    };
  }

  // A conversation removed by the 30-day purge (or deleted) starts a new one in the same thread.
  const existing: InsightConversation | null = thread.performance_conversation_id
    ? await getConversation(caller.supabase, thread.performance_conversation_id)
    : null;

  yield { type: 'status', phase: 'reading', label: 'Reading reflections…' };
  const prepared = await prepareInsightTurn({
    supabase: caller.supabase,
    supabaseAdmin: admin,
    userId: caller.user.id,
    existing,
    evaluationKind: 'five_percent',
    periodKey: thread.period_key ?? input.periodKey ?? currentMonth(),
    monthsBack: thread.months_back ?? input.monthsBack ?? 3,
    question: input.message,
    requestSignal: signal,
    requestStartedAt,
    route: ROUTE,
    timingScope: TIMING_SCOPE,
  });
  if (!prepared.ok) {
    yield* fixedAnswer(NO_REFLECTIONS_REPLY);
    return {
      status: 'complete',
      answer: NO_REFLECTIONS_REPLY,
      messageId: null,
      usage: none,
      model: null,
      outcome: 'no_reflections',
    };
  }

  if (prepared.conversation.id !== thread.performance_conversation_id) {
    const { error } = await caller.supabase
      .from('unified_ai_threads')
      .update({
        performance_conversation_id: prepared.conversation.id,
        period_key: prepared.conversation.periodKey,
        months_back: prepared.conversation.monthsBack,
      })
      .eq('id', thread.id)
      .eq('user_id', caller.user.id);
    if (error) logDbError('link_performance_conversation', error);
  }

  let settled: InsightAnswerSettled | null = null;
  const stream = createInsightAnswerStream({
    ...prepared.params,
    requestSignal: signal,
    onSettled: async (result) => {
      settled = result;
    },
  });
  let failed = false;
  let answer = '';
  yield { type: 'status', phase: 'writing', label: 'Writing…' };
  for await (const frame of readInsightFrames(stream)) {
    if (frame.type === 'content' && typeof frame.text === 'string' && frame.text) {
      answer += frame.text;
      // The library restores names before text leaves it; split to the frame cap.
      for (let index = 0; index < frame.text.length; index += 10_000) {
        yield { type: 'delta', text: frame.text.slice(index, index + 10_000) };
      }
    } else if (frame.type === 'error') {
      failed = true;
    }
  }
  const result = settled as InsightAnswerSettled | null;
  const status: PersistStatus = signal.aborted
    ? 'aborted'
    : failed || !result || result.outcome !== 'complete' || result.persistFailed
      ? 'error'
      : 'complete';
  if (status === 'error') yield streamErrorEvent('unavailable');
  else if (status === 'complete') yield { type: 'citations-final', valid: [], removed: [] };
  return {
    status,
    answer,
    messageId: result?.messageId ?? null,
    usage: result?.usage ?? none,
    model: INSIGHT_MODEL,
    outcome: status === 'complete' ? 'answered' : 'failed',
  };
}

/** Runs the gates, then streams one turn. */
export async function handleUnifiedChatV2(request: NextRequest): Promise<Response> {
  const requestStartedAt = startTiming();
  const parsed = v2InputSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return invalid();
  const input = parsed.data;
  // Legacy (pre-unified) conversations continue on v1 only.
  if (input.conversationId) return invalid();

  const auth = await getAuthedSupabase();
  if (auth.error || !auth.user)
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!isAiChatRoleAllowed(auth.role)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  const caller: Caller = { supabase: auth.supabase, user: auth.user, role: auth.role };

  let thread: Thread | null = null;
  if (input.threadId) {
    const { data, error } = await caller.supabase
      .from('unified_ai_threads')
      .select(THREAD_COLUMNS)
      .eq('id', input.threadId)
      .eq('user_id', caller.user.id)
      .is('deleted_at', null)
      .maybeSingle();
    if (error) logDbError('load_unified_thread', error);
    if (error || !data) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }
    thread = data as Thread;
  }

  if (!process.env.OPENAI_API_KEY) {
    return NextResponse.json({ error: 'AI is not configured' }, { status: 503 });
  }

  const limited =
    (await enforceRateLimit(RATE_LIMITS.unifiedChat, caller.user.id)) ??
    (await enforceRateLimit(RATE_LIMITS.unifiedChatDaily, caller.user.id));
  if (limited) return limited;

  if (!thread) {
    const { data, error } = await caller.supabase
      .from('unified_ai_threads')
      .insert({
        user_id: caller.user.id,
        title: input.message.slice(0, 120),
        period_key: input.periodKey ?? null,
        months_back: input.monthsBack ?? null,
      })
      .select(THREAD_COLUMNS)
      .single();
    if (error || !data) {
      if (error) logDbError('create_unified_thread', error);
      return NextResponse.json({ error: 'Unable to create conversation' }, { status: 500 });
    }
    thread = data as Thread;
  }

  // PR3 security review: authenticate, authorize and derive the scope on the server before the
  // service-role client exists.
  const scope = await resolveRetrievalScope(caller);
  const admin = getAdminClient();
  const gatesMs = recordTiming({
    scope: TIMING_SCOPE,
    layer: 'api',
    operation: 'gates',
    route: ROUTE,
    startedAt: requestStartedAt,
  });

  const headers = new Headers({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  appendServerTiming(headers, 'unified_gates', gatesMs, 'Gates');

  const body = streamTurn({ caller, admin, scope, thread, input, request, requestStartedAt });
  return new Response(body, { headers });
}

interface StreamTurnArgs {
  caller: Caller;
  admin: SupabaseClient;
  scope: RetrievalScope;
  thread: Thread;
  input: V2Input;
  request: NextRequest;
  requestStartedAt: number;
}

function streamTurn(args: StreamTurnArgs): ReadableStream<Uint8Array> {
  const { caller, admin, scope, thread, input, request, requestStartedAt } = args;
  const turnId = randomUUID();
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  if (request.signal.aborted) abort.abort();
  else request.signal.addEventListener('abort', onAbort, { once: true });
  const encoder = new TextEncoder();
  const captureContent = isTraceContentEnabled();

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const send = (event: StreamEvent) => {
        if (!open || abort.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(encodeStreamEvent(event)));
        } catch {
          // The client left; persistence below still runs.
        }
      };
      const span = tracer.startSpan('unified-rag-turn');
      span.setType('llm');
      span.setAttribute('langwatch.thread.id', thread.id);
      span.setAttribute('rag.turn_id', turnId);
      span.setAttribute('rag.include_bsb', scope.includeBsb);
      let ttftMs: number | null = null;
      let audit: Record<string, string | number | boolean | null> = {};
      let persisted = { ok: false, stored: false };

      try {
        send({ type: 'meta', threadId: thread.id, turnId });
        const scopeHint =
          input.scopeHint ?? (input.context === 'performance' ? 'performance' : null);
        const context = await loadThreadContext(caller, admin, scope, thread.id);

        const turn = runRagTurn(
          {
            supabase: caller.supabase,
            admin,
            scope,
            embed: openAiEmbed,
            search: rpcSearch(admin),
            intentCall: fastIntentCall,
            mapCall: fastMapCall,
            consumeBsbLimit: async () => {
              const { data, error } = await admin.rpc('consume_bsb_chat_limit', {
                p_user_id: caller.user.id,
              });
              if (error) {
                logDbError('consume_bsb_chat_limit', error);
                return false;
              }
              return data === true;
            },
          },
          {
            question: input.message,
            history: context.history,
            scopeHint,
            carrySourceIds: context.carrySourceIds,
            signal: abort.signal,
          }
        );

        const emit = (event: StreamEvent) => {
          if (event.type === 'delta' && ttftMs === null) {
            ttftMs = recordTiming({
              scope: TIMING_SCOPE,
              layer: 'llm',
              operation: 'ttft',
              route: ROUTE,
              startedAt: requestStartedAt,
            });
          }
          send(event);
        };

        let step = await turn.next();
        while (!step.done) {
          emit(step.value);
          step = await turn.next();
        }
        const outcome = step.value;
        for (const [key, value] of Object.entries(turnSpanAttributes(outcome))) {
          span.setAttribute(key, value);
        }

        let record: TurnRecord;
        if (outcome.status === 'delegated') {
          const performance = performanceTurn(
            caller,
            admin,
            thread,
            input,
            abort.signal,
            requestStartedAt
          );
          let perfStep = await performance.next();
          while (!perfStep.done) {
            emit(perfStep.value);
            perfStep = await performance.next();
          }
          const result = perfStep.value;
          span.setAttribute('rag.performance_outcome', result.outcome);
          record = {
            turnId,
            intent: 'performance',
            status: result.status,
            // D10: a reflection answer lives in the insight tables and the unified turn holds a
            // pointer; only the fixed server replies are stored here.
            answer:
              result.outcome === 'not_admin' || result.outcome === 'no_reflections'
                ? result.answer
                : '',
            citations: [],
            model: result.model,
            promptTokens: result.usage.inputTokens,
            completionTokens: result.usage.outputTokens,
            bsbRefs: [],
            contextUsed: 'performance',
            performanceMessageId: result.messageId,
          };
        } else {
          record = {
            turnId,
            intent: outcome.intent,
            status: outcome.status,
            answer: outcome.text,
            citations: outcome.citations,
            model: outcome.model,
            promptTokens: outcome.usage.inputTokens,
            completionTokens: outcome.usage.outputTokens,
            bsbRefs: outcome.bsbRefs,
            contextUsed: contextUsed(outcome),
            performanceMessageId: null,
          };
        }

        persisted = await persistTurn(caller, admin, thread.id, input.message, record);
        span.setAttribute('rag.persisted', persisted.ok);
        span.setAttribute('rag.stored', persisted.stored);
        audit = {
          intent: record.intent,
          status: record.status,
          context_used: record.contextUsed,
          question_length: input.message.length,
          answer_length: outcome.status === 'delegated' ? 0 : outcome.text.length,
          sources: outcome.sources.length,
          bsb_notes: record.bsbRefs.length,
          citations_valid: outcome.valid.length,
          markers_removed: outcome.removedCount,
          input_tokens: record.promptTokens,
          output_tokens: record.completionTokens,
          model: record.model,
          persisted: persisted.ok,
          stored: persisted.stored,
          ttft_ms: ttftMs === null ? null : Math.round(ttftMs),
        };

        if (!persisted.ok) {
          if (record.status === 'complete') send(streamErrorEvent('internal'));
        } else if (record.status === 'complete') {
          send({ type: 'done', threadId: thread.id, turnId });
        }
      } catch (error) {
        // Never the upstream message: a fixed frame, a sanitized span exception, and a log line
        // with no error text.
        recordTraceException(span, error, captureContent);
        console.error('[unified-rag] turn failed', {
          name: error instanceof Error ? error.name : 'unknown',
        });
        send(streamErrorEvent(abort.signal.aborted ? 'aborted' : 'internal'));
        audit = {
          ...audit,
          status: abort.signal.aborted ? 'aborted' : 'error',
          persisted: persisted.ok,
        };
      } finally {
        const totalMs = recordTiming({
          scope: TIMING_SCOPE,
          layer: 'api',
          operation: 'total',
          route: ROUTE,
          startedAt: requestStartedAt,
        });
        span.setAttribute('rag.total_ms', Math.round(totalMs));
        span.end();
        logActivity(admin, {
          userId: caller.user.id,
          action: 'unified_ai_query',
          tableName: 'unified_ai_turns',
          recordId: turnId,
          metadata: { ...audit, total_ms: Math.round(totalMs) },
        });
        request.signal.removeEventListener('abort', onAbort);
        open = false;
        try {
          controller.close();
        } catch {
          // Already closed by a client disconnect.
        }
      }
    },
    cancel() {
      abort.abort();
    },
  });
}
