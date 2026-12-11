import { Skeleton } from '@hr-portal/ui';

/** Full-height two-column placeholder that matches the chat card, so loading causes no layout shift. */
export function AIChatSkeleton() {
  return (
    <div
      className="flex h-full min-h-0 flex-col"
      // biome-ignore lint/a11y/useSemanticElements: a block-level loading region; <output> is for calculation results
      role="status"
      aria-label="Loading AI assistant"
      data-testid="ai-chat-loading"
    >
      <div
        className="flex min-h-0 flex-1 overflow-hidden rounded-xl border bg-card"
        aria-hidden="true"
      >
        <div className="hidden w-64 shrink-0 flex-col border-r bg-background lg:flex">
          <div className="border-b p-3">
            <Skeleton className="h-9 w-full" />
          </div>
          <div className="min-h-0 flex-1 space-y-2 p-3">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
          </div>
          <div className="border-t p-3">
            <Skeleton className="h-9 w-full" />
          </div>
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="border-b px-3 py-3 sm:px-5">
            <Skeleton className="h-8 w-44" />
          </div>
          <div className="min-h-0 flex-1 space-y-5 px-4 py-5 sm:px-8">
            <Skeleton className="ml-auto h-12 w-2/3" />
            <Skeleton className="h-24 w-full" />
          </div>
          <div className="border-t p-3 sm:p-4">
            <Skeleton className="h-12 w-full" />
          </div>
        </div>
      </div>
    </div>
  );
}
