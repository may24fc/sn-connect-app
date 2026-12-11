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
| Confirming a delete, discard, reject or publish (never `window.confirm`) | `ConfirmActionDialog`: description carries the question, a named `confirmLabel` (Delete, Discard, Replace, Reject, Publish), `isPending` while a request runs; `confirmVariant="default"` for neutral actions | `apps/web/src/components/ConfirmActionDialog.tsx` |
| Empty states | `EmptyState` | `packages/ui/src/components/empty-state.tsx` |
| Soft validation (a value that may be a false positive) | Flag it, don't block: inline `Button` toggle (`variant="outline"`, `size="sm"`, `aria-pressed`) to approve; unapproved values are dropped or defaulted; the primary action stays enabled and asks for confirmation with a summary; hard problems still disable it, and the footer always says why (reason + `Show` link button). See "Soft validation" below | `apps/web/src/components/uhp/import/` (`UhpImportReviewGrid`, `UhpImportFooter`, `UhpImportEmailConfirmDialog`), rules in `apps/web/src/lib/uhp-import-client.ts` |

## Enforced in CI

`pnpm ui:guard` (CI "Code Quality") parses the files with TypeScript and fails when a change adds, in `apps/web/src` or `packages/ui/src/components` (not `packages/ui/src/primitives`, which wrap the raw elements): (1) a raw `<button>`, `<input>`, `<select>`, or `<textarea>` (`<input type="hidden">` is allowed); (2) a browser-native dialog, `window.confirm(`, `window.alert(`, `window.prompt(` or the bare `confirm(`, `alert(`, `prompt(`: use `ConfirmActionDialog` (`apps/web/src/components/ConfirmActionDialog.tsx`; pass `confirmVariant="default"` for a neutral action such as Publish), `Dialog`, or a toast; (3) a raw `<details>`: use the shared disclosure components. Files that predate each rule are listed with their counts, one section per rule, in `scripts/ui/raw-controls-baseline.json`. A file may not go over its count, and you must lower the count when you convert elements. Never raise a count or add a file to the baseline (the sections were seeded once, when each rule was introduced): the guard compares the baseline with the one at the merge base with the base `pnpm precheck` selects (`UI_GUARD_BASE_REF`; `origin/main` when run directly) and fails on any increase, even after `--write-baseline`. In CI it also fails when that base cannot be read. When a native element really is the better fit, put a comment `ui-guard-allow: <reason>` on the line above it (a JSX comment in markup) and repeat the reason in the change summary. `pnpm precheck` runs it with the other pre-push checks.

## Soft validation

Use this when a client-side check can reject values that are actually fine (an unusual email, a name with odd punctuation, OCR or CSV text a person can judge better than a regex). Reference implementation: the UHP contact import dialog (`apps/web/src/components/uhp/UhpContactImportDialog.tsx` and `apps/web/src/components/uhp/import/`), with its pure rules in `apps/web/src/lib/uhp-import-client.ts` (`uhpImportEmailState`, `summarizeUhpImportAttention`, `uhpImportFooterReason`).

1. **Flag, don't block.** A value that may be a false positive gets a warning note (amber, existing note text) and never counts as a blocking problem. Keep blocking problems and warnings as two separate functions so the rule is unit tested.
2. **Approve inline.** Put an `outline` / `sm` `Button` with `aria-pressed` beside the value ("Keep this email"). Editing the value resets the approval, so it always refers to the text the user looked at.
3. **Unapproved values are dropped or defaulted.** On save the flagged value is not sent (the row is saved without it); an approved value is sent with an explicit flag (`emailApproved`), and the server applies a relaxed but bounded check to it. The client never sends a value the server would reject.
4. **The primary action stays enabled and confirms.** While warnings remain, it opens a confirmation dialog (Cancel / primary action, not styled as destructive) with a summary: how many will be saved without the value and how many approved ones will be saved as typed. Cancel changes nothing.
5. **Hard problems still disable the action, and the footer always says why.** Beside the counts show a short reason ("1 row needs attention: Add a name", or "2 emails need a look" for warnings) with a `Show` link button that scrolls to and focuses the first row concerned.
