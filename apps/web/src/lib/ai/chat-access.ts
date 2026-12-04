/** Temporary release gate. Only an explicit `false` restores the legacy role rules. */
export function isAiChatRoleAllowed(role: string | null): boolean {
  return process.env.AI_CHAT_SUPER_ADMIN_ONLY === 'false' || role === 'super_admin';
}
