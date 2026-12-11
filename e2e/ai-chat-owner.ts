/**
 * The conversation list and message reads return `ownerId`, the user the server authenticated for
 * the request; the page drops an answer whose owner is not the signed-in user. Mocked routes must
 * therefore answer as the mock user these specs sign in with (`id: 'admin-user'`).
 */
export const OWNER_ID = 'admin-user';

export function owned<T extends object>(body: T): T & { ownerId: string } {
  return { ...body, ownerId: OWNER_ID };
}
