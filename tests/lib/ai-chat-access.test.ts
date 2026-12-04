import { isAiChatRoleAllowed } from '@/lib/ai/chat-access';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('temporary AI chat role gate', () => {
  it('defaults to super-admin only', () => {
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', undefined);
    expect(isAiChatRoleAllowed('super_admin')).toBe(true);
    expect(isAiChatRoleAllowed('admin')).toBe(false);
    expect(isAiChatRoleAllowed('employee')).toBe(false);
  });

  it('restores each route original role rules only when explicitly false', () => {
    vi.stubEnv('AI_CHAT_SUPER_ADMIN_ONLY', 'false');
    expect(isAiChatRoleAllowed('admin')).toBe(true);
    expect(isAiChatRoleAllowed('employee')).toBe(true);
  });
});
