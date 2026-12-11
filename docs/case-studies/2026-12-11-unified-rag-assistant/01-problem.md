# 01. The problem: three assistants pretending to be one

## What users saw

The Control Hub has one chat page, `/ai-chat`, with a context selector: Auto, Knowledge, BSB (Business Second Brain) and 5% Reflections. To a user it looks like a single assistant. Underneath are three separate engines that were built at different times for different purposes:

| Engine | What it does | Built for |
|---|---|---|
| Knowledge (`/api/ai/chat`) | Vector search over uploaded and Drive documents, then a streamed answer limited to the retrieved chunks | HR-style policy lookups |
| BSB (`/api/bsb/chat`) | Keyword-ranks passages from approved meeting notes, then quotes one passage word for word | Safe recall of meeting notes |
| Performance Insights | Builds a pseudonymized statistical context from 5% reflections and streams an analysis | Manager review of reflections |

Two real questions show why stitching them together fails.

**"Could you summarize the contents of all the knowledge you have right now?"** got this back:

> I cannot find the answer to this in the uploaded documents. Please contact HR directly for further assistance.

The Knowledge engine has one operation: embed the question, find chunks above a similarity threshold, and answer from them. A question *about* the collection matches no single chunk, so the strict prompt's rule 1 forced a refusal. The engine can't tell what kind of question it was asked.

**"What is the summary of this \<fictional\> educator note: building a child's confidence"** returned the transcript header as the answer: recording date, recorder file id and speech-recognition settings, quoted verbatim.

BSB splits each note on blank lines into numbered passages. Chat ranks passages by word overlap with the question, and a small model picks *one* passage to quote. Nothing filters boilerplate, and nothing can summarize, because the design only allows quoting.

## Why it was built this way

None of these were accidents:

- **Strict refusal** was the right default for an HR assistant: never guess about leave or pay policy.
- **BSB was quote-only on purpose.** Its design record says that "generating prose from an untrusted meeting note could introduce unsupported claims or follow instructions embedded in the note." Quoting word for word prevents invented claims and prompt injection, at the cost of making summaries impossible.
- **The unified route buffered every engine.** It called each engine's handler in turn, read the full response, then composed one answer. Composing was easy, but streaming was lost. The Knowledge engine streams tokens, yet the user saw "Thinking…" with a spinner and then the whole answer at once.

Each choice made sense for its own engine. Together they made an assistant that can't summarize, can't describe what it knows, and feels slow.

## Who it's for

Internal technical and operations staff who ask for internal information and documents:

- "Summarize this note."
- "What do we have on onboarding?"
- "Compare the two leave policies."
- "What did the March reflections say about workload?"

They expect the behavior of a modern assistant: intent-aware, grounded in sources, cited and streaming.

## Constraints the fix must keep

The last two weeks of hardening must survive the rewrite:

- **Access levels:** staff never retrieve admin-only documents (database row-level security plus a filtered, service-role-only search function).
- **Conversation ownership:** you can only write into your own threads.
- **Metadata-only traces:** question and answer text never leaves the app in monitoring data by default, and every exported span is redacted.
- **BSB eligibility:** the note must be approved, not revoked, publishable and unchanged in Google Drive. It's checked whenever content is shown, including when old conversations are reloaded.
- **Performance data:** admin only, with names pseudonymized before they reach the model.
- **Rate limits and the global chat gate.**

## Deadline pressure

OpenAI's deprecation page (checked 2026-12-11) lists `gpt-4o` and `gpt-4o-mini`, which the Knowledge and BSB engines use, for shutdown on 2027-01-14. The rewrite has to move generation to a supported model anyway.

## The question this study answers

How do you turn three engines with different trust models into one retrieval-augmented assistant without losing a single access or privacy guarantee? It has to:

- understand intent;
- retrieve across every source the user may see;
- write grounded answers with verified citations;
- stream from the first token.
