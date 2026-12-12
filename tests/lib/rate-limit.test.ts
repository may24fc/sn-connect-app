import { RATE_LIMITS, enforceRateLimit } from '@/lib/api/rate-limit';
import { afterEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: () => ({ rpc }),
}));

describe('enforceRateLimit', () => {
  afterEach(() => {
    rpc.mockReset();
    vi.restoreAllMocks();
  });

  it('returns 429 with Retry-After and stores only a hash of the subject', async () => {
    rpc.mockResolvedValue({ data: [{ allowed: false, retry_after_seconds: 90 }], error: null });

    const response = await enforceRateLimit(RATE_LIMITS.exports, 'user-123');

    expect(response?.status).toBe(429);
    expect(response?.headers.get('Retry-After')).toBe('90');
    await expect(response?.json()).resolves.toEqual({
      error: 'Too many requests. Please try again in 2 minutes.',
    });
    expect(rpc).toHaveBeenCalledWith('consume_api_rate_limit', {
      p_scope: 'exports',
      p_identifier_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      p_capacity: RATE_LIMITS.exports.capacity,
      p_window_seconds: RATE_LIMITS.exports.windowSeconds,
    });
  });

  it('allows the request when within budget', async () => {
    rpc.mockResolvedValue({ data: [{ allowed: true, retry_after_seconds: 0 }], error: null });

    await expect(enforceRateLimit(RATE_LIMITS.unifiedChat, 'user-123')).resolves.toBeNull();
  });

  it('fails open when the limiter itself errors', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    rpc.mockResolvedValue({ data: null, error: { message: 'connection refused' } });

    await expect(enforceRateLimit(RATE_LIMITS.unifiedChat, 'user-123')).resolves.toBeNull();
  });
});
