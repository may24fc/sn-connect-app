# ADR · AI chat trace redaction

Architecture decision records for `fix/ai-chat-trace-redaction`.

| Date | Decision | Options | Choice | Rationale | Consequences |
|---|---|---|---|---|---|
| 2026-12-10 | What chat spans record by default | Full content; metadata only | Metadata only | Questions, restricted chunk text and answers would otherwise leave for a store outside RLS. The other AI features already record metadata only | Default traces support latency and quality triage, but you can't read the conversation in them |
| 2026-12-10 | How content can be re-enabled | Never; a regex scrubber; an exporter span processor; an explicit switch at each call site | An explicit server-only switch, `LANGWATCH_CAPTURE_CONTENT === 'true'` | The owner chose self-hosting, where content review is the main value. A switch keeps that a one-variable decision. Call sites stay visible and testable, and don't depend on SDK internals | Each new span in this route must use the switch. A test guards the existing ones |
| 2026-12-10 | Source titles in the retrieval output | Keep them as metadata; treat them as content | Treat them as content | A title can name a restricted document | Default traces show source ids and similarity scores only |
| 2026-12-10 | Real-stack validation | Run a real-stack spec; unit tests only | Unit tests only | Spans are exported only when the key is set, which local runs don't do. The change touches no request or response behavior | Proof rests on the recording-span unit test plus the existing route suites staying green |
