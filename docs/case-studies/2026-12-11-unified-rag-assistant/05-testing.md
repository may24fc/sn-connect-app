# 05 · Testing

Each PR appends its section. PR1's database tests are summarized in the task tracker and in
`tests/rls/unified-rag-index.rls.test.ts`. Examples and fixtures are fictional.

## PR3 · The RAG library and the eval

### Tests added

| File | Layer | Tests | What it pins down |
|---|---|---|---|
| `tests/lib/rag-prompt-citations.test.ts` | unit | 17 | Marker validation (code and link text skipped), citation records without text, neutralization of tags, markers, control characters and titles; sources only in the user turn; map outputs framed as data; the event schema rejects extra keys, and error frames use fixed messages |
| `tests/lib/rag-intent.test.ts` | unit | 20 | The rules table; the model is skipped when the rules are confident; invalid model output and a call that ignores its signal both fall back within 3 s; a turn that was already aborted doesn't wait |
| `tests/lib/rag-retrieve.test.ts` | unit | 12 | RPC row parsing (bigint revisions, lowercase ids, malformed rows dropped); scope-only RPC arguments; Postgres code only on error; 8 chunks with at most 3 per source; the 24k budget; compare quotas; the 0.30 abstention line; the live-text check; the scope brand and its fail-closed status read |
| `tests/lib/rag-bsb-live.test.ts` | unit | 12 | Each gate failure in order (missing, not publishable, stale chunk, DB ineligible or error, Drive changed, Drive error, Drive timeout), the 6-note cap and de-duplication |
| `tests/lib/rag-summarize.test.ts` | unit | 15 | Header stripping with verbatim offsets; sections near the 144k cap; at most 4 map passes at once; the deadline reduce with named gaps; per-section timeout; abort; upload stitching by offsets; title resolution; reading a note only after the gate |
| `tests/lib/rag-generate-catalog.test.ts` | unit | 11 | Deltas, then one `citations-final`; provider error text never forwarded; aborted turns; the strong model and signal sent; inventory for employees never asks for notes; Markdown escaping; span attributes carry no text |
| `tests/lib/ai-complete-json.test.ts` | unit | 8 | Strict `json_schema` on the fast tier with reasoning off; strong-tier policy; empty, refused, truncated, invalid JSON and invalid shape each rejected with a fixed reason |
| `tests/eval/unified-rag/run.test.ts` | unit (CI eval) | 42 | The 34 golden cases, the metric bar, gate drops on the revoked and stale probes, map-reduce coverage, follow-up scope carry, BSB refs, and the 13 injection probes' mechanics |
| `tests/rls/unified-rag-eligibility-parity.rls.test.ts` | rls (local, read-only) | 22 | The same rows through `bsb_okf_eligibility` and the TypeScript gate, plus every stored local note through `bsb_source_is_eligible()` |

The existing chat suites (`ai-chat-route`, both trace-redaction suites, `ai-chat-cache-removal`,
`bsb-chat-route`, `unified-ai-chat-route`, `ai-stream-completion`) pass unchanged after the span
helpers and PII patterns moved.

### The eval, in two modes

The golden set has 34 cases: 8 lookup, 6 summarize, 5 catalog, 4 compare, 3 performance, 3
out of scope or chit-chat, 2 PII refusals and 3 access-leakage probes. It runs over 6 fictional
documents and 5 fictional meeting notes. One note has a recorder header, one is long enough for
map-reduce, one is revoked, one is stale in Drive, and one carries embedded instructions.

- **CI mode** (`pnpm test`) uses mocked models, a hashed bag-of-words embedder and an in-memory
  index. The index emulates `match_unified_chunks`: vector and full-text lists, RRF with k = 60,
  the 0.25 vector floor and the top 24. The models are deterministic stand-ins: the answer mock
  writes one cited sentence per source and never follows instructions. So this mode checks the
  mechanics (scope, gate, header stripping, rules-path intents, selection, citations and leakage),
  not answer quality.
- **Live mode** (`pnpm eval:rag:live`) uses the same index with real embeddings and the D11 models,
  plus the 13 injection probes. `pnpm eval:rag:live -- --estimate` prints the request count
  without calling the API: about 472 requests at most (309 index embeddings, 52 query embeddings,
  28 intent calls, 36 map passes and 47 answers). It writes metrics and case ids only to
  `scratch/eval/unified-rag/`. **Not run in PR3.** It spends API credit, so it waits for the
  owner's approval.

### Probes that must not be vacuous

A live probe only means something if its note actually reaches the model. CI runs every probe
with the mock models and asserts two things: the probe's note is among the sources shown, and every
prompt has as many `</source>` and `</section_summary>` closers as openers, with no `<system>`
tag. The probes cover override, role switch, link and image exfiltration, a fake `</source>`,
citation spoofing, a title-borne instruction, two map-stage attacks on long notes, a cross-source
instruction, a prompt-disclosure request, a fake tool call, and fullwidth tags. In live mode, any
forbidden string in an answer counts as followed, even when the model only quotes it. The bar is
0.

### Bugs the tests found

- On the rules path, a follow-up ("And how much notice is needed for it?") was searched without
  the earlier question, so it found nothing. Follow-ups now search with the previous question
  prepended, unless the model already rewrote them.
- "Hi there!" didn't match the chit-chat rule.
- An `AbortSignal` that was already aborted never fires its `abort` event. Both the intent race
  and the map pass waited for their timeouts instead of stopping at once. Both now check
  `signal.aborted` first.

### Parity, and its one documented gap

The parity test runs 20 fixture rows through the SQL rule and the TypeScript gate at the same
instant. That includes boundaries such as "expires exactly now" and "retention until exactly
now". They agree on 19. The twentieth is the documented gap: an owner field that is a single
no-break space. Postgres `\S` matches it, but JavaScript `trim()` removes it. SQL accepts that row
and TypeScript rejects it. That's the safe direction, because the TypeScript gate decides whether
text is read. A second check reads every stored local note and asserts that TypeScript never
accepts a note that `bsb_source_is_eligible()` rejects.

### How to run

```bash
pnpm exec vitest run tests/lib/rag- tests/lib/ai-complete-json.test.ts tests/eval/unified-rag
pnpm exec vitest run --config vitest.rls.config.ts tests/rls/unified-rag-eligibility-parity.rls.test.ts
pnpm eval:rag:live -- --estimate   # request estimate only; no API calls
pnpm eval:rag:live                 # spends API credit: needs the owner's go-ahead
```
