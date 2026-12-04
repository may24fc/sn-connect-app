import { getAuthedSupabase } from '@/app/api/ai/_lib';
import { isAiChatRoleAllowed } from '@/lib/ai/chat-access';
import { Skeleton } from '@hr-portal/ui';
import { redirect } from 'next/navigation';
import { Suspense } from 'react';
import { UnifiedAIChat } from './UnifiedAIChat';

export default async function AIChatPage() {
  const useMockAuth =
    process.env.NEXT_PUBLIC_ENABLE_MOCK_AUTH === 'true' && process.env.NODE_ENV !== 'production';
  if (!useMockAuth) {
    const auth = await getAuthedSupabase();
    if (!auth.user) redirect('/login');
    if (!isAiChatRoleAllowed(auth.role)) {
      return (
        <div role="alert" className="rounded-lg border p-6 text-sm">
          AI chat is available to super-admins only.
        </div>
      );
    }
  }
  return (
    <Suspense fallback={<Skeleton className="h-[70dvh] w-full" />}>
      <UnifiedAIChat />
    </Suspense>
  );
}
