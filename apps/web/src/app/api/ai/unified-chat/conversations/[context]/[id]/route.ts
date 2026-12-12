import { getAdminClient, getAuthedSupabase, isAiAdmin } from '@/app/api/ai/_lib';
import { isPerformanceAdmin } from '@/app/api/performance/_lib';
import { isAiChatRoleAllowed } from '@/lib/ai/chat-access';
import { isBsbGenerationDisabled } from '@/lib/ai/rag/flags';
import { type V2TurnRow, loadV2Answers } from '@/lib/ai/rag/reload';
import { resolveRetrievalScope } from '@/lib/ai/rag/scope';
import type { StreamSource } from '@/lib/ai/rag/stream-events';
import { composeUnifiedAnswer, withCitation } from '@/lib/ai/unified-answer';
import { rehydrateBsbReference } from '@/lib/ai/unified-bsb';
import { RATE_LIMITS, enforceRateLimit } from '@/lib/api/rate-limit';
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
  performance_purged_at: string | null;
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
  /** The PR5 contract for v2 turns: the same name and shapes the stream uses. */
  answerVersion?: 2;
  /** Exactly the stream's `StreamSource` shape; empty when the answer is redacted. */
  sources?: StreamSource[];
  /** The citation numbers still shown, like `citations-final.valid`. */
  validCitations?: number[];
  /** Meeting-note content reached the answer (cited or not); redaction still applies first. */
  usesBsb?: boolean;
};

const notFound = () => NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
const renameSchema = z.object({ title: z.string().trim().min(1).max(255) });
const THREAD_COLUMNS =
  'id, title, created_at, updated_at, knowledge_conversation_id, performance_conversation_id, ' +
  'legacy_knowledge_cutoff_at, legacy_performance_cutoff_at, period_key, months_back';
const REDACTED_NOTE = 'This approved meeting note excerpt is no longer available to you.';
const TURN_COLUMNS =
  'id, question, context_used, created_at, knowledge_answer, knowledge_sources, performance_answer, ' +
  'bsb_source_id, bsb_fact_id, bsb_citation_number, answer_version, intent, status, uses_bsb, ' +
  'performance_message_id, performance_purged_at';

/**
 * S1: a reload pages through turns, newest page first. `before` is the opaque cursor from the
 * previous page's `nextCursor`; legacy (pre-unified) messages come with the oldest page only.
 */
const RELOAD_PAGE_DEFAULT = 50;
const RELOAD_PAGE_MAX = 100;
const pageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(RELOAD_PAGE_MAX).default(RELOAD_PAGE_DEFAULT),
  before: z.string().max(200).optional(),
});
const cursorSchema = z.object({ c: z.string().datetime({ offset: true }), i: z.string().uuid() });
type Page = { limit: number; before: { createdAt: string; id: string } | null };

function encodeCursor(turn: Pick<TurnRow, 'created_at' | 'id'>): string {
  return Buffer.from(JSON.stringify({ c: turn.created_at, i: turn.id })).toString('base64url');
}

function parsePage(request: Request): Page | null {
  const url = new URL(request.url);
  const parsed = pageSchema.safeParse({
    limit: url.searchParams.get('limit') ?? undefined,
    before: url.searchParams.get('before') ?? undefined,
  });
  if (!parsed.success) return null;
  if (!parsed.data.before) return { limit: parsed.data.limit, before: null };
  let decoded: unknown = null;
  try {
    decoded = JSON.parse(Buffer.from(parsed.data.before, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const cursor = cursorSchema.safeParse(decoded);
  if (!cursor.success) return null;
  return { limit: parsed.data.limit, before: { createdAt: cursor.data.c, id: cursor.data.i } };
}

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
  // B5: the kill switch hides legacy note excerpts too, not only v2 answers.
  if (isBsbGenerationDisabled()) return false;
  if (!isAiAdmin(auth.role) || !auth.user.email || !auth.user.email_confirmed_at) return false;
  const { data } = await auth.supabase
    .from('users')
    .select('status')
    .eq('id', auth.user.id)
    .maybeSingle();
  return data?.status === 'active';
}

async function loadUnifiedHistory(
  auth: Authed,
  thread: ThreadRow,
  page: Page,
  signal: AbortSignal
): Promise<{ messages: HistoryMessage[]; nextCursor: string | null }> {
  const messages: HistoryMessage[] = [];

  let turnQuery = auth.supabase
    .from('unified_ai_turns')
    .select(TURN_COLUMNS)
    .eq('thread_id', thread.id)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(page.limit + 1)
    .abortSignal(signal);
  if (page.before) {
    const { createdAt, id } = page.before;
    turnQuery = turnQuery.or(
      `created_at.lt."${createdAt}",and(created_at.eq."${createdAt}",id.lt.${id})`
    );
  }
  const { data: turns, error } = await turnQuery;
  if (error) throw new Error('Unable to load conversation');
  const newestFirst = (turns ?? []) as unknown as TurnRow[];
  const hasMore = newestFirst.length > page.limit;
  const turnRows = newestFirst.slice(0, page.limit).reverse();
  const oldest = turnRows[0];
  const nextCursor = hasMore && oldest ? encodeCursor(oldest) : null;

  // Legacy messages predate every turn, so they belong to the oldest page only.
  if (!hasMore && thread.knowledge_conversation_id && thread.legacy_knowledge_cutoff_at) {
    const { data, error } = await auth.supabase
      .from('ai_messages')
      .select('id, role, content, citations, created_at')
      .eq('conversation_id', thread.knowledge_conversation_id)
      .is('deleted_at', null)
      .lt('created_at', thread.legacy_knowledge_cutoff_at)
      .order('created_at', { ascending: true })
      .abortSignal(signal);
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
    !hasMore &&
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
        signal,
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
      const sources = answer?.citations ?? [];
      messages.push({
        id: `${turn.id}:answer`,
        role: 'assistant',
        createdAt: turn.created_at,
        context: turn.context_used,
        content: answer?.content ?? '',
        citations: sources,
        status: answer?.status ?? turn.status,
        version: 2,
        answerVersion: 2,
        sources,
        validCitations: sources.map((source) => source.n),
        usesBsb: turn.uses_bsb,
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
  return { messages, nextCursor };
}

export async function GET(request: Request, route: RouteContext) {
  const auth = await authorize();
  if (auth instanceof NextResponse) return auth;
  const params = await resolveParams(route);
  if (!params) return notFound();
  const { context, id } = params;

  if (context === 'unified') {
    const page = parsePage(request);
    if (!page) return NextResponse.json({ error: 'Invalid page' }, { status: 400 });
    // S1: a reload runs live note checks and Drive reads, so it has its own budget.
    const limited = await enforceRateLimit(RATE_LIMITS.unifiedChatReload, auth.user.id);
    if (limited) return limited;
    try {
      const thread = await loadThread(auth, id);
      if (!thread) return notFound();
      const { messages, nextCursor } = await loadUnifiedHistory(auth, thread, page, request.signal);
      return NextResponse.json(
        {
          data: {
            context,
            conversation: { id: thread.id, title: thread.title },
            messages,
            nextCursor,
          },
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

/** The linked Insights conversation plus every one a turn's answer pointer lives in (B3). */
async function referencedConversations(auth: Authed, thread: ThreadRow): Promise<Array<string>> {
  const ids = new Set<string>();
  if (thread.performance_conversation_id) ids.add(thread.performance_conversation_id);
  const { data: turns, error } = await auth.supabase
    .from('unified_ai_turns')
    .select('performance_message_id')
    .eq('thread_id', thread.id)
    .not('performance_message_id', 'is', null);
  if (error) throw new Error('Unable to load turns');
  const messageIds = [
    ...new Set(
      ((turns ?? []) as Array<{ performance_message_id: string | null }>).flatMap((turn) =>
        turn.performance_message_id ? [turn.performance_message_id] : []
      )
    ),
  ];
  for (let index = 0; index < messageIds.length; index += 200) {
    const { data, error: messagesError } = await auth.supabase
      .from('performance_insight_messages')
      .select('conversation_id')
      .in('id', messageIds.slice(index, index + 200));
    if (messagesError) throw new Error('Unable to load answers');
    for (const row of (data ?? []) as Array<{ conversation_id: string }>) {
      ids.add(row.conversation_id);
    }
  }
  return [...ids];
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
  let performanceConversations = 0;
  if (isPerformanceAdmin(auth.role)) {
    try {
      // B3: every Insights conversation the thread's turns point at, not only the linked one
      // (a lost link race or an earlier purge can leave answers in another conversation).
      const ids = await referencedConversations(auth, thread);
      performanceConversations = ids.length;
      // Same soft delete as the reflection endpoint, so the 30-day erase still applies.
      for (const conversationId of ids) {
        await softDeleteConversation(auth.supabase, conversationId);
      }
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
      had_performance_conversation: performanceConversations > 0,
      performance_conversations: performanceConversations,
    },
  });
  return new NextResponse(null, { status: 204 });
}
