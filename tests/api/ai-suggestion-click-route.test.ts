import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/api/ai/_lib', () => ({
  getAuthedSupabase: vi.fn(),
  getAdminClient: vi.fn(),
  isAiAdmin: vi.fn(),
}));

import { POST } from '@/app/api/ai/suggestions/click/route';
import { getAdminClient, getAuthedSupabase, isAiAdmin } from '@/app/api/ai/_lib';

describe('/api/ai/suggestions/click route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 401 when unauthenticated', async () => {
    vi.mocked(getAuthedSupabase).mockResolvedValue({
      supabase: {},
      user: null,
      role: null,
      error: 'Unauthorized',
    });

    const response = await POST(
      new Request('http://localhost/api/ai/suggestions/click', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }) as never
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
  });

  it('returns 403 for non-admin roles', async () => {
    vi.mocked(getAuthedSupabase).mockResolvedValue({
      supabase: {},
      user: { id: 'employee-1' },
      role: 'employee',
      error: null,
    });
    vi.mocked(isAiAdmin).mockReturnValue(false);

    const response = await POST(
      new Request('http://localhost/api/ai/suggestions/click', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          suggestionId: 'suggestion-1',
          label: 'Leave policy',
          prompt: 'What does the leave policy cover?',
          surface: 'admin_chatbot',
          path: '/admin/ai-knowledge',
        }),
      }) as never
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' });
  });

  it('writes admin suggestion click analytics to audit_logs', async () => {
    const insert = vi.fn(async () => ({ error: null }));

    vi.mocked(getAuthedSupabase).mockResolvedValue({
      supabase: {},
      user: { id: 'admin-1' },
      role: 'admin',
      error: null,
    });
    vi.mocked(isAiAdmin).mockReturnValue(true);
    vi.mocked(getAdminClient).mockReturnValue({
      from: vi.fn(() => ({ insert })),
    } as never);

    const response = await POST(
      new Request('http://localhost/api/ai/suggestions/click', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          suggestionId: 'suggestion-2',
          label: 'Onboarding guide',
          prompt: 'What should I complete during onboarding?',
          surface: 'admin_chatbot',
          path: '/admin/dashboard',
          conversationId: null,
          wasFirstMessage: true,
        }),
      }) as never
    );

    expect(response.status).toBe(200);
    expect(insert).toHaveBeenCalledWith({
      table_name: 'ai_chat',
      record_id: 'admin-1',
      operation: 'INSERT',
      performed_by: 'admin-1',
      action: 'ai_chat_suggestion_click',
      metadata: {
        title: 'Onboarding guide',
        suggestion_id: 'suggestion-2',
        prompt: 'What should I complete during onboarding?',
        surface: 'admin_chatbot',
        path: '/admin/dashboard',
        conversation_id: null,
        was_first_message: true,
      },
    });
    await expect(response.json()).resolves.toEqual({ success: true });
  });
  describe('conversationId in the audit metadata', () => {
    const OWNED_ID = '11111111-1111-4111-8111-111111111111';
    const OTHER_ID = '22222222-2222-4222-8222-222222222222';

    function arrange(owned: { id: string } | null) {
      const insert = vi.fn(async () => ({ error: null }));
      const lookup = {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        is: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => ({ data: owned, error: null })),
      };
      const from = vi.fn(() => lookup);
      vi.mocked(getAuthedSupabase).mockResolvedValue({
        supabase: { from } as never,
        user: { id: 'admin-1' } as never,
        role: 'admin',
        error: null,
      });
      vi.mocked(isAiAdmin).mockReturnValue(true);
      vi.mocked(getAdminClient).mockReturnValue({ from: vi.fn(() => ({ insert })) } as never);
      return { insert, from, lookup };
    }

    function click(conversationId: string) {
      return POST(
        new Request('http://localhost/api/ai/suggestions/click', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            suggestionId: 'suggestion-3',
            label: 'Leave policy',
            prompt: 'What does the leave policy cover?',
            surface: 'admin_chatbot',
            path: '/ai-chat',
            conversationId,
          }),
        }) as never
      );
    }

    function recordedConversationId(insert: ReturnType<typeof vi.fn>): unknown {
      const row = insert.mock.calls[0]?.[0] as { metadata: Record<string, unknown> };
      return row.metadata.conversation_id;
    }

    it("records null instead of another user's conversation ID, and still tracks the click", async () => {
      const { insert, from, lookup } = arrange(null);

      const response = await click(OTHER_ID);

      expect(response.status).toBe(200);
      expect(from).toHaveBeenCalledWith('ai_conversations');
      expect(lookup.eq).toHaveBeenCalledWith('id', OTHER_ID);
      expect(lookup.eq).toHaveBeenCalledWith('user_id', 'admin-1');
      expect(lookup.is).toHaveBeenCalledWith('deleted_at', null);
      expect(recordedConversationId(insert)).toBeNull();
    });

    it('records an owned conversation ID', async () => {
      const { insert } = arrange({ id: OWNED_ID });

      const response = await click(OWNED_ID);

      expect(response.status).toBe(200);
      expect(recordedConversationId(insert)).toBe(OWNED_ID);
    });
  });
});