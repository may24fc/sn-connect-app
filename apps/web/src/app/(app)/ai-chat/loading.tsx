import { PageTitle, Skeleton } from '@hr-portal/ui';

export default function AIChatLoading() {
  return (
    <div className="flex h-full min-h-0 flex-col gap-4" role="status" aria-label="Loading AI assistant" data-testid="ai-chat-loading">
      <div>
        <PageTitle>AI assistant</PageTitle>
        <p className="mt-1 text-sm text-muted-foreground">Loading your conversations...</p>
      </div>
      <div className="flex min-h-[28rem] flex-1 overflow-hidden rounded-xl border bg-card lg:min-h-0" aria-hidden="true">
        <div className="hidden w-64 shrink-0 space-y-3 border-r p-4 lg:block">
          <Skeleton className="h-5 w-28" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col justify-between p-4">
          <Skeleton className="h-8 w-44" />
          <Skeleton className="h-16 w-full" />
        </div>
      </div>
    </div>
  );
}
