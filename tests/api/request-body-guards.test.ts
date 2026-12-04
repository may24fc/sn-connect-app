import { POST as createDocument } from '@/app/api/documents/route';
import { PUT as putLeaderboardPreferences } from '@/app/api/users/[id]/leaderboard-preferences/route';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ insert: vi.fn(), upsert: vi.fn() }));
const EMPLOYEE_ID = '11111111-1111-4111-8111-111111111111';

vi.mock('@/lib/audit', () => ({ logActivity: vi.fn() }));
vi.mock('@/lib/auth/active-role', () => ({ getActiveUserRole: vi.fn(async () => 'employee') }));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'actor' } }, error: null }) },
    from: () => {
      const builder = {
        insert: vi.fn((input: unknown) => {
          state.insert(input);
          return builder;
        }),
        upsert: vi.fn((input: unknown) => {
          state.upsert(input);
          return builder;
        }),
        update: vi.fn((input: unknown) => {
          state.upsert(input);
          return builder;
        }),
        select: vi.fn(() => builder),
        eq: vi.fn(() => builder),
        is: vi.fn(() => builder),
        single: async () => ({ data: { id: 'document-1' }, error: null }),
        maybeSingle: async () => ({ data: null, error: null }),
      };
      return builder;
    },
  })),
}));

function documentRequest(body: unknown) {
  return new NextRequest('http://localhost/api/documents', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

const validDocument = {
  employee_id: EMPLOYEE_ID,
  document_type: 'contract',
  file_name: 'contract.pdf',
  file_path: `${EMPLOYEE_ID}/contract/1700000000000_contract.pdf`,
};

describe('POST /api/documents', () => {
  beforeEach(() => state.insert.mockReset());

  it('rejects server-owned fields instead of inserting them', async () => {
    const response = await createDocument(
      documentRequest({ ...validDocument, uploaded_by: 'someone-else', deleted_at: null })
    );

    expect(response.status).toBe(400);
    expect(state.insert).not.toHaveBeenCalled();
  });

  it("rejects a file path outside the employee's folder", async () => {
    for (const filePath of [
      '22222222-2222-4222-8222-222222222222/contract/other.pdf',
      `${EMPLOYEE_ID}/../22222222-2222-4222-8222-222222222222/other.pdf`,
    ]) {
      const response = await createDocument(
        documentRequest({ ...validDocument, file_path: filePath })
      );
      expect(response.status).toBe(400);
    }
    expect(state.insert).not.toHaveBeenCalled();
  });

  it('inserts only the validated metadata and the acting user', async () => {
    const response = await createDocument(documentRequest(validDocument));

    expect(response.status).toBe(201);
    expect(state.insert).toHaveBeenCalledWith({
      ...validDocument,
      uploaded_by: 'actor',
      created_by: 'actor',
    });
  });
});

describe('PUT /api/users/[id]/leaderboard-preferences', () => {
  it('rejects a malformed body instead of clearing the saved preference', async () => {
    state.upsert.mockReset();
    const response = await putLeaderboardPreferences(
      new NextRequest('http://localhost/api/users/actor/leaderboard-preferences', {
        method: 'PUT',
        body: '{"featured_department": ',
      }),
      { params: Promise.resolve({ id: 'actor' }) }
    );

    expect(response.status).toBe(400);
    expect(state.upsert).not.toHaveBeenCalled();
  });
});
