import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAuthedSupabase: vi.fn(),
  getAdminClient: vi.fn(),
  insertAuditRow: vi.fn(),
}));

vi.mock('@/app/api/ai/_lib', () => ({
  getAuthedSupabase: mocks.getAuthedSupabase,
  getAdminClient: mocks.getAdminClient,
  isAiAdmin: (role: string | null) => role === 'admin' || role === 'super_admin',
}));
vi.mock('@/lib/audit', () => ({ insertAuditRow: mocks.insertAuditRow }));

import { DELETE } from '@/app/api/ai/sources/[id]/route';
import type { NextRequest } from 'next/server';

const SOURCE_ID = '44444444-4444-4444-8444-444444444444';

/** Chainable stand-in for a PostgREST builder; awaiting it resolves to a canned result. */
function builder() {
  const b: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'is', 'update', 'delete', 'contains', 'insert']) {
    b[method] = vi.fn(() => b);
  }
  // biome-ignore lint/suspicious/noThenProperty: Supabase query builders are awaitable.
  b.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
    Promise.resolve({ data: null, error: null }).then(resolve, reject);
  return b as Record<string, ReturnType<typeof vi.fn>>;
}

describe('DELETE /api/ai/sources/[id]', () => {
  let tables: Array<string>;
  let built: Record<string, Array<ReturnType<typeof builder>>>;

  beforeEach(() => {
    vi.clearAllMocks();
    tables = [];
    built = {};
    mocks.getAuthedSupabase.mockResolvedValue({
      user: { id: 'admin-1' },
      role: 'admin',
      error: null,
    });
    mocks.getAdminClient.mockReturnValue({
      from: vi.fn((table: string) => {
        tables.push(table);
        const b = builder();
        built[table] = [...(built[table] ?? []), b];
        return b;
      }),
    });
    mocks.insertAuditRow.mockResolvedValue(true);
  });

  async function remove() {
    return DELETE(
      new Request(`http://localhost/api/ai/sources/${SOURCE_ID}`, {
        method: 'DELETE',
      }) as NextRequest,
      {
        params: Promise.resolve({ id: SOURCE_ID }),
      }
    );
  }

  it('soft-deletes the source and its embeddings without touching the answer cache', async () => {
    const response = await remove();
    expect(response.status).toBe(200);
    expect(tables).toEqual(['knowledge_sources', 'knowledge_embeddings']);
    expect(tables).not.toContain('query_cache');
    expect(built.knowledge_sources?.[0]?.update).toHaveBeenCalledOnce();
    expect(built.knowledge_embeddings?.[0]?.delete).toHaveBeenCalledOnce();
    expect(mocks.insertAuditRow).toHaveBeenCalledOnce();
  });

  it('rejects a non-admin before touching any table', async () => {
    mocks.getAuthedSupabase.mockResolvedValue({
      user: { id: 'user-1' },
      role: 'employee',
      error: null,
    });
    const response = await remove();
    expect(response.status).toBe(403);
    expect(tables).toEqual([]);
  });
});
