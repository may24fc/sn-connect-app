import 'server-only';
import { randomUUID } from 'node:crypto';
import { getAdminClient, getAuthedSupabase } from '@/app/api/ai/_lib';
import { isPerformanceAdmin } from '@/app/api/performance/_lib';
import { isAiChatRoleAllowed } from '@/lib/ai/chat-access';
import { FIXED_TURN_STATE, type TurnState, loadConversationState } from '@/lib/ai/rag/conversation';
import { TURN_DEADLINE_MS } from '@/lib/ai/rag/deadline';
import {
  OUT_OF_SCOPE_REPLY,
  fastIntentCall,
  fastMapCall,
  fastPlannerCall,
  fixedAnswer,
} from '@/lib/ai/rag/generate';
import {
  type KnowledgeAccess,
  type PersistStatus,
  logDbError,
  persistTurn,
} from '@/lib/ai/rag/persist';
import { DEFAULT_REFLECTION_MONTHS_BACK } from '@/lib/ai/rag/reflection-period';
import { rpcSearch } from '@/lib/ai/rag/retrieve';
import { type RetrievalScope, resolveRetrievalScope } from '@/lib/ai/rag/scope';
import {
  type RagIntent,
  type StreamEvent,
  encodeStreamEvent,
  streamErrorEvent,
} from '@/lib/ai/rag/stream-events';
import {
  type TurnOutcome,
  contextUsed,
  openAiEmbed,
  runRagTurn,
  turnSpanAttributes,
} from '@/lib/ai/rag/turn';
import type { CitationRecord } from '@/lib/ai/rag/types';
import { RATE_LIMITS, consumeRateLimit, tooManyRequestsResponse } from '@/lib/api/rate-limit';
import { logActivity } from '@/lib/audit';
import { logSafeError, safeErrorForSpan } from '@/lib/observability/safe-error';
import { appendServerTiming, recordTiming, startTiming } from '@/lib/observability/timing';
import {
  type InsightAnswerSettled,
  createInsightAnswerStream,
} from '@/lib/performance/insights/answer-stream';
import { INSIGHT_MODEL } from '@/lib/performance/insights/config';
import {
  type InsightConversation,
  getConversation,
  softDeleteConversation,
} from '@/lib/performance/insights/conversations';
import { checkInsightRateLimit, prepareInsightTurn } from '@/lib/performance/insights/turn';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { getLangWatchTracer } from 'langwatch/observability';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * The unified assistant: one streamed turn per request. PR6 retired the v1 engines and the
 * `UNIFIED_RAG_PIPELINE` flag, so this is the only handler; rollback is a revert or a Vercel
 * rollback (D19).
 *
 * Gate order (criterion 9): parse 400 → auth 401 → role 403 → thread ownership through RLS 404 →
 * API key 503 → rate limits 429. A foreign thread gets 404 before any key or limit check.
 *
 * After the gates the response is an SSE stream of events (`lib/ai/rag/stream-events.ts`): `meta`
 * first, then what `runRagTurn` yields, then `done`. The turn and its answer are stored in
 * one transaction through `persist_unified_turn` (service role only; the admin client calls it
 * after the gates and the function re-checks thread ownership; since multi-turn PR2 the call is
 * `persist_unified_turn_v2` with the turn's text-free state). Earlier turns come in through
 * `loadConversationState` (questions, the previous turn's sources, a live option list). Spans,
 * audit rows and logs carry metadata only. The BSB kill switch (`AI_BSB_GENERATION_DISABLED`) lives in `resolveRetrievalScope`.
 */

const ROUTE = '/api/ai/unified-chat';
const TIMING_SCOPE = 'unified_rag';
const NO_REFLECTIONS_REPLY = 'No reflections are available for this month or the months before it.';

const tracer = getLangWatchTracer('sn-connect-unified-rag');

const inputSchema = z
  .object({
    message: z.string().trim().min(1).max(2000),
    threadId: z.string().uuid().nullish(),
    scopeHint: z.enum(['performance']).nullish(),
    /** Retired selector, still sent by clients that predate D20; only `performance` has an effect. */
    context: z.enum(['auto', 'knowledge', 'bsb', 'performance']).nullish(),
    /**
     * Legacy (pre-unified) conversation id. The client sends it alongside `threadId`, where it is
     * ignored; on its own (continuing a pre-unified conversation) it is refused below.
     */
    conversationId: z.string().uuid().nullish(),
    periodKey: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .nullish(),
    monthsBack: z.number().int().min(0).max(6).nullish(),
  })
  .strict();

type ChatInput = z.infer<typeof inputSchema>;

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

/**
 * A pre-unified Knowledge or Reflections conversation (`conversationId` without `threadId`) is
 * read-only. The fixed `code` lets the client offer "Continue in a new chat".
 */
const LEGACY_CONVERSATION_READ_ONLY = 'legacy_conversation_read_only';

function legacyConversationReadOnly(): NextResponse {
  return NextResponse.json(
    {
      error: 'This conversation is read-only. Continue in a new chat.',
      code: LEGACY_CONVERSATION_READ_ONLY,
    },
    { status: 400 }
  );
}

function currentMonth(): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date());
  return `${parts.find((part) => part.type === 'year')?.value}-${parts.find((part) => part.type === 'month')?.value}`;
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
  knowledgeAccess: KnowledgeAccess;
  /** Stored only with a completed answer (plan §4.1). */
  turnState: TurnState | null;
}

/**
 * B1/R2-1: one service-role call stores the turn and its answer together, for the user the gates
 * verified; the database re-checks the thread is theirs. Either both rows exist or neither does,
 * and a retry after a lost response returns the first write's result (same payload only).
 * Meeting-note refs are written only for a caller who passes the full BSB caller gate now (the
 * scope encodes role, confirmed email, active account and the kill switch); the database checks
 * the same gate again.
 */
async function storeTurn(
  caller: Caller,
  admin: SupabaseClient,
  scope: RetrievalScope,
  threadId: string,
  question: string,
  record: TurnRecord
): Promise<{ ok: boolean; stored: boolean; replayed: boolean; withState: boolean }> {
  if (record.bsbRefs.length > 0 && !scope.includeBsb) {
    return { ok: false, stored: false, replayed: false, withState: false };
  }
  const result = await persistTurn(admin, caller.user.id, {
    ...record,
    threadId,
    question,
    turnState: record.status === 'complete' ? record.turnState : null,
  });
  return result.ok
    ? { ok: true, stored: result.stored, replayed: result.replayed, withState: result.withState }
    : { ok: false, stored: false, replayed: false, withState: false };
}

/** Parses the Insights library's SSE frames from a byte stream. */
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
 * B3: links a new Insights conversation to the thread with a compare-and-set on the pointer the
 * request loaded. Two first reflection questions in one thread can race; the loser soft-deletes
 * its own (still empty) conversation and continues in the winner's.
 */
async function linkConversation(
  caller: Caller,
  thread: Thread,
  create: () => Promise<InsightConversation>
): Promise<{ conversation: InsightConversation; created: boolean }> {
  const mine = await create();
  let update = caller.supabase
    .from('unified_ai_threads')
    .update({
      performance_conversation_id: mine.id,
      period_key: mine.periodKey,
      months_back: mine.monthsBack,
    })
    .eq('id', thread.id)
    .eq('user_id', caller.user.id);
  update = thread.performance_conversation_id
    ? update.eq('performance_conversation_id', thread.performance_conversation_id)
    : update.is('performance_conversation_id', null);
  // R2-4: a thread being deleted takes no new links.
  const { data, error } = await update.is('closing_at', null).is('deleted_at', null).select('id');
  if (Array.isArray(data) && data.length > 0 && !error)
    return { conversation: mine, created: true };
  if (error) logDbError('link_performance_conversation', error);

  const { data: current, error: readError } = error
    ? { data: null, error: null }
    : await caller.supabase
        .from('unified_ai_threads')
        .select('performance_conversation_id, closing_at, deleted_at')
        .eq('id', thread.id)
        .eq('user_id', caller.user.id)
        .maybeSingle();
  if (readError) logDbError('read_performance_link', readError);
  const row = current as {
    performance_conversation_id: string | null;
    closing_at: string | null;
    deleted_at: string | null;
  } | null;
  const winner =
    row && !row.closing_at && !row.deleted_at && row.performance_conversation_id
      ? await getConversation(caller.supabase, row.performance_conversation_id)
      : null;
  // Ours is never linked from here on, so it is removed before anything is written to it.
  await softDeleteConversation(caller.supabase, mine.id);
  if (!winner) throw new ThreadClosedError();
  return { conversation: winner, created: false };
}

/** The thread is being deleted (or the link failed): the reflection turn stops. */
class ThreadClosedError extends Error {
  constructor() {
    super('Thread closed');
    this.name = 'ThreadClosedError';
  }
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
  input: ChatInput,
  signal: AbortSignal,
  requestStartedAt: number
): AsyncGenerator<StreamEvent, PerformanceResult> {
  const none = { inputTokens: 0, outputTokens: 0 };
  const abortedResult: PerformanceResult = {
    status: 'aborted',
    answer: '',
    messageId: null,
    usage: none,
    model: null,
    outcome: 'failed',
  };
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

  // S3: a client that already left costs nothing more (no limit read, no question row).
  if (signal.aborted) return abortedResult;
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
  if (signal.aborted) return abortedResult;
  const prepared = await prepareInsightTurn({
    supabase: caller.supabase,
    supabaseAdmin: admin,
    userId: caller.user.id,
    existing,
    evaluationKind: 'five_percent',
    periodKey: thread.period_key ?? input.periodKey ?? currentMonth(),
    monthsBack: thread.months_back ?? input.monthsBack ?? DEFAULT_REFLECTION_MONTHS_BACK,
    question: input.message,
    requestSignal: signal,
    requestStartedAt,
    route: ROUTE,
    timingScope: TIMING_SCOPE,
    acquireConversation: (create) => linkConversation(caller, thread, create),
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
export async function POST(request: NextRequest): Promise<Response> {
  const requestStartedAt = startTiming();
  const parsed = inputSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return invalid();
  const input = parsed.data;
  // Legacy (pre-unified) conversations are read-only (they stay readable); with a thread id the
  // field is ignored.
  if (input.conversationId && !input.threadId) return legacyConversationReadOnly();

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

  // S5: the limiter fails open (an outage must not take the assistant down); each failure is
  // logged by code and counted on the turn span.
  let limiterFailedOpen = 0;
  for (const policy of [RATE_LIMITS.unifiedChat, RATE_LIMITS.unifiedChatDaily]) {
    const result = await consumeRateLimit(policy, caller.user.id);
    if (result.failedOpen) limiterFailedOpen += 1;
    if (!result.allowed) return tooManyRequestsResponse(result.retryAfterSeconds);
  }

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

  const body = streamTurn({
    caller,
    admin,
    scope,
    thread,
    input,
    request,
    requestStartedAt,
    limiterFailedOpen,
  });
  return new Response(body, { headers });
}

interface StreamTurnArgs {
  caller: Caller;
  admin: SupabaseClient;
  scope: RetrievalScope;
  thread: Thread;
  input: ChatInput;
  request: NextRequest;
  requestStartedAt: number;
  limiterFailedOpen: number;
}

function streamTurn(args: StreamTurnArgs): ReadableStream<Uint8Array> {
  const { caller, admin, scope, thread, input, request, requestStartedAt } = args;
  const turnId = randomUUID();
  // Aborted by a client disconnect or by the request deadline (S2); `clientGone` tells them apart.
  const abort = new AbortController();
  let clientGone = false;
  let timedOut = false;
  const onAbort = () => {
    clientGone = true;
    abort.abort();
  };
  if (request.signal.aborted) onAbort();
  else request.signal.addEventListener('abort', onAbort, { once: true });
  const encoder = new TextEncoder();

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      let terminalSent = false;
      const deadline = setTimeout(
        () => {
          timedOut = true;
          abort.abort();
        },
        Math.max(0, TURN_DEADLINE_MS - (performance.now() - requestStartedAt))
      );
      const send = (rawEvent: StreamEvent) => {
        if (!open || clientGone || terminalSent) return;
        // The turn reports a stop as `aborted`; past the deadline the client is told why.
        const event: StreamEvent =
          timedOut && rawEvent.type === 'error' && rawEvent.code === 'aborted'
            ? streamErrorEvent('timeout')
            : rawEvent;
        if (event.type === 'error' || event.type === 'done') terminalSent = true;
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
      span.setAttribute('rag.rate_limit_failed_open', args.limiterFailedOpen);
      let ttftMs: number | null = null;
      let audit: Record<string, string | number | boolean | null> = {};
      let persisted = { ok: false, stored: false, replayed: false, withState: false };

      try {
        send({ type: 'meta', threadId: thread.id, turnId });
        const scopeHint =
          input.scopeHint ?? (input.context === 'performance' ? 'performance' : null);
        // Plan §4.1: earlier questions plus the stored state; a failed state read degrades to
        // questions only, a failed turn read to a first turn.
        const contextStartedAt = startTiming();
        const conversation = await loadConversationState({
          supabase: caller.supabase,
          admin,
          userId: caller.user.id,
          scope,
          threadId: thread.id,
          signal: abort.signal,
        });
        recordTiming({
          scope: TIMING_SCOPE,
          layer: 'db',
          operation: 'context',
          route: ROUTE,
          startedAt: contextStartedAt,
        });

        const turn = runRagTurn(
          {
            // PR4 r1 B1: the final pre-planner check judges this caller's note eligibility.
            callerId: caller.user.id,
            supabase: caller.supabase,
            admin,
            scope,
            embed: openAiEmbed,
            search: rpcSearch(admin),
            intentCall: fastIntentCall,
            // Plan §4.4: follow-ups (a thread with history, not a bare pick) are planned.
            plannerCall: fastPlannerCall,
            timing: (operation, startedAt) =>
              recordTiming({
                scope: TIMING_SCOPE,
                layer: operation === 'plan' ? 'llm' : 'db',
                operation,
                route: ROUTE,
                startedAt,
              }),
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
            history: conversation.history,
            scopeHint,
            conversation,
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
            // B1 (review r1): a planner that chose this delegation read earlier titles and
            // answers; the turn keeps the level the turn library stamped for them ('all' when
            // no plan ran).
            knowledgeAccess: outcome.knowledgeAccess,
            // A reflection answer leaves nothing a later turn can pick or refer to.
            turnState: FIXED_TURN_STATE,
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
            // R2-5: stamped from what was retrieved, inside the turn; no lookup after generation.
            knowledgeAccess: outcome.knowledgeAccess,
            turnState: outcome.turnState,
          };
        }
        clearTimeout(deadline);
        // A finished answer the client never received in full (it left, or the deadline hit) is
        // stored as aborted, like the stream it saw.
        if ((timedOut || clientGone) && record.status === 'complete') {
          record = { ...record, status: 'aborted' };
        }

        persisted = await storeTurn(caller, admin, scope, thread.id, input.message, record);
        span.setAttribute('rag.persisted', persisted.ok);
        span.setAttribute('rag.stored', persisted.stored);
        span.setAttribute('rag.persist_replayed', persisted.replayed);
        span.setAttribute('rag.state_stored', persisted.withState);
        span.setAttribute('rag.timed_out', timedOut);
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
          // Multi-turn (plan §7): enums and counts only.
          plan_source: outcome.metrics.planSource,
          plan_action: outcome.metrics.planAction,
          replayed_answers: outcome.metrics.replayedAnswers,
          // Plan §13: counts only (never note text, titles or names).
          replayed_note_answers: outcome.metrics.replayedNoteAnswers,
          replay_gate_failures:
            (outcome.metrics.referentsDropped.replay_note_gate ?? 0) +
            (outcome.metrics.referentsDropped.replay_unreadable ?? 0),
          // PR4 r1 B1/B3: titles and replays dropped by the final pre-planner check.
          planner_gate_drops: outcome.metrics.referentsDropped.planner_gate ?? 0,
          provenance_notes: outcome.metrics.provenanceNotes,
          provenance_conflict: outcome.metrics.provenanceConflict ?? false,
          referents_dropped: Object.values(outcome.metrics.referentsDropped).reduce<number>(
            (sum, value) => sum + (value ?? 0),
            0
          ),
          state_missing: outcome.metrics.stateMissing,
          state_stored: persisted.withState,
          timed_out: timedOut,
          limiter_failed_open: args.limiterFailedOpen,
        };

        if (timedOut) {
          send(streamErrorEvent('timeout'));
        } else if (!persisted.ok) {
          if (record.status === 'complete') send(streamErrorEvent('internal'));
        } else if (record.status === 'complete') {
          // Only after the transactional write committed (B1); PR5 matches the `meta` turn id.
          send({ type: 'done', threadId: thread.id, turnId, usesBsb: record.bsbRefs.length > 0 });
        }
      } catch (error) {
        // B6: never the error text, even with trace content capture on: the span gets the error
        // class only and the log line the class plus a database code or HTTP status.
        span.recordException(safeErrorForSpan(error));
        logSafeError('unified-rag', 'turn', error);
        send(
          streamErrorEvent(timedOut ? 'timeout' : abort.signal.aborted ? 'aborted' : 'internal')
        );
        audit = {
          ...audit,
          status: abort.signal.aborted ? 'aborted' : 'error',
          persisted: persisted.ok,
          timed_out: timedOut,
        };
      } finally {
        clearTimeout(deadline);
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
