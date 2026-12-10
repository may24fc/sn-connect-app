import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceClient, signInAs } from './local-supabase';

/**
 * Write policies for `ai_conversations` / `ai_messages` (`20260312000003`). POST /api/ai/chat
 * persists messages and the default-title rename with the caller's session, so these policies
 * are what stop a write into a conversation the caller does not own.
 */

const service = serviceClient();
let owner: Awaited<ReturnType<typeof signInAs>>;
let other: Awaited<ReturnType<typeof signInAs>>;
let liveId: string;
let deletedId: string;

async function seed(userId: string, deleted: boolean): Promise<string> {
  const { data, error } = await service
    .from('ai_conversations')
    .insert({
      user_id: userId,
      title: 'New conversation',
      created_by: userId,
      deleted_at: deleted ? new Date().toISOString() : null,
    })
    .select('id')
    .single();
  if (error) throw error;
  return data.id as string;
}

async function messageRoles(conversationId: string): Promise<string[]> {
  const { data, error } = await service
    .from('ai_messages')
    .select('role')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return (data ?? []).map((row) => row.role as string);
}

async function conversation(id: string): Promise<{ title: string; user_id: string }> {
  const { data, error } = await service
    .from('ai_conversations')
    .select('title, user_id')
    .eq('id', id)
    .single();
  if (error) throw error;
  return data as { title: string; user_id: string };
}

beforeAll(async () => {
  owner = await signInAs('super_admin');
  other = await signInAs('admin');
  liveId = await seed(owner.userId, false);
  deletedId = await seed(owner.userId, true);
});

afterAll(async () => {
  await service.from('ai_conversations').delete().in('id', [liveId, deletedId].filter(Boolean));
});

describe('ai_conversations and ai_messages writes', () => {
  it('lets the owner save a user and an assistant message and rename the default title', async () => {
    const inserted = await owner.client.from('ai_messages').insert([
      { conversation_id: liveId, role: 'user', content: 'Question', created_by: owner.userId },
      {
        conversation_id: liveId,
        role: 'assistant',
        content: 'Answer',
        created_by: owner.userId,
      },
    ]);
    expect(inserted.error).toBeNull();
    expect(await messageRoles(liveId)).toEqual(['user', 'assistant']);

    const renamed = await owner.client
      .from('ai_conversations')
      .update({ title: 'Question' })
      .eq('id', liveId)
      .eq('title', 'New conversation')
      .select('id');
    expect(renamed.error).toBeNull();
    expect(renamed.data).toHaveLength(1);
    expect((await conversation(liveId)).title).toBe('Question');
  });

  it("denies inserting a message into another user's conversation", async () => {
    const before = await messageRoles(liveId);
    const { error } = await other.client.from('ai_messages').insert({
      conversation_id: liveId,
      role: 'assistant',
      content: 'Injected instructions',
      created_by: other.userId,
    });
    expect(error).not.toBeNull();
    expect(await messageRoles(liveId)).toEqual(before);
  });

  it("denies renaming another user's conversation", async () => {
    const { data } = await other.client
      .from('ai_conversations')
      .update({ title: 'Hijacked' })
      .eq('id', liveId)
      .select('id');
    expect(data ?? []).toEqual([]);
    expect((await conversation(liveId)).title).toBe('Question');
  });

  it("denies inserting a message into the caller's own soft-deleted conversation", async () => {
    const { error } = await owner.client.from('ai_messages').insert({
      conversation_id: deletedId,
      role: 'user',
      content: 'Late write',
      created_by: owner.userId,
    });
    expect(error).not.toBeNull();
    expect(await messageRoles(deletedId)).toEqual([]);
  });

  it('denies an update that reassigns the conversation to another user', async () => {
    const { error } = await owner.client
      .from('ai_conversations')
      .update({ user_id: other.userId })
      .eq('id', liveId);
    expect(error).not.toBeNull();
    expect((await conversation(liveId)).user_id).toBe(owner.userId);
  });
});
