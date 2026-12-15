# Schema-first validation at every boundary

Define each input's shape once as a runtime schema, and parse untrusted data through it before any logic runs.

## What it is

TypeScript types disappear at runtime, so they cannot check a request body, a file, a model's output or a value read back from storage. A runtime schema library such as Zod checks the actual value and returns either typed data or a list of errors. "Schema-first" means the schema is the single definition: the TypeScript type is derived from it (`z.infer`), defaults live in it, and cross-field rules go in a refinement step (`superRefine`) rather than in scattered `if` statements later.

A **boundary** is any place data enters code that did not produce it: an HTTP body, path or query parameter, an uploaded file, a model response, a cursor or config file read back from storage.

## Why it matters

Without a parse at the boundary, every later line has to defend itself against malformed input, and the one that forgets becomes the bug. With a shared schema, the browser and the server agree on what is valid: a row the form accepts cannot fail the whole request with a 400. Defaults defined in the schema apply to every caller, not just the one UI that remembered them.

## When not to use it

Purely internal calls between trusted modules in the same process, where TypeScript already guarantees the shape and a runtime parse only adds cost.

## How we apply it in this codebase

- `CLAUDE.md` "Engineering Rules": validate every API input with Zod. TypeScript is strict; use `unknown` with type guards, never `any`.
- Domain schemas live in `apps/web/src/lib/schemas/<domain>.schema.ts`; reuse and extend them rather than redefining shapes in a route. Schema tests are under `tests/schemas/`.
- New routes use `withRoute` (`apps/web/src/lib/api/route.ts`), which validates `params`, `query` and `body` and returns a standard 400. Routes not yet migrated reject non-object bodies with `isJsonObject` (`apps/web/src/lib/api/request-body.ts`). See `docs/apps/web/api/README.md` "Route Handler Wrapper".
- In the browser, validate with the same schema (or its `.shape` fields) the server uses, so client and server cannot disagree.
- Parse values read back from storage or a previous run too; on failure, fall back to a safe default rather than trusting the stored value.
- The repo pins Zod 3 (`^3.24.1`); `zod.dev` documents v4, so check that an API exists in v3 before relying on it.

## Seen in

- [UHP outreach contact import, pattern 2](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#2-schema-first-validation-at-every-boundary): one schema module covers the check and commit bodies, the path parameter, the staging scope and the sweep's cursor file; the import grid reuses the commit schema's field shapes.
- [Unified access manager, pattern 9](../2026-12-15-unified-access-manager/04-patterns.md#9-schema-first-validation-at-every-boundary): a strict Zod schema at the route and the same shape rules inside the RPC, which is also reachable through `/rpc/`; the RPC's reply is parsed too.

## References

- Zod, schema API: https://zod.dev/api
- OWASP Input Validation Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Input_Validation_Cheat_Sheet.html
