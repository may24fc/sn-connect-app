// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => [] as Array<[string, ...Array<unknown>]>);
const result = vi.hoisted(() => ({ data: { id: 'app-1' } as { id: string } | null }));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: () => {
    const chain: Record<string, (...args: Array<unknown>) => unknown> = {};
    for (const name of ['from', 'update', 'eq', 'is', 'lt', 'select']) {
      chain[name] = (...args: Array<unknown>) => {
        calls.push([name, ...args]);
        return chain;
      };
    }
    chain.maybeSingle = async () => ({ data: result.data, error: null });
    return chain;
  },
}));

import { requeueParsingApplication } from '@/lib/ats/evaluation';

describe('requeueParsingApplication', () => {
  it('is one update conditional on the row still being parsing and written before the cutoff', async () => {
    const cutoff = new Date('2026-12-13T11:45:00Z');

    expect(await requeueParsingApplication('app-1', cutoff)).toBe(true);

    expect(calls).toContainEqual(['eq', 'ai_evaluation_status', 'parsing']);
    expect(calls).toContainEqual(['lt', 'updated_at', cutoff.toISOString()]);
    expect(calls).toContainEqual(['is', 'deleted_at', null]);
    expect(calls.find(([name]) => name === 'update')?.[1]).toMatchObject({
      ai_evaluation_status: 'queued',
    });
  });

  it('reports false when another caller already took the row', async () => {
    result.data = null;
    expect(await requeueParsingApplication('app-1', new Date())).toBe(false);
  });
});
