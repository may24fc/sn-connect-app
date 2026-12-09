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

For `sn-connect-app`, start with `packages/ui/src/index.ts`, `packages/ui/src/primitives/`, and nearby screens in `apps/web` or `apps/www`. The user specifically prefers existing Control Hub components over new primitive UI markup.
