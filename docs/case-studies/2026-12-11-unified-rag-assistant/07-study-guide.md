# 07 — Study guide

This guide covers the whole feature, PR1 to PR6. Each exercise names the file to read first and
uses synthetic material, so you can do it in a scratch project.

## Takeaways

1. **Put the security boundary where the data is read, not in the prompt.** Access levels,
   meeting-note eligibility and the kill switch are all decided before any text reaches the model.
   A rule written as a prompt instruction is a request; a rule in the retrieval call is a fact.
2. **Make the permission a value only one function can create.** `resolveRetrievalScope` returns a
   branded type, so a caller cannot invent `includeBsb: true` from facts it supplies. The type
   system carries the "who decided this" proof to the database call.
3. **Withdrawal has to reach every copy.** A revoked meeting note was also stored as chunks, as
   citations and as prose inside saved answers. Each copy got its own purge path (trigger, purge
   function, redaction on read), and the owner's rule, "unreadable at once, erased within 24 hours",
   was written as a contract with a test per path.
4. **Retrieval has two signals for a reason.** Vectors find meaning; full-text search finds names
   and ids. Reciprocal rank fusion (RRF) merges them without comparing their scores, which live on
   different scales.
5. **Validate what the model says on the server, after it says it.** Citations stream raw and are
   checked at the end; markers that point at nothing are removed. A streamed answer is a draft
   until `citations-final` arrives.
6. **Order the gates so a refusal costs nothing and reveals nothing.** Parse, auth, role, thread
   ownership, API key, rate limits. A foreign thread id gets the same `404` whatever the server's
   state, so probing cannot spend or read someone else's budget.
7. **A feature flag is a loan, not a fixture.** v2 shipped dark behind `UNIFIED_RAG_PIPELINE`, the
   client flipped it, and PR6 deleted both the old code and the flag. The cost of keeping v1 was
   real: it carried a model that shuts down on 2027-01-14 and two more attack surfaces.
8. **A deletion PR is a reference-tracing exercise.** Deleting four files made seven more things
   dead (span helpers, a request schema, a rate-limit budget, a flag). The search that finds them
   is "who imports this export now?", repeated until it returns nothing.
9. **Know what must survive.** The kill switch, the reader for old conversations and the Insights
   route all looked like candidates for deletion. Each stayed for a stated reason, and each reason
   is now in a comment or a test.
10. **Say what a deletion loses.** Continuing a pre-unified conversation stopped working. The route
    now answers `400` for it, and the client change that avoids it is named in the PR report.

## Glossary

| Term | Meaning |
| --- | --- |
| RAG | Retrieval-augmented generation: retrieve source text first, then have the model answer from it |
| Embedding | A vector of numbers that places text in a space where similar meanings are close |
| pgvector / HNSW | The Postgres vector type and an approximate nearest-neighbour index over it |
| Full-text search (FTS) | Postgres `tsvector` matching on words; good for exact names and ids |
| RRF (reciprocal rank fusion) | Merging ranked lists by summing `1 / (k + rank)` per list, with `k = 60` here |
| Hybrid retrieval | Using vector and full-text search together and fusing the results |
| Chunk | A bounded slice of a document (800 tokens, 50 overlap here) that is embedded and retrieved |
| Intent | The kind of question: lookup, summarize, catalog, compare, performance, chit-chat, out of scope |
| Map-reduce summary | Summarize sections separately (map), then summarize the summaries (reduce) |
| BSB | The Business Second Brain: approved meeting notes imported from Google Docs; admin-only here |
| Eligibility | The rule that decides whether a note may be used at all: tenant, approved, not revoked, publishable, current version |
| `content_revision` | A counter bumped when a note's content or eligibility changes; chunks and answers carry it |
| Branded type | A TypeScript type only one function can produce, so holding one proves that function ran |
| Kill switch | `AI_BSB_GENERATION_DISABLED=true`: removes meeting notes from every answer, no deploy of old code |
| SSE (server-sent events) | A one-way HTTP stream of `data: <json>` frames |
| Draft answer | Streamed text that is not final until `citations-final` has validated its markers |
| Citation marker | `[n]` in the answer text, pointing at source number n in the `sources` frame |
| Redaction notice | The fixed text shown in place of an answer whose notes are no longer eligible |
| RLS | Row-level security: Postgres policies that filter rows by the signed-in user |
| SECURITY DEFINER | A function that runs with its owner's rights; here granted to the service role only |
| Soak | Leaving old and new code side by side for a period before deleting the old; skipped for PR6 |
| Orphan (code) | An export nothing imports any more |

## Practice exercises

### 1. Fuse two ranked lists

Read `apps/web/src/lib/ai/rag/retrieve.ts` and the RRF part of `match_unified_chunks` (migration
`20261211000002`). Write a pure function that takes two ranked lists of ids and returns the fused
order, breaking ties by id so the result is deterministic. Test it with a list where the same id
is first in one list and absent from the other.

*Hint:* the score of an id is the sum of `1 / (60 + rank)` over the lists it appears in, with
rank starting at 1.

Illustrative (not from the repo):
```ts
export function fuse(lists: ReadonlyArray<ReadonlyArray<string>>, k = 60): Array<string> {
  const scores = new Map<string, number>();
  for (const list of lists) {
    list.forEach((id, index) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + index + 1));
    });
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([id]) => id);
}
```

Then answer: why is a weighted sum of cosine similarity and `ts_rank` a worse design?

### 2. Build a branded permission

Read `apps/web/src/lib/ai/rag/scope.ts`. In a scratch file, write a `Scope` type that cannot be
constructed outside its module, and a `search(scope)` function that accepts only that type.
Show with a failing `tsc` run that `search({ includeSecret: true })` does not compile.

*Hint:* a unique-symbol brand on the type, with the only value created by a function that reads
the facts itself.

Illustrative (not from the repo):
```ts
declare const brand: unique symbol;
export type Scope = Readonly<{ includeSecret: boolean }> & { readonly [brand]: true };

export function resolveScope(role: string | null): Scope {
  return Object.freeze({ includeSecret: role === 'admin' }) as Scope;
}
```

### 3. Write the withdrawal contract

A note can be revoked, edited, deleted or simply expire. For each of the four, list every place a
copy of the note's content lives (index, chunks, stored answers, citations) and the mechanism that
removes or hides it. Compare your table with the ADR's erasure contract in `adr.md`.

*Hint:* expiry is the odd one: nothing changes in the database at the deadline, so a read-time
check hides the answer at once and a scheduled sweep erases it later.

### 4. Validate citations

Read `apps/web/src/lib/ai/rag/citations.ts` and write `validateCitations(answer, sourceCount)`.
It keeps `[n]` for `1 <= n <= sourceCount`, removes every other marker (including `[0]`, `[12]`
when there are 3 sources) and returns the removed numbers. Add a case where a marker sits inside a
code fence: it must be left alone.

*Hint:* find the fences first, then scan only the text outside them.

### 5. Order the gates

Without reading the route, write a table of six gates (parse, auth, role, ownership, key, limits)
and, for each pair, say what would leak if they swapped. Then read the top of
`apps/web/src/app/api/ai/unified-chat/route.ts` and check the order against your table. Finally
write a test that sends a foreign thread id with the rate limiter mocked to throw: it must get
`404` and the limiter must never be called.

*Hint:* limits before ownership lets a caller spend another user's bucket by guessing their id.

### 6. Delete a feature properly

In a scratch repo, make `a.ts` import `b.ts`, which exports three helpers; only `a.ts` uses two of
them. Delete `a.ts`. Find the dead exports with a search for importers of each export, and decide
for each whether to delete it. Write down the one you keep and the comment that explains why.

*Hint:* a tool such as `knip` automates the search, but a reviewer still has to decide what must
survive. PR6's surviving candidates were a kill switch, a reader for stored v1 rows and a route
with another consumer.

### 7. Reason about a deliberate regression

PR6 made `POST /api/ai/unified-chat` answer `400` when a request carries `conversationId` and no `threadId` (with a `threadId` the field is ignored). Write
the paragraph for the PR report: who is affected, what they see, who fixes it and when, and why
failing visibly is better than routing to old code.

*Hint:* name the client file that sends the field, the owning PR and the user-visible workaround
(start a new conversation).

## Where to look next

- `docs/features/unified-rag-assistant/plan.md`: the decisions D1 to D20 and the acceptance
  criteria.
- `adr.md` in this folder: why each choice won, including the rejected ones.
- `docs/apps/web/api/ai.md`: the current route contract.
