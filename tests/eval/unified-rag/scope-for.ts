import { type RetrievalScope, resolveRetrievalScope } from '@/lib/ai/rag/scope';
import { fakeSupabase } from './fake-supabase';

/**
 * Builds a retrieval scope the way production does: through `resolveRetrievalScope` with an
 * authenticated client. The brand constructor is private, so tests can't mint a scope from
 * facts they choose (PR3 review #10).
 */
export async function scopeFor(
  role: string,
  options: { emailConfirmed?: boolean; status?: string | null } = {}
): Promise<RetrievalScope> {
  const id = '00000000-0000-4000-8000-00000000a11c';
  const status = options.status === undefined ? 'active' : options.status;
  const { client } = fakeSupabase({
    tables: { users: status === null ? [] : [{ id, status }] },
  });
  return resolveRetrievalScope({
    supabase: client,
    user: {
      id,
      email: 'someone@example.test',
      email_confirmed_at: options.emailConfirmed === false ? undefined : '2026-01-01T00:00:00Z',
    },
    role,
  });
}
