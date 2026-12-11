import { createSupabaseBrowserClient } from '@/lib/supabase/client';

/**
 * The cache keys use the profile id React has resolved, but a request carries whichever session the
 * browser holds when it is sent. Another tab can sign in as a different account (and even back
 * again) while the request is in flight, so a response could be written under the wrong user's key.
 *
 * Two checks keep that from happening:
 * - before the request, the browser session's user id must be the user in the key (this only
 *   avoids a pointless request);
 * - the response carries `ownerId`, the user id the server authenticated for that very request, and
 *   it must be the user in the key. This is the check that binds the data to the right account; a
 *   session that changed and changed back between two client-side reads cannot fool it.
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

/** What a guarded read returns: the data and the `ownerId` the server sent with it. */
export type OwnedRead<T> = { ownerId: unknown; value: T };

/** Runs a read only for `expectedUserId`'s session and returns its value only if owned by them. */
export type SessionGuard = <T>(run: () => Promise<OwnedRead<T>>) => Promise<T>;

/** For tests that do not exercise the guard. */
export const noSessionGuard: SessionGuard = async (run) => (await run()).value;

export function createSessionGuard(
  expectedUserId: string,
  read: SessionReader = readBrowserSessionUserId
): SessionGuard {
  return async (run) => {
    const current = await read();
    if (current !== undefined && current !== expectedUserId) throw new SessionChangedError();
    const { ownerId, value } = await run();
    // A missing or different owner means the answer was computed for another account.
    if (ownerId !== expectedUserId) throw new SessionChangedError();
    return value;
  };
}

/** Retry policy for the chat queries: a changed session is final, anything else retries once. */
export function retryUnlessSessionChanged(failureCount: number, error: unknown): boolean {
  return !isSessionChangedError(error) && failureCount < 1;
}
