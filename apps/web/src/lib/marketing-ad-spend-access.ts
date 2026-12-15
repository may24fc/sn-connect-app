/**
 * Message shown when a user lacks submit access for one or more Ad Spend platforms.
 * Shared by the API routes and the dashboard so both say the same thing.
 */
export function adSpendNoSubmitAccessMessage(platformNames: ReadonlyArray<string>): string {
  const names = [...new Set(platformNames)];
  const label =
    names.length <= 1
      ? (names[0] ?? 'these')
      : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
  return `You don't have access to add ${label} entries. Ask an admin to grant access.`;
}
