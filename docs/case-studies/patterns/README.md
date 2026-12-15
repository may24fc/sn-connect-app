# Engineering pattern catalog

Recurring engineering patterns from SN Connect case studies, each explained once, in depth.

## How the catalog and the case studies relate

Each case study in `docs/case-studies/<date>-<slug>/` has a `04-patterns.md` file. Every pattern there has two parts:

- **In general** links to a page in this catalog. The catalog page is the single explanation of the pattern: what it is, why it matters, when not to use it, how this codebase applies it (rules, shared helpers, tests), and official references.
- **In this feature** stays in the study. It says where the pattern lives in that feature's code, why it fits there, and what broke or would break without it.

So read a catalog page to learn the pattern, and follow its **Seen in** links to see it applied. When a new study uses a pattern already listed here, link to the page and add the study to its **Seen in** list rather than explaining the pattern again. Add a new page only for a pattern no page covers.

## Patterns

### Security and access

| Pattern | Summary |
|---|---|
| [Least-privilege function grants](least-privilege-function-grants.md) | Grant EXECUTE on a database function only to the roles that call it. |
| [Pin `search_path` on SECURITY DEFINER functions](pin-search-path-on-security-definer-functions.md) | Fix a privileged function's schema lookup so callers cannot redirect its names. |
| [Defense in depth: enforce access in the database and the app](defense-in-depth-authorization.md) | Encode the same authorization rule in RLS and in the route. |
| [Fail-closed defaults](fail-closed-defaults.md) | Allow-list what grants access; missing or unknown values are denied. |
| [Service role only behind explicit authorization](service-role-behind-explicit-authorization.md) | Use the RLS-bypassing client only after a tested server-side role or grant check. |
| [Server-only storage bucket](server-only-storage-bucket.md) | No client storage policies; every read and write goes through the server. |
| [Staged upload with issued keys](staged-upload-with-issued-keys.md) | Upload directly to storage; the API accepts only keys it issued. |
| [Per-user rate limits on costly routes](per-user-rate-limits.md) | Per-user token buckets, `429` with `Retry-After`, a deliberate fail-open or fail-closed choice. |
| [One bounded parser that both validates and extracts](single-bounded-parser.md) | No preflight in front of a different parser; bound allocations while reading. |
| [Counts-only logging and trace hygiene](counts-only-logging-and-trace-hygiene.md) | Log actions, counts and codes; never content, PII or raw model traces by default. |

### Data integrity

| Pattern | Summary |
|---|---|
| [Schema-first validation at every boundary](schema-first-validation.md) | One runtime schema per input, parsed before any logic, shared by client and server. |
| [Idempotent commit with a client-generated key](idempotent-commit-with-client-key.md) | Same key on every retry; a unique index makes the retry return the earlier result. |
| [Preview before commit, re-checked at commit](preview-then-commit.md) | Read-only preview for review, then a commit that re-validates and reports per item. |
| [Compare-and-set update](compare-and-set-update.md) | Update only if the field still holds the value you read. |
| [Lock, then re-check under the lock](lock-then-recheck.md) | Lock rows in a fixed order, re-test the condition, then act. |
| [Serialise every writer with a row-trigger lock](serialise-every-writer-with-a-row-trigger-lock.md) | A `BEFORE` row trigger takes the same advisory lock as the function, so direct writers queue too. |
| [Keyset paging for stable reads](keyset-paging-for-stable-reads.md) | Page by `id > last id seen`, not an offset, so a change between pages cannot skip a row. |
| [Use-time gate as the last await before use](use-time-gate-last-await.md) | Final check after every await, over exactly what will be used, then use it at once; one SQL statement. |
| [Bounded, resumable, idempotent cleanup job](bounded-resumable-cleanup-job.md) | Delete only what is certainly yours, capped per run, resuming from a trusted cursor. |
| [Soft validation versus hard validation](soft-vs-hard-validation.md) | Block on certain problems; flag possible false positives and let the user approve them. |

### AI engineering

| Pattern | Summary |
|---|---|
| [Access-scoped retrieval and grounded citations in RAG](access-scoped-rag-retrieval.md) | Filter chunks by the user's access at retrieval time and cite the sources used. |
| [Scope the semantic cache like the data it caches](scope-semantic-cache-by-access.md) | Key cached answers by access scope and user, or they leak across users. |
| [Structured output from a model, treated as untrusted](untrusted-structured-llm-output.md) | JSON-schema output, then validate, clamp and review it like any untrusted input. |

### Testing

| Pattern | Summary |
|---|---|
| [Red-green security tests](red-green-security-tests.md) | Watch a security test fail on the old code before trusting it on the fix. |
| [Pinned clocks and injected time in tests](pinned-clocks-in-tests.md) | Freeze or inject time so date rules are tested at their boundaries. |

### Delivery process

| Pattern | Summary |
|---|---|
| [Split PRs by risk class](split-prs-by-risk-class.md) | One risk class or attack surface per PR when splitting saves review time. |
| [Security review as a separate agent lane](independent-security-review.md) | An unanchored reviewer, an explicit base, and findings checked against current `main`. |
| [Fail fast on production DDL locks](fail-fast-ddl-locks.md) | `SET LOCAL lock_timeout` so a blocked migration aborts instead of stalling the app. |
