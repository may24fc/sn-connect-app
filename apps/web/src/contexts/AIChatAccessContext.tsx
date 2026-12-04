'use client';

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
