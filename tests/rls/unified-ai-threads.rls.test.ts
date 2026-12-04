import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceClient, signInAs } from './local-supabase';

/** Owner and role policies for `20261204000002_unified_ai_threads.sql`. */

const service = serviceClient();
let owner: Awaited<ReturnType<typeof signInAs>>;
let other: Awaited<ReturnType<typeof signInAs>>;
let conversationId: string;
let threadId: string;
const cleanupThreads: string[] = [];

beforeAll(async () => {
  owner = await signInAs('super_admin');
  other = await signInAs('employee');
  const conversation = await service
    .from('ai_conversations')
    .insert({ user_id: owner.userId, title: 'RLS unified fixture', created_by: owner.userId })
    .select('id')
    .single();
  if (conversation.error) throw conversation.error;
  conversationId = conversation.data.id as string;
  const thread = await service
    .from('unified_ai_threads')
    .insert({
      user_id: owner.userId,
      title: 'RLS unified fixture',
      knowledge_conversation_id: conversationId,
    })
    .select('id')
    .single();
  if (thread.error) throw thread.error;
  threadId = thread.data.id as string;
  cleanupThreads.push(threadId);
  const turn = await service.from('unified_ai_turns').insert({
    thread_id: threadId,
    user_id: owner.userId,
    question: 'Fixture question',
    context_used: 'performance',
    performance_answer: 'Fixture reflection answer',
  });
  if (turn.error) throw turn.error;
});

afterAll(async () => {
  await service.from('unified_ai_threads').delete().in('id', cleanupThreads);
  if (conversationId) await service.from('ai_conversations').delete().eq('id', conversationId);
});

describe('unified_ai_threads and unified_ai_turns', () => {
  it('lets the owner read the thread and its reflection turn', async () => {
    const thread = await owner.client.from('unified_ai_threads').select('id').eq('id', threadId);
    const turns = await owner.client
      .from('unified_ai_turns')
      .select('performance_answer')
      .eq('thread_id', threadId);
    expect(thread.data).toHaveLength(1);
    expect(turns.data?.[0]?.performance_answer).toBe('Fixture reflection answer');
  });

  it('hides another user thread and turns', async () => {
    const thread = await other.client.from('unified_ai_threads').select('id').eq('id', threadId);
    const turns = await other.client
      .from('unified_ai_turns')
      .select('id')
      .eq('thread_id', threadId);
    expect(thread.data ?? []).toEqual([]);
    expect(turns.data ?? []).toEqual([]);
  });

  it('denies writing into or renaming another user thread', async () => {
    const turn = await other.client.from('unified_ai_turns').insert({
      thread_id: threadId,
      user_id: other.userId,
      question: 'Injected',
      context_used: 'knowledge',
    });
    expect(turn.error).not.toBeNull();
    await other.client.from('unified_ai_threads').update({ title: 'Hijacked' }).eq('id', threadId);
    const { data } = await service
      .from('unified_ai_threads')
      .select('title')
      .eq('id', threadId)
      .single();
    expect(data?.title).toBe('RLS unified fixture');
  });

  it('denies linking another user conversation to a new thread', async () => {
    const { error } = await other.client.from('unified_ai_threads').insert({
      user_id: other.userId,
      title: 'Stolen link',
      knowledge_conversation_id: conversationId,
    });
    expect(error).not.toBeNull();
  });

  it('denies a non-admin saving reflection answers in their own thread', async () => {
    const own = await other.client
      .from('unified_ai_threads')
      .insert({ user_id: other.userId, title: 'Employee thread' })
      .select('id')
      .single();
    expect(own.error).toBeNull();
    const ownId = own.data?.id as string;
    cleanupThreads.push(ownId);
    const reflection = await other.client.from('unified_ai_turns').insert({
      thread_id: ownId,
      user_id: other.userId,
      question: 'q',
      context_used: 'performance',
      performance_answer: 'leak',
    });
    expect(reflection.error).not.toBeNull();
  });

  it('lets only the owner soft-delete a thread after its linked conversation is deleted', async () => {
    await other.client
      .from('unified_ai_threads')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', threadId);
    const untouched = await service
      .from('unified_ai_threads')
      .select('deleted_at')
      .eq('id', threadId)
      .single();
    expect(untouched.data?.deleted_at).toBeNull();

    await service
      .from('ai_conversations')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', conversationId);
    const { error } = await owner.client
      .from('unified_ai_threads')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', threadId);
    expect(error).toBeNull();
    const deleted = await service
      .from('unified_ai_threads')
      .select('deleted_at')
      .eq('id', threadId)
      .single();
    expect(deleted.data?.deleted_at).not.toBeNull();
    const undelete = await owner.client
      .from('unified_ai_threads')
      .update({ deleted_at: null })
      .eq('id', threadId);
    expect(undelete.error).toBeNull();
    const still = await service
      .from('unified_ai_threads')
      .select('deleted_at')
      .eq('id', threadId)
      .single();
    expect(still.data?.deleted_at).not.toBeNull();
  });
});
