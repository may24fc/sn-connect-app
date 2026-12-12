import { getAdminClient, getAuthedSupabase, isAiAdmin } from '@/app/api/ai/_lib';
import { isPerformanceAdmin } from '@/app/api/performance/_lib';
import { isAiChatRoleAllowed } from '@/lib/ai/chat-access';
import { type V2TurnRow, loadV2Answers } from '@/lib/ai/rag/reload';
import { resolveRetrievalScope } from '@/lib/ai/rag/scope';
import { composeUnifiedAnswer, withCitation } from '@/lib/ai/unified-answer';
import { rehydrateBsbReference } from '@/lib/ai/unified-bsb';
import { logActivity } from '@/lib/audit';
import {
  getConversation,
  listMessages,
  softDeleteConversation,
} from '@/lib/performance/insights/conversations';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { z } from 'zod';

type RouteContext = { params: Promise<{ context: string; id: string }> };
type Authed = { supabase: SupabaseClient; user: User; role: string | null };
type ThreadRow = {
  id: string;
  title: string;
  created_at: string;
  updated_at: string | null;
  knowledge_conversation_id: string | null;
  performance_conversation_id: string | null;
  legacy_knowledge_cutoff_at: string | null;
  legacy_performance_cutoff_at: string | null;
  period_key: string | null;
  months_back: number | null;
};
type TurnRow = {
  id: string;
  question: string;
  context_used: string;
  created_at: string;
  knowledge_answer: string | null;
  knowledge_sources: unknown;
  performance_answer: string | null;
  bsb_source_id: string | null;
  bsb_fact_id: string | null;
  bsb_citation_number: number | null;
  answer_version: number;
  intent: string | null;
  status: string;
  uses_bsb: boolean;
  performance_message_id: string | null;
};
type HistoryMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  context?: string;
  citations?: unknown[];
  status?: string;
  redacted?: boolean;
  /** 2 for answers from the v2 pipeline (citations are `{n, kind, sourceId, title, locator}`). */
  version?: 2;
};

const notFound = () => NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
const renameSchema = z.object({ title: z.string().trim().min(1).max(255) });
const THREAD_COLUMNS =
  'id, title, created_at, updated_at, knowledge_conversation_id, performance_conversation_id, ' +
  'legacy_knowledge_cutoff_at, legacy_performance_cutoff_at, period_key, months_back';
const REDACTED_NOTE = 'This approved meeting note excerpt is no longer available to you.';

async function authorize(): Promise<Authed | NextResponse> {
  const auth = await getAuthedSupabase();
  if (auth.error || !auth.user)
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!isAiChatRoleAllowed(auth.role))
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  return { supabase: auth.supabase, user: auth.user, role: auth.role };
}

async function resolveParams(route: RouteContext): Promise<{ context: string; id: string } | null> {
  const { context, id } = await route.params;
  if (!z.string().uuid().safeParse(id).success) return null;
  if (!['unified', 'knowledge', 'performance'].includes(context)) return null;
  return { context, id };
}

async function loadThread(auth: Authed, id: string): Promise<ThreadRow | null> {
  const { data, error } = await auth.supabase
    .from('unified_ai_threads')
    .select(THREAD_COLUMNS)
    .eq('id', id)
    .eq('user_id', auth.user.id)
    .is('deleted_at', null)
    .maybeSingle();
  if (error) throw new Error('Unable to load conversation');
  return (data as ThreadRow | null) ?? null;
}

/** Mirrors the BSB chat gate: an approved note is only re-shown to an active, verified admin. */
async function canSeeApprovedNotes(auth: Authed): Promise<boolean> {
  if (!isAiAdmin(auth.role) || !auth.user.email || !auth.user.email_confirmed_at) return false;
  const { data } = await auth.supabase
    .from('users')
    .select('status')
    .eq('id', auth.user.id)
    .maybeSingle();
  return data?.status === 'active';
}

async function loadUnifiedHistory(auth: Authed, thread: ThreadRow): Promise<HistoryMessage[]> {
  const messages: HistoryMessage[] = [];

  if (thread.knowledge_conversation_id && thread.legacy_knowledge_cutoff_at) {
    const { data, error } = await auth.supabase
      .from('ai_messages')
      .select('id, role, content, citations, created_at')
      .eq('conversation_id', thread.knowledge_conversation_id)
      .is('deleted_at', null)
      .lt('created_at', thread.legacy_knowledge_cutoff_at)
      .order('created_at', { ascending: true });
    if (error) throw new Error('Unable to load conversation');
    for (const row of (data ?? []) as Array<{
      id: string;
      role: string;
      content: string;
      citations: unknown;
      created_at: string;
    }>) {
      if (row.role !== 'user' && row.role !== 'assistant') continue;
      messages.push({
        id: row.id,
        role: row.role,
        content: row.content,
        createdAt: row.created_at,
        context: 'knowledge',
        ...(Array.isArray(row.citations) ? { citations: row.citations } : {}),
      });
    }
  }

  if (
    thread.performance_conversation_id &&
    thread.legacy_performance_cutoff_at &&
    isPerformanceAdmin(auth.role)
  ) {
    const cutoff = Date.parse(thread.legacy_performance_cutoff_at);
    for (const row of await listMessages(auth.supabase, thread.performance_conversation_id)) {
      if (Date.parse(row.createdAt) >= cutoff) continue;
      messages.push({
        id: row.id,
        role: row.role,
        content: row.content,
        createdAt: row.createdAt,
        context: 'performance',
        status: row.status,
      });
    }
  }
  messages.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

  const { data: turns, error } = await auth.supabase
    .from('unified_ai_turns')
    .select(
      'id, question, context_used, created_at, knowledge_answer, knowledge_sources, performance_answer, bsb_source_id, bsb_fact_id, bsb_citation_number, answer_version, intent, status, uses_bsb, performance_message_id'
    )
    .eq('thread_id', thread.id)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true });
  if (error) throw new Error('Unable to load conversation');

  const turnRows = (turns ?? []) as unknown as TurnRow[];
  const v2Turns: V2TurnRow[] = turnRows.filter((turn) => turn.answer_version === 2);
  // D16: v2 answers come only through read_unified_turn_answers, behind the full caller gate.
  let v2Answers: Awaited<ReturnType<typeof loadV2Answers>> = new Map();
  if (v2Turns.length) {
    // The scope (the full caller gate) is derived before the service-role client exists.
    const scope = await resolveRetrievalScope(auth);
    v2Answers = await loadV2Answers(
      {
        supabase: auth.supabase,
        admin: getAdminClient(),
        scope,
        canSeePerformance: isPerformanceAdmin(auth.role),
      },
      v2Turns
    );
  }
  const needsNotes = turnRows.some(
    (turn) => turn.answer_version !== 2 && (turn.bsb_source_id || turn.bsb_fact_id)
  );
  const notesAllowed = needsNotes && (await canSeeApprovedNotes(auth));
  const admin = notesAllowed ? getAdminClient() : null;
  const noteChecks = new Map<string, ReturnType<typeof rehydrateBsbReference>>();

  for (const turn of turnRows) {
    messages.push({
      id: `${turn.id}:question`,
      role: 'user',
      content: turn.question,
      createdAt: turn.created_at,
    });
    if (turn.answer_version === 2) {
      const answer = v2Answers.get(turn.id);
      messages.push({
        id: `${turn.id}:answer`,
        role: 'assistant',
        createdAt: turn.created_at,
        context: turn.context_used,
        content: answer?.content ?? '',
        citations: answer?.citations ?? [],
        status: answer?.status ?? turn.status,
        version: 2,
        ...(answer?.redacted ? { redacted: true } : {}),
      });
      continue;
    }
    const knowledgeSources = Array.isArray(turn.knowledge_sources) ? turn.knowledge_sources : [];
    const hadNote = Boolean(turn.bsb_source_id || turn.bsb_fact_id);
    let note: Awaited<ReturnType<typeof rehydrateBsbReference>> = null;
    if (hadNote && admin && turn.bsb_source_id && turn.bsb_fact_id) {
      // Google checks run once per note per request, never from stored text.
      const key = `${turn.bsb_source_id}:${turn.bsb_fact_id}`;
      if (!noteChecks.has(key)) {
        noteChecks.set(key, rehydrateBsbReference(admin, turn.bsb_source_id, turn.bsb_fact_id));
      }
      note = await noteChecks.get(key)!;
    }
    const citation = turn.bsb_citation_number ?? knowledgeSources.length + 1;
    const content = composeUnifiedAnswer({
      knowledgeAnswer: turn.knowledge_answer,
      performanceAnswer: turn.performance_answer,
      bsbText: note ? withCitation(note.text, citation) : null,
    });
    const redacted = hadNote && !note;
    messages.push({
      id: `${turn.id}:answer`,
      role: 'assistant',
      createdAt: turn.created_at,
      context: turn.context_used,
      content: content || (redacted ? REDACTED_NOTE : ''),
      citations: [...knowledgeSources, ...(note ? [{ ...note.source, id: citation }] : [])],
      ...(redacted ? { redacted: true } : {}),
    });
  }
  return messages;
}

export async function GET(_request: Request, route: RouteContext) {
  const auth = await authorize();
  if (auth instanceof NextResponse) return auth;
  const params = await resolveParams(route);
  if (!params) return notFound();
  const { context, id } = params;

  if (context === 'unified') {
    try {
      const thread = await loadThread(auth, id);
      if (!thread) return notFound();
      const messages = await loadUnifiedHistory(auth, thread);
      return NextResponse.json(
        {
          data: { context, conversation: { id: thread.id, title: thread.title }, messages },
          ownerId: auth.user.id,
        },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    } catch {
      return NextResponse.json({ error: 'Unable to load conversation' }, { status: 500 });
    }
  }

  if (context === 'performance') {
    if (!isPerformanceAdmin(auth.role)) return notFound();
    const conversation = await getConversation(auth.supabase, id);
    if (!conversation) return notFound();
    const messages = (await listMessages(auth.supabase, id)).map((item) => ({
      id: item.id,
      role: item.role,
      content: item.content,
      createdAt: item.createdAt,
      status: item.status,
    }));
    return NextResponse.json({ data: { context, conversation, messages }, ownerId: auth.user.id });
  }

  const { data: conversation, error } = await auth.supabase
    .from('ai_conversations')
    .select('id, title, created_at, updated_at')
    .eq('id', id)
    .eq('user_id', auth.user.id)
    .is('deleted_at', null)
    .maybeSingle();
  if (error || !conversation) return notFound();
  const { data: rows, error: messagesError } = await auth.supabase
    .from('ai_messages')
    .select('id, role, content, citations, created_at')
    .eq('conversation_id', id)
    .is('deleted_at', null)
    .order('created_at', { ascending: true });
  if (messagesError)
    return NextResponse.json({ error: 'Unable to load conversation' }, { status: 500 });
  const messages = (rows ?? []).map(
    (item: {
      id: string;
      role: string;
      content: string;
      created_at: string;
      citations: unknown;
    }) => ({
      id: item.id,
      role: item.role,
      content: item.content,
      createdAt: item.created_at,
      citations: item.citations,
    })
  );
  return NextResponse.json({ data: { context, conversation, messages }, ownerId: auth.user.id });
}

export async function PATCH(request: Request, route: RouteContext) {
  const auth = await authorize();
  if (auth instanceof NextResponse) return auth;
  const params = await resolveParams(route);
  if (!params || params.context !== 'unified') return notFound();
  const parsed = renameSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid title' }, { status: 400 });

  const { data, error } = await auth.supabase
    .from('unified_ai_threads')
    .update({ title: parsed.data.title })
    .eq('id', params.id)
    .eq('user_id', auth.user.id)
    .is('deleted_at', null)
    .select('id, title')
    .maybeSingle();
  if (error) return NextResponse.json({ error: 'Unable to rename conversation' }, { status: 500 });
  if (!data) return notFound();
  return NextResponse.json({ data });
}

export async function DELETE(_request: Request, route: RouteContext) {
  const auth = await authorize();
  if (auth instanceof NextResponse) return auth;
  const params = await resolveParams(route);
  if (!params || params.context !== 'unified') return notFound();

  let thread: ThreadRow | null;
  try {
    thread = await loadThread(auth, params.id);
  } catch {
    return NextResponse.json({ error: 'Unable to delete conversation' }, { status: 500 });
  }
  if (!thread) return notFound();
  const deletedAt = new Date().toISOString();

  // Linked conversations go first so a partial failure leaves the thread visible for a retry.
  if (thread.knowledge_conversation_id) {
    // ai_conversations' SELECT policy hides soft-deleted rows, so RLS rejects this update; ownership is enforced here.
    const { error } = await getAdminClient()
      .from('ai_conversations')
      .update({ deleted_at: deletedAt })
      .eq('id', thread.knowledge_conversation_id)
      .eq('user_id', auth.user.id)
      .is('deleted_at', null);
    if (error)
      return NextResponse.json({ error: 'Unable to delete conversation' }, { status: 500 });
  }
  if (thread.performance_conversation_id && isPerformanceAdmin(auth.role)) {
    try {
      // Same soft delete as the reflection endpoint, so the 30-day erase still applies.
      await softDeleteConversation(auth.supabase, thread.performance_conversation_id);
    } catch {
      return NextResponse.json({ error: 'Unable to delete conversation' }, { status: 500 });
    }
  }
  const { error } = await auth.supabase
    .from('unified_ai_threads')
    .update({ deleted_at: deletedAt })
    .eq('id', thread.id)
    .eq('user_id', auth.user.id)
    .is('deleted_at', null);
  if (error) return NextResponse.json({ error: 'Unable to delete conversation' }, { status: 500 });

  logActivity(getAdminClient(), {
    userId: auth.user.id,
    action: 'unified_ai_thread_delete',
    tableName: 'unified_ai_threads',
    recordId: thread.id,
    metadata: {
      had_knowledge_conversation: Boolean(thread.knowledge_conversation_id),
      had_performance_conversation: Boolean(thread.performance_conversation_id),
    },
  });
  return new NextResponse(null, { status: 204 });
}
