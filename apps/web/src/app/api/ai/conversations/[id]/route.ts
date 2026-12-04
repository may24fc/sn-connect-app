import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getAdminClient, getAuthedSupabase } from '../../_lib';
import { isAiChatRoleAllowed } from '@/lib/ai/chat-access';

const renameSchema = z.object({
  title: z.string().min(1, 'Title is required').max(255),
});

// PATCH /api/ai/conversations/[id] — rename a conversation
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { supabase, user, role, error: authError } = await getAuthedSupabase();

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!isAiChatRoleAllowed(role)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const { id } = await params;

  const body = await request.json().catch(() => null);
  const parsed = renameSchema.safeParse(body);

  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const { data, error } = await supabase
    .from('ai_conversations')
    .update({ title: parsed.data.title })
    .eq('id', id)
    .eq('user_id', user.id)
    .is('deleted_at', null)
    .select('id, title, updated_at')
    .single();

  if (error) {
    return NextResponse.json({ error: 'Failed to rename conversation' }, { status: 500 });
  }

  if (!data) {
    return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
  }

  return NextResponse.json({ data });
}

// DELETE /api/ai/conversations/[id] — soft-delete a conversation
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { user, role, error: authError } = await getAuthedSupabase();

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!isAiChatRoleAllowed(role)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const { id } = await params;

  try {
    const adminClient = getAdminClient();
    const { data, error } = await adminClient
      .from('ai_conversations')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', id)
      .eq('user_id', user.id)
      .is('deleted_at', null)
      .select('id')
      .maybeSingle();

    if (error) {
      console.error('Failed to delete AI conversation', error);
      return NextResponse.json({ error: 'Failed to delete conversation' }, { status: 500 });
    }

    if (!data) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }

    return NextResponse.json({ success: true, data });
  } catch (error) {
    console.error('Unexpected error deleting AI conversation', error);
    return NextResponse.json({ error: 'Failed to delete conversation' }, { status: 500 });
  }
}
