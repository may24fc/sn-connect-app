import { getAuthedSupabase, isAiAdmin } from '@/app/api/ai/_lib';
import { POST as answerKnowledge } from '@/app/api/ai/chat/route';
import { POST as answerBsb } from '@/app/api/bsb/chat/route';
import { POST as answerPerformance } from '@/app/api/performance/insights/chat/route';
import { isAiChatRoleAllowed } from '@/lib/ai/chat-access';
import { isBsbGenerationDisabled, unifiedRagPipeline } from '@/lib/ai/rag/flags';
import { KNOWLEDGE_ABSTAIN, composeUnifiedAnswer, withCitation } from '@/lib/ai/unified-answer';
import { resolveUnifiedContext } from '@/lib/ai/unified-routing';
import { softDeleteConversation } from '@/lib/performance/insights/conversations';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { handleUnifiedChatV2 } from './_v2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const inputSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  context: z.enum(['auto', 'knowledge', 'bsb', 'performance']).default('auto'),
  threadId: z.string().uuid().optional(),
  conversationId: z.string().uuid().optional(),
  periodKey: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional(),
  monthsBack: z.number().int().min(0).max(6).optional(),
});

type StreamEvent = Record<string, unknown> & { type: string };
type Thread = {
  id: string;
  user_id: string;
  title: string;
  knowledge_conversation_id: string | null;
  performance_conversation_id: string | null;
  period_key: string | null;
  months_back: number | null;
};
type Source = Record<string, unknown> & { sourceId?: string; factId?: string };

function internalRequest(request: NextRequest, body: unknown): NextRequest {
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  headers.set('content-type', 'application/json');
  return new Request(request.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  }) as NextRequest;
}

async function readEvents(response: Response): Promise<StreamEvent[]> {
  const body = await response.text();
  return body
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data: '))
    .flatMap((line) => {
      try {
        const value: unknown = JSON.parse(line.slice(6));
        return value && typeof value === 'object' && typeof (value as StreamEvent).type === 'string'
          ? [value as StreamEvent]
          : [];
      } catch {
        return [];
      }
    });
}

function eventText(events: StreamEvent[]): string {
  return events
    .filter((event) => event.type === 'content')
    .map((event) => (typeof event.text === 'string' ? event.text : ''))
    .join('');
}

function eventSources(events: StreamEvent[]): Source[] {
  return events
    .filter((event) => event.type === 'sources')
    .flatMap((event) => (Array.isArray(event.sources) ? (event.sources as Source[]) : []));
}

function stream(events: StreamEvent[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function currentMonth(): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date());
  return `${parts.find((part) => part.type === 'year')?.value}-${parts.find((part) => part.type === 'month')?.value}`;
}

export async function POST(request: NextRequest) {
  // D19: v2 ships dark behind UNIFIED_RAG_PIPELINE (default v1) until PR5 flips it.
  if (unifiedRagPipeline() === 'v2') return handleUnifiedChatV2(request);
  const parsed = inputSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid chat request' }, { status: 400 });
  const input = parsed.data;
  if (input.threadId && input.conversationId)
    return NextResponse.json({ error: 'Invalid chat request' }, { status: 400 });
  const selected = resolveUnifiedContext(input.message, input.context);
  const auth = await getAuthedSupabase();
  if (auth.error || !auth.user)
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!isAiChatRoleAllowed(auth.role))
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const { supabase, user } = auth;

  let thread: Thread;
  if (input.threadId) {
    const { data, error } = await supabase
      .from('unified_ai_threads')
      .select('*')
      .eq('id', input.threadId)
      .eq('user_id', user.id)
      .is('deleted_at', null)
      .maybeSingle();
    if (error || !data)
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    thread = data as Thread;
  } else {
    const legacyContext = input.context === 'performance' ? 'performance' : 'knowledge';
    if (input.conversationId && input.context === 'bsb') {
      return NextResponse.json({ error: 'Invalid chat request' }, { status: 400 });
    }
    if (input.conversationId) {
      const table =
        legacyContext === 'performance' ? 'performance_insight_conversations' : 'ai_conversations';
      const { data, error } = await supabase
        .from(table)
        .select('id')
        .eq('id', input.conversationId)
        .eq('user_id', user.id)
        .is('deleted_at', null)
        .maybeSingle();
      if (error || !data)
        return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('unified_ai_threads')
      .insert({
        user_id: user.id,
        title: input.message.slice(0, 120),
        knowledge_conversation_id:
          input.conversationId && legacyContext === 'knowledge' ? input.conversationId : null,
        performance_conversation_id:
          input.conversationId && legacyContext === 'performance' ? input.conversationId : null,
        legacy_knowledge_cutoff_at:
          input.conversationId && legacyContext === 'knowledge' ? now : null,
        legacy_performance_cutoff_at:
          input.conversationId && legacyContext === 'performance' ? now : null,
        period_key: input.periodKey ?? null,
        months_back: input.monthsBack ?? null,
      })
      .select('*')
      .single();
    if (error || !data)
      return NextResponse.json({ error: 'Unable to create conversation' }, { status: 500 });
    thread = data as Thread;
  }

  const asksKnowledge = input.context === 'auto' || selected === 'knowledge';
  const asksPerformance = selected === 'performance';
  // The BSB kill switch keeps meeting notes out of v1 answers too, until PR6 removes v1.
  const asksBsb =
    !isBsbGenerationDisabled() &&
    (selected === 'bsb' || (input.context === 'auto' && isAiAdmin(auth.role)));
  let knowledgeEvents: StreamEvent[] = [];
  let performanceEvents: StreamEvent[] = [];
  let bsbEvents: StreamEvent[] = [];
  let knowledgeFailure: Response | null = null;
  let performanceFailure: Response | null = null;
  let bsbFailure: Response | null = null;

  if (asksKnowledge) {
    let id = thread.knowledge_conversation_id;
    if (id) {
      const { data } = await supabase
        .from('ai_conversations')
        .select('id')
        .eq('id', id)
        .eq('user_id', user.id)
        .is('deleted_at', null)
        .maybeSingle();
      if (!data) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    } else {
      const { data, error } = await supabase
        .from('ai_conversations')
        .insert({
          user_id: user.id,
          title: input.message.slice(0, 60),
          created_by: user.id,
        })
        .select('id')
        .single();
      if (error || !data?.id)
        return NextResponse.json({ error: 'Unable to create conversation' }, { status: 500 });
      id = data.id;
      const { error: linkError } = await supabase
        .from('unified_ai_threads')
        .update({ knowledge_conversation_id: id })
        .eq('id', thread.id)
        .eq('user_id', user.id);
      if (linkError)
        return NextResponse.json({ error: 'Unable to link conversation' }, { status: 500 });
      thread.knowledge_conversation_id = id;
    }
    const { data: history, error: historyError } = await supabase
      .from('ai_messages')
      .select('role, content')
      .eq('conversation_id', id)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(10);
    if (historyError)
      return NextResponse.json({ error: 'Unable to load conversation' }, { status: 500 });
    const messages = [...(history ?? [])]
      .reverse()
      .filter(
        (item): item is { role: 'user' | 'assistant'; content: string } =>
          (item.role === 'user' || item.role === 'assistant') && typeof item.content === 'string'
      )
      .map(({ role, content }) => ({ role, content: content.slice(0, 8000) }));
    messages.push({ role: 'user', content: input.message });
    const response = await answerKnowledge(
      internalRequest(request, { messages, conversationId: id })
    );
    if (response.ok) knowledgeEvents = await readEvents(response);
    else knowledgeFailure = response;
  }

  if (asksPerformance) {
    const response = await answerPerformance(
      internalRequest(request, {
        message: input.message,
        conversationId: thread.performance_conversation_id ?? undefined,
        evaluationKind: 'five_percent',
        periodKey: thread.period_key ?? input.periodKey ?? currentMonth(),
        monthsBack: thread.months_back ?? input.monthsBack ?? 3,
      })
    );
    if (response.ok) {
      performanceEvents = await readEvents(response);
      const conversationEvent = performanceEvents.find((event) => event.type === 'conversation');
      const id = conversationEvent?.conversationId;
      if (typeof id === 'string' && !thread.performance_conversation_id) {
        const { data: owned } = await supabase
          .from('performance_insight_conversations')
          .select('id, period_key, months_back')
          .eq('id', id)
          .eq('user_id', user.id)
          .is('deleted_at', null)
          .maybeSingle();
        if (!owned) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
        // R2-4 (v1 until PR6): the same compare-and-set as v2. A thread being deleted, or one a
        // concurrent request already linked, takes no link; the conversation this request
        // created is then soft-deleted so it isn't left outside the thread's erase.
        const { data: linked, error: linkError } = await supabase
          .from('unified_ai_threads')
          .update({
            performance_conversation_id: id,
            period_key: owned.period_key,
            months_back: owned.months_back,
          })
          .eq('id', thread.id)
          .eq('user_id', user.id)
          .is('performance_conversation_id', null)
          .is('closing_at', null)
          .is('deleted_at', null)
          .select('id');
        if (linkError || !Array.isArray(linked) || linked.length === 0) {
          await softDeleteConversation(supabase, id).catch(() => undefined);
          return NextResponse.json({ error: 'Unable to link conversation' }, { status: 500 });
        }
        thread.performance_conversation_id = id;
      }
    } else performanceFailure = response;
  }

  if (asksBsb) {
    const response = await answerBsb(
      internalRequest(request, {
        messages: [{ role: 'user', content: input.message }],
      })
    );
    if (response.ok) bsbEvents = await readEvents(response);
    else bsbFailure = response;
  }

  if (input.context === 'knowledge' && knowledgeFailure) return knowledgeFailure;
  if (input.context === 'performance' && performanceFailure) return performanceFailure;
  if (input.context === 'bsb' && bsbFailure) return bsbFailure;

  const knowledgeAnswer = eventText(knowledgeEvents).trim();
  const performanceAnswer = eventText(performanceEvents).trim();
  const bsbAnswer = eventText(bsbEvents).trim();
  const knowledgeSources = eventSources(knowledgeEvents).map((source) => ({
    ...source,
    context: 'knowledge',
  }));
  const bsbSource = eventSources(bsbEvents).find(
    (source) => typeof source.sourceId === 'string' && typeof source.factId === 'string'
  );
  const bsbCitation = knowledgeSources.length + 1;
  const hasBsb = Boolean(bsbSource && bsbAnswer.includes('The approved note states:'));
  const knowledgeAbstained = knowledgeAnswer.includes(KNOWLEDGE_ABSTAIN);
  const content = composeUnifiedAnswer({
    knowledgeAnswer: knowledgeAnswer || null,
    performanceAnswer: performanceAnswer || null,
    bsbText: hasBsb ? withCitation(bsbAnswer, bsbCitation) : null,
  });
  if (!content) {
    if (knowledgeFailure) return knowledgeFailure;
    if (performanceFailure) return performanceFailure;
    if (bsbFailure) return bsbFailure;
    return NextResponse.json({ error: 'Unable to answer' }, { status: 503 });
  }

  const contextUsed =
    performanceAnswer && (knowledgeAnswer || hasBsb)
      ? 'combined'
      : performanceAnswer
        ? 'performance'
        : hasBsb && knowledgeAnswer && !knowledgeAbstained
          ? 'combined'
          : hasBsb
            ? 'bsb'
            : 'knowledge';
  const { error: turnError } = await supabase.from('unified_ai_turns').insert({
    thread_id: thread.id,
    user_id: user.id,
    question: input.message,
    context_used: contextUsed,
    knowledge_answer: knowledgeAnswer || null,
    knowledge_sources: knowledgeSources.length ? knowledgeSources : null,
    performance_answer: performanceAnswer || null,
    bsb_source_id: hasBsb ? bsbSource!.sourceId : null,
    bsb_fact_id: hasBsb ? bsbSource!.factId : null,
    bsb_citation_number: hasBsb ? bsbCitation : null,
  });
  if (turnError)
    return NextResponse.json({ error: 'Unable to save conversation' }, { status: 500 });
  await supabase
    .from('unified_ai_threads')
    .update({ updated_at: new Date().toISOString() })
    .eq('id', thread.id)
    .eq('user_id', user.id);
  const sources = [
    ...knowledgeSources,
    ...(hasBsb ? [{ ...bsbSource!, id: bsbCitation, context: 'bsb' }] : []),
  ];
  return stream([
    { type: 'unified_context', context: contextUsed },
    { type: 'unified_conversation', id: thread.id, context: 'unified' },
    ...(sources.length ? [{ type: 'sources', sources }] : []),
    { type: 'content', text: content },
    { type: 'done', threadId: thread.id, conversationId: thread.id, context: 'unified' },
  ]);
}
