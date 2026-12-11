import { createSupabaseBrowserClient } from '@/lib/supabase/client';

/**
 * The cache keys use the profile id React has resolved, but a request carries whichever session the
 * browser holds when it is sent. Another tab can sign in as a different account in between, so a
 * response could be written under the wrong user's key. Client-side guard: read the session's user
 * id before and after the fetch and refuse to return data when it is not the user in the key.
 */
export class SessionChangedError extends Error {
  constructor() {
    super('The signed-in account changed while loading.');
    this.name = 'SessionChangedError';
  }
}

export function isSessionChangedError(error: unknown): boolean {
  return error instanceof SessionChangedError;
}

/** Resolves the session's user id; `null` = no session; `undefined` = cannot be checked here. */
export type SessionReader = () => Promise<string | null | undefined>;

export const readBrowserSessionUserId: SessionReader = async () => {
  const mockAuth =
    process.env.NEXT_PUBLIC_ENABLE_MOCK_AUTH === 'true' && process.env.NODE_ENV !== 'production';
  const supabase = createSupabaseBrowserClient();
  if (mockAuth || !supabase) return undefined;
  const { data } = await supabase.auth.getSession();
  return data.session?.user.id ?? null;
};

/** Runs a fetch only while, and only returns data if, the session is still `expectedUserId`'s. */
export type SessionGuard = <T>(run: () => Promise<T>) => Promise<T>;

export const noSessionGuard: SessionGuard = (run) => run();

export function createSessionGuard(
  expectedUserId: string,
  read: SessionReader = readBrowserSessionUserId
): SessionGuard {
  const assertSameUser = async () => {
    const current = await read();
    if (current !== undefined && current !== expectedUserId) throw new SessionChangedError();
  };
  return async (run) => {
    await assertSameUser();
    const result = await run();
    await assertSameUser();
    return result;
  };
}

/** Retry policy for the chat queries: a changed session is final, anything else retries once. */
export function retryUnlessSessionChanged(failureCount: number, error: unknown): boolean {
  return !isSessionChangedError(error) && failureCount < 1;
}
