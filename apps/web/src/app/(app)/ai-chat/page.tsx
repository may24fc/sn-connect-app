import { Suspense } from 'react';
import { AIChatSkeleton } from './AIChatSkeleton';
import { UnifiedAIChat } from './UnifiedAIChat';

export default function AIChatPage() {
  return (
    <Suspense fallback={<AIChatSkeleton />}>
      <UnifiedAIChat />
    </Suspense>
  );
}
