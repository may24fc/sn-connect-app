import { insertAuditRow } from '@/lib/audit';
import { aiSuggestionClickSchema } from '@/lib/schemas/ai.schema';
import { NextRequest, NextResponse } from 'next/server';
import { getAdminClient, getAuthedSupabase, isAiAdmin } from '../../_lib';

export async function POST(request: NextRequest) {
  try {
    const { supabase, user, role, error } = await getAuthedSupabase();

    if (error || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (!isAiAdmin(role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const body = await request.json().catch(() => null);
    const parsed = aiSuggestionClickSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const payload = parsed.data;

    // The id comes from the client and is written with the service role, so record it only
    // when the caller owns a live conversation. The click itself is still tracked.
    let conversationId: string | null = null;
    if (payload.conversationId) {
      const { data: owned } = await supabase
        .from('ai_conversations')
        .select('id')
        .eq('id', payload.conversationId)
        .eq('user_id', user.id)
        .is('deleted_at', null)
        .maybeSingle();
      conversationId = owned ? payload.conversationId : null;
    }

    const adminClient = getAdminClient();

    const inserted = await insertAuditRow(adminClient, {
      table_name: 'ai_chat',
      record_id: user.id,
      operation: 'INSERT',
      performed_by: user.id,
      action: 'ai_chat_suggestion_click',
      // Labels only: the client's prompt and label text are free text, so they are never stored
      // in the audit log; `suggestion_id` identifies the suggestion.
      metadata: {
        suggestion_id: payload.suggestionId,
        surface: payload.surface,
        path: payload.path,
        conversation_id: conversationId,
        was_first_message: payload.wasFirstMessage ?? false,
      },
    });

    if (!inserted) {
      return NextResponse.json({ error: 'Failed to track suggestion click' }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Unexpected error in POST /api/ai/suggestions/click:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}