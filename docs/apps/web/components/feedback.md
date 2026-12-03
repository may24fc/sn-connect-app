# Feedback Components Reference

> Audience: Developers

Error boundaries, query state screens, and empty states for consistent fallback UI across the app.

**Location:** `apps/web/src/components/feedback/`  
**Import:** `import { ErrorBoundary, QueryStateScreen, renderQueryState } from '@/components/feedback';`

For loading placeholders, use the `Skeleton` primitive from `@hr-portal/ui`.

---

## EmptyState

Page-level empty state display with icon, heading, and description. Import it from `@hr-portal/ui` (also re-exported by `@/components/data-display`).

```tsx
<EmptyState
  title="No tasks assigned"
  description="You don't have any tasks yet."
/>
```

---

*Last updated: 2026-02-27*
