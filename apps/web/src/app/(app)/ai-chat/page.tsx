import { Skeleton } from '@hr-portal/ui';
import { Suspense } from 'react';
import { UnifiedAIChat } from './UnifiedAIChat';

export default function AIChatPage() {
  return (
    <Suspense fallback={<Skeleton className="h-[70dvh] w-full" />}>
      <UnifiedAIChat />
    </Suspense>
  );
}
