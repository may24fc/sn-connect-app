'use client';

import { useAuth } from '@/contexts/AuthContext';
import { type ReactNode, createContext, useContext } from 'react';

const AIChatAccessContext = createContext(true);

export function AIChatAccessProvider({
  superAdminOnly,
  children,
}: { superAdminOnly: boolean; children: ReactNode }) {
  return (
    <AIChatAccessContext.Provider value={superAdminOnly}>{children}</AIChatAccessContext.Provider>
  );
}

export function useAIChatSuperAdminOnly(): boolean {
  return useContext(AIChatAccessContext);
}

/** The one gate for opening the AI assistant; the chat page and links to it both use it. */
export function useCanUseAIChat(): boolean {
  const { user } = useAuth();
  const superAdminOnly = useAIChatSuperAdminOnly();
  return Boolean(user && (!superAdminOnly || user.role === 'super_admin'));
}
