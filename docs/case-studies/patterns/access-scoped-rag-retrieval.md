# Access-scoped retrieval and grounded citations in RAG

Apply access control when retrieving chunks, not in the prompt, and cite the chunks each answer came from.

## What it is

Retrieval-augmented generation (RAG) answers a question in two steps: a **retriever** finds the stored text chunks most similar to the question (usually by vector similarity), and a model writes an answer using those chunks as context. Anything placed in the context can appear in the answer. Access-scoped retrieval means the retriever returns only chunks the asking user may read, so restricted text never reaches the model. **Grounded citations** means the answer is built only from the retrieved chunks and names them, so a user or auditor can see which documents it came from.

## Why it matters

Telling the model "do not reveal admin-only documents" is not access control. Prompt instructions can be overridden by the question itself (prompt injection) or simply ignored, and the model cannot know the user's role anyway. If a restricted chunk is retrieved, assume it can leak. Citations are the other half: without them nobody can tell whether an answer came from an approved source or was invented.

Where the scope is enforced matters too. A filter passed as a parameter by the caller holds only as long as untrusted callers cannot call the retriever directly. Enforcing the scope inside the vector store (RLS on the chunk table, or separate indexes per audience) holds regardless of caller.

## When not to use it

A single-audience corpus where every user may read every document.

## How we apply it in this codebase

- Derive the allowed scope on the server from the user's role, never from the request. The AI routes do this with `getAllowedKnowledgeAccessLevels` in `apps/web/src/app/api/ai/_lib.ts`, which [fails closed](fail-closed-defaults.md) for unknown roles.
- Retrieval runs through a database function called only by the server ([least-privilege function grants](least-privilege-function-grants.md)), behind the route's own check ([Service role only behind explicit authorization](service-role-behind-explicit-authorization.md)).
- Apply the same rule to the chunk and source tables with RLS ([Defense in depth](defense-in-depth-authorization.md)), so direct PostgREST reads match what retrieval returns.
- Build citations from the retrieved rows, not from the model's text, and require answers to come only from the provided context.
- Anything derived from retrieved context (cached answers, traces) inherits its scope; see [Scope the semantic cache like the data it caches](scope-semantic-cache-by-access.md) and [Counts-only logging and trace hygiene](counts-only-logging-and-trace-hygiene.md).

## Seen in

- [AI knowledge access hardening, pattern 10](../2026-12-10-ai-knowledge-access-hardening/04-patterns.md#10-ai-access-scoped-retrieval-and-grounded-citations-in-rag): retrieval filters by the caller-supplied access levels, which holds because the function became server-only; moving the scope into the database remains an option.

## References

- OWASP LLM08:2025 Vector and Embedding Weaknesses: https://genai.owasp.org/llmrisk/llm082025-vector-and-embedding-weaknesses/
- Supabase, RAG with permissions: https://supabase.com/docs/guides/ai/rag-with-permissions
