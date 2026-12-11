import { getRevenueForecastAuthedContext } from '@/app/api/revenue-forecast/_lib';
import { POST } from '@/app/api/revenue-forecast/goals/route';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/api/revenue-forecast/_lib', () => ({
  getRevenueForecastAuthedContext: vi.fn(),
  hasRevenueForecastAccess: () => true,
  isRevenueForecastAdmin: (role: string | null) => role === 'admin' || role === 'super_admin',
}));

const insertedRow = {
  id: 'goal-inserted',
  year: 2026,
  goal_amount_aud: 5000,
  label: 'Stretch',
  sort_order: 0,
  created_at: '2026-12-11T00:00:00.000Z',
  updated_at: '2026-12-11T00:00:00.000Z',
};

function supabaseAdmin() {
  const single = vi.fn(async () => ({ data: insertedRow, error: null }));
  const select = vi.fn(() => ({ single }));
  const insert = vi.fn(() => ({ select }));
  const from = vi.fn(() => ({ insert }));
  return { client: { from }, from, insert, select, single };
}

function postRequest(body: unknown) {
  return new NextRequest('http://localhost/api/revenue-forecast/goals', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function authedAs(role: string, admin: ReturnType<typeof supabaseAdmin>) {
  vi.mocked(getRevenueForecastAuthedContext).mockResolvedValue({
    ok: true,
    context: { role, hasGrant: true, user: { id: 'user-a' }, supabaseAdmin: admin.client },
  } as unknown as Awaited<ReturnType<typeof getRevenueForecastAuthedContext>>);
}

describe('POST /api/revenue-forecast/goals', () => {
  beforeEach(() => {
    vi.mocked(getRevenueForecastAuthedContext).mockReset();
  });

  it('returns exactly the inserted goal, not the year list', async () => {
    const admin = supabaseAdmin();
    authedAs('admin', admin);

    const response = await POST(postRequest({ year: 2026, goalAmountAud: 5000, label: 'Stretch' }));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ data: insertedRow });
    expect(admin.from).toHaveBeenCalledWith('sfo_revenue_goals');
    expect(admin.insert).toHaveBeenCalledWith({
      year: 2026,
      goal_amount_aud: 5000,
      label: 'Stretch',
      sort_order: 0,
      created_by: 'user-a',
      updated_by: 'user-a',
    });
    expect(admin.select).toHaveBeenCalledWith(
      'id, year, goal_amount_aud, label, sort_order, created_at, updated_at'
    );
    expect(admin.single).toHaveBeenCalledTimes(1);
  });

  it('keeps the admin check: a non-admin cannot create a goal', async () => {
    const admin = supabaseAdmin();
    authedAs('employee', admin);

    const response = await POST(postRequest({ year: 2026, goalAmountAud: 5000 }));

    expect(response.status).toBe(403);
    expect(admin.insert).not.toHaveBeenCalled();
  });
});
