# Description

<!-- Provide a clear and concise description of the changes -->

## Type of Change

- [ ] feat: New feature
- [ ] fix: Bug fix
- [ ] docs: Documentation update
- [ ] style: Code style/formatting
- [ ] refactor: Code refactoring
- [ ] test: Test additions/updates
- [ ] chore: Build/tooling changes

## Changes Made

<!-- List the key changes in bullet points -->

## Testing

- [ ] Unit tests pass (`pnpm exec vitest run`)
- [ ] Type checking passes (`pnpm typecheck`)
- [ ] New files pass Biome (`pnpm exec biome ci <new files>`); no new errors added to modified files
- [ ] Affected validation identified (`pnpm e2e:affected`)
- [ ] UI specs pass with mock auth (`pnpm test:e2e:smoke` and affected specs) — UI-only evidence
- [ ] Real-stack specs pass (`pnpm test:e2e:integration`) — required for API, auth, or database changes
- [ ] RLS tests pass (`pnpm test:rls`) — required for migrations or policy changes
- [ ] Manual testing completed

## Validation

<!--
Required. One row per command actually run, with its exact result (for example "3 passed",
"1 failed", "2 skipped"). A skipped test is not a pass. Mark each browser check as
`ui-mocked` (mock auth + page.route stubs) or `real-stack` (real auth + local Supabase).
State what was NOT run and why.
-->

| Command | Layer | Result |
| --- | --- | --- |
|  |  |  |

Not run (and why):

Playwright report / trace: <!-- link the CI artifact or attach screenshots from test-results/ -->

## Related Issues

<!-- Link any related issues: Closes #123, Relates to #456 -->

## Screenshots/Videos

<!-- If applicable, add screenshots or videos demonstrating the changes -->

## Checklist

- [ ] Code follows project style guidelines
- [ ] Self-review completed
- [ ] Comments added for complex logic
- [ ] Documentation updated (if needed)
- [ ] No breaking changes (or documented)
- [ ] RLS policies reviewed and covered by `tests/rls` (if database changes)
- [ ] Audit logging added (if sensitive operations)
