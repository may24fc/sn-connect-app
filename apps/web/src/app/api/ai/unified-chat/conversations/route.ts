import { getAuthedSupabase } from '@/app/api/ai/_lib';
import { isPerformanceAdmin } from '@/app/api/performance/_lib';
import { isAiChatRoleAllowed } from '@/lib/ai/chat-access';
import { listConversations } from '@/lib/performance/insights/conversations';
import { NextResponse } from 'next/server';

export async function GET() {
  const auth = await getAuthedSupabase();
  if (auth.error || !auth.user)
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!isAiChatRoleAllowed(auth.role))
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const { data: knowledge, error } = await auth.supabase
    .from('ai_conversations')
    .select('id, title, created_at, updated_at')
    .eq('user_id', auth.user.id)
    .is('deleted_at', null)
    .order('updated_at', { ascending: false })
    .limit(50);
  if (error) return NextResponse.json({ error: 'Unable to load conversations' }, { status: 500 });

  let performance: Awaited<ReturnType<typeof listConversations>>['conversations'] = [];
  if (isPerformanceAdmin(auth.role)) {
    try {
      performance = (
        await listConversations(auth.supabase, {
          userId: auth.user.id,
          kind: 'five_percent',
          limit: 50,
          offset: 0,
        })
      ).conversations;
    } catch {
      return NextResponse.json({ error: 'Unable to load conversations' }, { status: 500 });
    }
  }

  const { data: threads, error: threadError } = await auth.supabase
    .from('unified_ai_threads')
    .select(
      'id, title, created_at, updated_at, deleted_at, knowledge_conversation_id, performance_conversation_id'
    )
    .eq('user_id', auth.user.id)
    .order('updated_at', { ascending: false })
    .limit(200);
  if (threadError)
    return NextResponse.json({ error: 'Unable to load conversations' }, { status: 500 });
  type ThreadRow = {
    id: string;
    title: string;
    created_at: string;
    updated_at: string | null;
    deleted_at: string | null;
    knowledge_conversation_id: string | null;
    performance_conversation_id: string | null;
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

  return NextResponse.json({ data });
}
