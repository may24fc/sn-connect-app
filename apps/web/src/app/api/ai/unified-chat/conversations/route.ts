import { getAuthedSupabase } from '@/app/api/ai/_lib';
import { isPerformanceAdmin } from '@/app/api/performance/_lib';
import { isAiChatRoleAllowed } from '@/lib/ai/chat-access';
import { storedReflectionPeriod } from '@/lib/ai/rag/reflection-period';
import { listConversations } from '@/lib/performance/insights/conversations';
import { NextResponse } from 'next/server';

export async function GET() {
  const auth = await getAuthedSupabase();
  if (auth.error || !auth.user)
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!isAiChatRoleAllowed(auth.role))
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const knowledgeQuery = auth.supabase
    .from('ai_conversations')
    .select('id, title, created_at, updated_at')
    .eq('user_id', auth.user.id)
    .is('deleted_at', null)
    .order('updated_at', { ascending: false })
    .limit(50);
  const threadsQuery = auth.supabase
    .from('unified_ai_threads')
    .select(
      'id, title, created_at, updated_at, deleted_at, knowledge_conversation_id, performance_conversation_id, period_key, months_back'
    )
    .eq('user_id', auth.user.id)
    .order('updated_at', { ascending: false })
    .limit(200);
  let results;
  try {
    results = await Promise.all([
      knowledgeQuery,
      isPerformanceAdmin(auth.role)
        ? listConversations(auth.supabase, {
            userId: auth.user.id,
            kind: 'five_percent',
            limit: 50,
            offset: 0,
          })
        : Promise.resolve({ conversations: [] }),
      threadsQuery,
    ]);
  } catch {
    return NextResponse.json({ error: 'Unable to load conversations' }, { status: 500 });
  }
  const [{ data: knowledge, error }, { conversations: performance }, { data: threads, error: threadError }] = results;
  if (error || threadError)
    return NextResponse.json({ error: 'Unable to load conversations' }, { status: 500 });
  type ThreadRow = {
    id: string;
    title: string;
    created_at: string;
    updated_at: string | null;
    deleted_at: string | null;
    knowledge_conversation_id: string | null;
    performance_conversation_id: string | null;
    period_key: string | null;
    months_back: number | null;
  };
  const threadRows = (threads ?? []) as ThreadRow[];
  // A legacy conversation folded into a thread (even a deleted one) is only reachable through that thread.
  const linked = new Set(
    threadRows.flatMap((row) =>
      [row.knowledge_conversation_id, row.performance_conversation_id].filter((id): id is string =>
        Boolean(id)
      )
    )
  );

  const data = [
    ...threadRows
      .filter((row) => !row.deleted_at)
      .slice(0, 50)
      .map((row) => ({
        id: row.id,
        context: 'unified' as const,
        title: row.title,
        updatedAt: row.updated_at ?? row.created_at,
        // The thread's stored reflection period, or null while it is unset.
        reflectionPeriod: storedReflectionPeriod(row),
      })),
    ...(knowledge ?? [])
      .filter((row: { id: string }) => !linked.has(row.id))
      .map((row: { id: string; title: string; created_at: string; updated_at: string | null }) => ({
        id: row.id,
        context: 'knowledge' as const,
        title: row.title,
        updatedAt: row.updated_at ?? row.created_at,
      })),
    ...performance
      .filter((row) => !linked.has(row.id))
      .map((row) => ({
        id: row.id,
        context: 'performance' as const,
        title: row.title,
        updatedAt: row.lastMessageAt,
        periodKey: row.periodKey,
        monthsBack: row.monthsBack,
      })),
  ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  // The caller's own id, so the client can verify the answer was computed for the account it keyed
  // its cache by (a session can change while a request is in flight).
  return NextResponse.json({ data, ownerId: auth.user.id });
}
