---
name: reuse-existing-ui
description: Before changing application UI, find and reuse existing components and screen patterns instead of rebuilding controls with raw HTML or ad hoc styling.
---

# Reuse Existing UI

Apply this skill before implementing or materially editing any rendered application UI.

1. Inspect the target screen and one or two comparable screens. Search the repository's UI package exports, local components, and established form or table patterns for the controls the change needs.
2. Use an existing component when it provides the needed behavior and semantics. Preserve its intended variants, accessibility contract, and styling conventions. Compose existing components before adding a new shared component.
3. Avoid replacing an available Button, Input, Textarea, Select, Table, dialog, status, or other established control with a raw element plus custom classes. Use native elements when no suitable component exists or when native semantics are the better fit; briefly note the reason in the change summary.
4. If a needed component is missing, decide whether a small reusable addition fits the design system. Keep feature-specific structure local when reuse is unlikely.
5. Inspect the changed screen in the browser at the relevant viewport and interaction state, following the repository's UI verification rules. Correct visible mismatches or layout conflicts before marking the change done.

For `sn-connect-app`, start with `packages/ui/src/index.ts`, `packages/ui/src/primitives/`, and nearby screens in `apps/web` or `apps/www`. The user specifically prefers existing Control Hub components over new primitive UI markup, and has had to repeat this, so treat the table below as required, not advisory.

## Control Hub standards (`apps/web`)

Use these. They come from the UI consistency audit (`docs/features/ui-consistency-audit/task-tracker.md`, "Standards now in code").

| Need | Use | Source |
|---|---|---|
| Buttons and header actions | `Button` (35px default size; Cancel is `variant="outline"`) | `packages/ui/src/primitives/button.tsx` |
| Text fields | `Input`, `Textarea`, `PasswordInput`, `Label` | `packages/ui/src/primitives/` |
| Dropdowns in forms | `Select` (Radix); no empty-string items, use `SelectValue placeholder` | `packages/ui/src/primitives/select.tsx` |
| Checkbox / switch | `Checkbox`, `Switch` | `packages/ui/src/primitives/` |
| File upload | `FileDropZone` | `packages/ui/src/primitives/file-drop-zone.tsx` |
| Search box | `FilterSearchInput` | `apps/web/src/components/data-display/FilterControls.tsx` |
| Filter dropdowns and date filters | `FilterSelect` (single), `MultiSelectFilter` (multi), `FilterDateInput`, `ClearFiltersButton` | `FilterControls.tsx`, `packages/ui/src/components/MultiSelectFilter.tsx` |
| Tabs and view toggles | `Tabs` pill classes; `ToggleGroup` (`segmented`, or `choice` for in-form pickers) | `packages/ui/src/primitives/tabs-classes.ts`, `packages/ui/src/components/ToggleGroup.tsx` |
| Table header | `tableHeaderClassName` + `tableHeadTextClassName`; sortable columns use `SortableTableHead` | `packages/ui/src/primitives/table-classes.ts`, `apps/web/src/components/data-display/SortableTableHead.tsx` |
| Row actions | `RowActionsTrigger` in a `DropdownMenu`; Actions column right-aligned | `packages/ui/src/components/RowActionsTrigger.tsx` |
| Pagination | `PaginationBar`; `UrlPaginationBar` on server pages | `apps/web/src/components/data-display/` |
| Page title | `PageTitle` / `PageHeader` (section eyebrow + one h1 size) | `packages/ui/src/layout/` |
| Dialogs and side panels | `Dialog`, `SlidePanel` | `packages/ui/src/primitives/` |
| Empty states | `EmptyState` | `packages/ui/src/components/empty-state.tsx` |

## Enforced in CI

`pnpm ui:guard` (CI "Code Quality") fails when a change adds a raw `<button>`, `<input>`, `<select>`, or `<textarea>` in `apps/web`. `<input type="hidden">` is allowed. Files that predate the guard are listed with their counts in `scripts/ui/raw-controls-baseline.json`. A file may not go over its count, and you must lower the count when you convert controls. Never raise a count or add a file to the baseline. When a native element really is the better fit, put a JSX comment `ui-guard-allow: <reason>` on the line above it and repeat the reason in the change summary. `pnpm precheck` runs it with the other pre-push checks.
