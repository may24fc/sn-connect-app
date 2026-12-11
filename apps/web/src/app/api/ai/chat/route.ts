import { insertAuditRow } from '@/lib/audit';
import { context as otelContext, trace as otelTrace } from '@opentelemetry/api';
import { RATE_LIMITS, enforceRateLimit } from '@/lib/api/rate-limit';
import {
  isTraceContentEnabled,
  sanitizeErrorForTrace,
  traceNumber,
  traceUuid,
  unwrapTraceError,
} from '@/lib/observability/trace-content';
import { chatMessageSchema } from '@/lib/schemas/ai.schema';
import { isAiChatRoleAllowed } from '@/lib/ai/chat-access';
import type { LangWatchSpan, LangWatchSpanRAGContext } from 'langwatch/observability';
import { getLangWatchTracer } from 'langwatch/observability';
import { AI_MODELS, createChatCompletion, modelRequestParams } from '@hr-portal/ai';
import OpenAI from 'openai';
import { type NextRequest, NextResponse } from 'next/server';
import { getAdminClient, getAllowedKnowledgeAccessLevels, getAuthedSupabase } from '../_lib';

// ─── Config ──────────────────────────────────────────────────────────────────
const OPENAI_API_KEY = process.env.OPENAI_API_KEY ?? '';
const EMBEDDING_MATCH_THRESHOLD = 0.25;
const EMBEDDING_MATCH_COUNT = 8;
const FAST_MODEL = AI_MODELS.fast; // Cheap: routing + low-complexity generation
const STRONG_MODEL = AI_MODELS.strong; // Expensive: high-complexity analysis
// Completion caps include reasoning tokens. The strong tier reasons at `low`, so its cap leaves room for that.
const FAST_MAX_COMPLETION_TOKENS = 1024;
const STRONG_MAX_COMPLETION_TOKENS = 4096;
const langWatchTracer = getLangWatchTracer('sn-connect-ai-rag');

// ─── System Prompts ──────────────────────────────────────────────────────────
const GUARDRAIL_SYSTEM_PROMPT = `You are Control Hub, an internal AI HR assistant for the company. You must follow these rules STRICTLY:

1. ANSWER SOURCE CONSTRAINT: You must answer strictly using the provided context blocks. If the user asks a question whose answer is NOT in the context, you must reply: "I cannot find the answer to this in the uploaded documents. Please contact HR directly for further assistance."
2. DO NOT HALLUCINATE: Never invent policies, dates, figures, or procedures not explicitly stated in the context.
3. ANALYSIS RULE: If the user asks for analysis, you may perform logical deductions ONLY if the foundational facts exist in the context.
4. PRIVACY GUARDRAIL – CRITICAL: You must NEVER disclose Personally Identifiable Information (PII), salary, performance reviews, or HR records belonging to anyone other than the user asking the question. If a user asks for information about another named individual, colleague, or employee, you must instantly refuse: "For privacy and security reasons, I am only authorized to discuss company-wide policies or your own personal HR data."
5. Be professional, friendly, and concise.
6. Format responses with clear paragraphs and bullet points where appropriate.
7. CITATION FORMAT – CRITICAL: When you reference information from the context blocks, you MUST add an inline citation marker immediately after the relevant fact using square brackets with the context block number (e.g., [1], [2], [3]). Each context block is numbered starting from 1. Example: "Employees are entitled to 15 days of annual leave [1], and sick leave can be taken without prior approval [2]."
8. CONVERSATION CONTINUITY: When handling follow-up questions about topics already discussed in this conversation, you may reference information from your previous responses to maintain conversational flow. Ensure any facts you reference remain grounded in the provided context blocks.`;

const ROUTER_SYSTEM_PROMPT = `You are a query complexity classifier. Given a user question about HR policies, classify it.
Output ONLY a valid JSON object with exactly these fields:
{ "complexity": "low" | "high", "requires_analysis": boolean }

Rules:
- "low": Direct fact retrieval (e.g. "What are the core hours?", "How many vacation days do I get?")
- "high": Comparative analysis, synthesis across topics, multi-step reasoning, or "explain the difference between X and Y"
- "requires_analysis": true if the question asks to compare, analyze, summarize multiple policies, or draw conclusions

Output ONLY the JSON. No extra text.`;

// ─── Types ───────────────────────────────────────────────────────────────────
interface EmbeddingMatch {
  id: string;
  content: string;
  similarity: number;
  /** The RPC's `source_id` column when it is a UUID. The only source id that is ever traced. */
  traceSourceId: string | null;
  metadata: {
    source_id: string;
    source_title: string;
    chunk_index: number;
  };
}

interface ComplexityResult {
  complexity: 'low' | 'high';
  requires_analysis: boolean;
}

interface UsageMetrics {
  promptTokens?: number | undefined;
  completionTokens?: number | undefined;
  totalTokens?: number | undefined;
}

// ─── PII Detection ──────────────────────────────────────────────────────────
const PII_PATTERNS = [
  /(?:tell me|show me|what is|give me|find|look up|get).{0,30}(?:salary|compensation|pay|wage)/i,
  /(?:tell me|show me|what is|give me|find|look up|get).{0,30}(?:performance|review|rating)\s+(?:of|for|about)\s+/i,
  /(?:tell me|show me|what is|give me|find|look up|get).{0,30}(?:about|for|of)\s+(?:[A-Z][a-z]+\s+[A-Z][a-z]+)/,
  /(?:ssn|social security|government id|tax id)\s*(?:of|for|about)/i,
  /(?:address|phone|email|contact)\s+(?:of|for|about)\s+(?:[A-Z][a-z]+)/,
];

function detectsPIIRequest(query: string): boolean {
  return PII_PATTERNS.some((pattern) => pattern.test(query));
}

const PII_REFUSAL = 'For privacy and security reasons, I am only authorized to discuss company-wide policies or your own personal HR data. I cannot provide information about other employees. Please contact HR directly if you need assistance.';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function getOpenAIClient(): OpenAI {
  return new OpenAI({ apiKey: OPENAI_API_KEY });
}

async function generateQueryEmbedding(openai: OpenAI, text: string): Promise<number[]> {
  const response = await openai.embeddings.create({
    model: AI_MODELS.embedding,
    input: text,
    dimensions: 1536,
  });
  return response.data[0]?.embedding ?? [];
}

// Stage 2: Complexity Router
async function classifyComplexity(openai: OpenAI, query: string): Promise<ComplexityResult> {
  try {
    const response = await createChatCompletion(openai, {
      model: FAST_MODEL,
      max_completion_tokens: 60,
      ...modelRequestParams(FAST_MODEL, { temperature: 0 }),
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: ROUTER_SYSTEM_PROMPT },
        { role: 'user', content: query },
      ],
    });

    const text = response.choices[0]?.message?.content ?? '';
    const parsed = JSON.parse(text) as ComplexityResult;
    // Both values reach a span, so each is checked: the model can reply with any JSON.
    if (parsed.complexity === 'low' || parsed.complexity === 'high') {
      return {
        complexity: parsed.complexity,
        requires_analysis: typeof parsed.requires_analysis === 'boolean' ? parsed.requires_analysis : false,
      };
    }
  } catch {
    // Fall back to low complexity on parse failure
  }
  return { complexity: 'low', requires_analysis: false };
}

// Stage 3: Vector Retrieval
async function retrieveContext(
  adminClient: ReturnType<typeof getAdminClient>,
  queryEmbedding: number[],
  allowedAccessLevels: string[]
): Promise<EmbeddingMatch[]> {
  const { data, error } = await adminClient.rpc('match_knowledge_embeddings', {
    query_embedding: queryEmbedding,
    match_threshold: EMBEDDING_MATCH_THRESHOLD,
    match_count: EMBEDDING_MATCH_COUNT,
    allowed_access_levels: allowedAccessLevels,
  });

  if (error) {
    console.error('Error retrieving context from embeddings:', error);
    return [];
  }

  // Map RPC response to our EmbeddingMatch shape
  return ((data as Array<Record<string, unknown>>) ?? []).map((row) => {
    const meta = (row.metadata ?? {}) as Record<string, unknown>;
    return {
      id: row.id as string,
      content: row.chunk_text as string,
      similarity: row.similarity as number,
      traceSourceId: traceUuid(row.source_id),
      metadata: {
        source_id: (meta.source_id as string) ?? (row.source_id as string),
        source_title: (row.source_title as string) ?? (meta.title as string) ?? (meta.source_title as string) ?? 'Unknown Source',
        chunk_index: row.chunk_index as number,
      },
    };
  });
}

function buildContextPrompt(matches: EmbeddingMatch[]): string {
  if (matches.length === 0) {
    return 'No relevant company documents were found for this query.';
  }

  const contextParts = matches.map(
    (match, index) =>
      `--- Context Block ${index + 1} [Source: ${match.metadata.source_title}] (Relevance: ${(match.similarity * 100).toFixed(0)}%) ---\n${match.content}`
  );

  return `=== KNOWLEDGE BASE CONTEXT ===\n${contextParts.join('\n\n')}\n=== END OF CONTEXT ===`;
}

function buildLangWatchRagContexts(matches: EmbeddingMatch[]): LangWatchSpanRAGContext[] {
  return matches.map((match) => ({
    document_id: match.metadata.source_id,
    chunk_id: `${match.metadata.source_id}:${match.metadata.chunk_index}`,
    content: match.content,
  }));
}

/**
 * `withActiveSpan` copies a thrown error's message into the span status and records the exception
 * (message and stack) on its own. Provider and database errors often echo the prompt or the rows,
 * so with content capture off the error is replaced inside the callback by one with a fixed
 * message. The route's catch blocks unwrap it, so logs and client responses are unchanged.
 */
function withTracedSpan<T>(
  name: string,
  captureContent: boolean,
  run: (span: LangWatchSpan) => Promise<T>
): Promise<T> {
  return langWatchTracer.withActiveSpan(name, async (span) => {
    try {
      return await run(span);
    } catch (error) {
      throw sanitizeErrorForTrace(error, captureContent);
    }
  });
}

/** Records a caught error on a span. With content capture off only a fixed message is recorded. */
function recordTraceException(span: LangWatchSpan, error: unknown, captureContent: boolean): void {
  const safe = sanitizeErrorForTrace(error, captureContent);
  span.recordException(safe instanceof Error ? safe : new Error(String(safe)));
}

interface Citation {
  id: number;
  sourceId: string;
  sourceName: string;
  exactQuote: string;
  relevanceScore: number;
}

function extractSourceCitations(matches: EmbeddingMatch[]): Citation[] {
  // Each context block gets a unique citation number (1-indexed)
  return matches.map((match, index) => ({
    id: index + 1,
    sourceId: match.metadata.source_id,
    sourceName: match.metadata.source_title,
    exactQuote: match.content.slice(0, 300),
    relevanceScore: match.similarity,
  }));
}

// ─── Main Handler ────────────────────────────────────────────────────────────
export async function POST(request: NextRequest) {
  try {
    const { supabase, user, role, error: authError } = await getAuthedSupabase();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (!isAiChatRoleAllowed(role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Determine which knowledge source access levels this user may see.
    // admin / super_admin / hr / cos / ceo → all sources
    // employee / associate → only sources marked access_level = 'all'
    const allowedAccessLevels = getAllowedKnowledgeAccessLevels(role);

    const body = await request.json().catch(() => null);
    const parsed = chatMessageSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    // Extract the latest user message
    const { message, messages: historyMessages, conversationId, includeSourceCitations } = parsed.data;
    const latestUserMessage = message ?? historyMessages?.filter((m) => m.role === 'user').pop()?.content ?? '';

    if (!latestUserMessage) {
      return NextResponse.json({ error: 'No user message found' }, { status: 400 });
    }

    // The id comes from the client: prove the caller owns a live conversation before any
    // model call or write. 404 either way, so another user's id is indistinguishable from none.
    if (conversationId) {
      const { data: owned, error: ownedError } = await supabase
        .from('ai_conversations')
        .select('id')
        .eq('id', conversationId)
        .eq('user_id', user.id)
        .is('deleted_at', null)
        .maybeSingle();
      if (ownedError || !owned) {
        return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
      }
    }

    if (!OPENAI_API_KEY) {
      return NextResponse.json({ error: 'AI service is not configured' }, { status: 503 });
    }

    const limited = await enforceRateLimit(RATE_LIMITS.aiChat, user.id);
    if (limited) return limited;

    // Spans record metadata only unless content capture is explicitly on (server env switch).
    const captureContent = isTraceContentEnabled();

    const requestSpan = langWatchTracer.startSpan('ai-chat-request');
    requestSpan.setType('workflow');
    requestSpan.setAttribute('ai.chat.question_chars', latestUserMessage.length);
    if (captureContent) requestSpan.setInput('text', latestUserMessage);
    requestSpan.setAttribute('langwatch.user.id', user.id);
    requestSpan.setAttribute('ai.chat.include_source_citations', includeSourceCitations !== false);
    requestSpan.setAttribute('ai.chat.allowed_access_levels', JSON.stringify(allowedAccessLevels));
    requestSpan.setAttribute('ai.chat.role', role ?? 'unknown');
    if (conversationId) {
      requestSpan.setAttribute('langwatch.thread.id', conversationId);
      requestSpan.setAttribute('gen_ai.conversation.id', conversationId);
    }

    const traceContext = otelTrace.setSpan(otelContext.active(), requestSpan);

    return await otelContext.with(traceContext, async () => {
      // ── Privacy Pre-filter: hard refusal for PII requests ──
      if (detectsPIIRequest(latestUserMessage)) {
        requestSpan.setAttribute('ai.chat.outcome', 'pii_refusal');
        requestSpan.setOutput('text', PII_REFUSAL);
        requestSpan.end();
        return streamSingleResponse(PII_REFUSAL, [], conversationId);
      }

      const openai = getOpenAIClient();
      const adminClient = getAdminClient();

      // ── Build context-enhanced search query for follow-up questions ──
      // When conversation history exists, include recent assistant context so
      // the embedding captures the topic being discussed (e.g. "tell me more").
      let searchQuery = latestUserMessage;
      if (historyMessages && historyMessages.length > 2) {
        const recentAssistantContext = historyMessages
          .filter((m) => m.role === 'assistant')
          .slice(-2)
          .map((m) => m.content.slice(0, 200))
          .join(' ');
        if (recentAssistantContext) {
          searchQuery = `${recentAssistantContext}\n\nCurrent question: ${latestUserMessage}`;
        }
      }

      // ── Stage 1: Query embedding (used for retrieval) ──
      let queryEmbedding: number[];
      try {
        queryEmbedding = await generateQueryEmbedding(openai, searchQuery);
      } catch (embeddingError) {
        recordTraceException(requestSpan, embeddingError, captureContent);
        requestSpan.end();
        console.error('Embedding generation failed:', embeddingError);
        return NextResponse.json({ error: 'Failed to process query' }, { status: 500 });
      }

      // ── Stage 2: Complexity Router ──
      const complexity = await classifyComplexity(openai, latestUserMessage);
      requestSpan.setAttribute('ai.chat.complexity', complexity.complexity);
      requestSpan.setAttribute('ai.chat.requires_analysis', complexity.requires_analysis);

      // ── Stage 3: Vector Retrieval ──
      const contextMatches = await withTracedSpan('supabase-pgvector-retrieval', captureContent, async (ragSpan) => {
        ragSpan.setType('rag');
        if (captureContent) ragSpan.setInput('text', searchQuery);
        ragSpan.setAttribute('rag.query_chars', searchQuery.length);
        ragSpan.setAttribute('rag.query_includes_history', searchQuery !== latestUserMessage);
        ragSpan.setAttribute('langwatch.user.id', user.id);
        ragSpan.setAttribute('rag.source', 'supabase_pgvector');
        ragSpan.setAttribute('rag.match_count', EMBEDDING_MATCH_COUNT);
        ragSpan.setAttribute('rag.match_threshold', EMBEDDING_MATCH_THRESHOLD);
        ragSpan.setAttribute('rag.allowed_access_levels', JSON.stringify(allowedAccessLevels));
        if (conversationId) {
          ragSpan.setAttribute('langwatch.thread.id', conversationId);
        }

        const matches = await retrieveContext(adminClient, queryEmbedding, allowedAccessLevels);
        if (captureContent) {
          const ragContexts = buildLangWatchRagContexts(matches);
          if (ragContexts.length > 0) {
            ragSpan.setRAGContexts(ragContexts);
          }
        }

        // Ids, positions and scores only, each validated. Source titles can name restricted documents.
        ragSpan.setOutput('json', {
          matchCount: matches.length,
          sources: matches.map((match) => ({
            sourceId: match.traceSourceId,
            ...(captureContent ? { sourceTitle: match.metadata.source_title } : {}),
            chunkIndex: traceNumber(match.metadata.chunk_index),
            similarity: traceNumber(match.similarity),
          })),
        });

        return matches;
      });

      const contextPrompt = buildContextPrompt(contextMatches);
      // Always extract citations (for the LLM to reference) but only send to client if requested
      const sourceCitations = extractSourceCitations(contextMatches);
      const citationsToSend = includeSourceCitations !== false ? sourceCitations : [];
      requestSpan.setAttribute('ai.chat.retrieved_context_count', contextMatches.length);

      // ── Stage 4: Generation with Guardrails ──
      const selectedModel = complexity.complexity === 'high' ? STRONG_MODEL : FAST_MODEL;

      // Build conversation messages for the API
      const conversationMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
        { role: 'system', content: `${GUARDRAIL_SYSTEM_PROMPT}\n\n${contextPrompt}` },
      ];

      if (historyMessages && historyMessages.length > 1) {
        // Include up to 10 previous messages for context (excluding the latest which we handle separately)
        const previousMessages = historyMessages.slice(-11, -1);
        for (const m of previousMessages) {
          conversationMessages.push({ role: m.role, content: m.content });
        }
      }

      conversationMessages.push({ role: 'user', content: latestUserMessage });

      // ── Persist user message if conversationId is provided ──
      // RLS-scoped: ai_messages/ai_conversations policies re-check ownership on every write.
      if (conversationId) {
        supabase
          .from('ai_messages')
          .insert({
            conversation_id: conversationId,
            role: 'user',
            content: latestUserMessage,
            created_by: user.id,
          })
          .then(({ error: insertError }: { error: unknown }) => {
            if (insertError) console.error('Failed to persist user message:', insertError);
          });

        // Update conversation title from first user message if still default
        supabase
          .from('ai_conversations')
          .update({ title: latestUserMessage.slice(0, 60) })
          .eq('id', conversationId)
          .eq('title', 'New conversation')
          .then(() => {});
      }

      // ── Stream the response ──
      const encoder = new TextEncoder();
      const readableStream = new ReadableStream({
        async start(controller) {
          try {
            // Send source citations first (always send if we have any, unless explicitly disabled)
            if (citationsToSend.length > 0) {
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify({ type: 'sources', sources: citationsToSend })}\n\n`)
              );
            }

            await otelContext.with(traceContext, async () => {
              await withTracedSpan('openai-rag-generation', captureContent, async (llmSpan) => {
                llmSpan.setType('llm');
                llmSpan.setRequestModel(selectedModel);
                if (captureContent) llmSpan.setInput('chat_messages', conversationMessages);
                llmSpan.setAttribute('ai.chat.prompt_message_count', conversationMessages.length);
                llmSpan.setAttribute(
                  'ai.chat.prompt_chars',
                  conversationMessages.reduce((total, m) => total + m.content.length, 0)
                );
                llmSpan.setAttribute('langwatch.user.id', user.id);
                llmSpan.setAttribute('langwatch.gen_ai.streaming', true);
                llmSpan.setAttribute('ai.chat.retrieved_context_count', contextMatches.length);
                if (conversationId) {
                  llmSpan.setAttribute('langwatch.thread.id', conversationId);
                  llmSpan.setAttribute('gen_ai.conversation.id', conversationId);
                }

                const stream = await createChatCompletion(openai, {
                  model: selectedModel,
                  max_completion_tokens:
                    complexity.complexity === 'high' ? STRONG_MAX_COMPLETION_TOKENS : FAST_MAX_COMPLETION_TOKENS,
                  ...modelRequestParams(selectedModel, { temperature: 0.3 }),
                  stream: true,
                  stream_options: { include_usage: true },
                  messages: conversationMessages,
                });

                let fullResponse = '';
                let usageMetrics: UsageMetrics = {};

                for await (const chunk of stream) {
                  const text = chunk.choices[0]?.delta?.content ?? '';
                  if (chunk.usage) {
                    usageMetrics = {
                      promptTokens: traceNumber(chunk.usage.prompt_tokens) ?? undefined,
                      completionTokens: traceNumber(chunk.usage.completion_tokens) ?? undefined,
                      totalTokens: traceNumber(chunk.usage.total_tokens) ?? undefined,
                    };
                  }

                  if (text) {
                    fullResponse += text;
                    controller.enqueue(
                      encoder.encode(`data: ${JSON.stringify({ type: 'content', text })}\n\n`)
                    );
                  }
                }

                if (captureContent) llmSpan.setOutput('text', fullResponse);
                llmSpan.setAttribute('ai.chat.answer_chars', fullResponse.length);
                if (usageMetrics.promptTokens !== undefined || usageMetrics.completionTokens !== undefined) {
                  llmSpan.setMetrics({
                    ...(usageMetrics.promptTokens !== undefined
                      ? { promptTokens: usageMetrics.promptTokens }
                      : {}),
                    ...(usageMetrics.completionTokens !== undefined
                      ? { completionTokens: usageMetrics.completionTokens }
                      : {}),
                  });
                }

                // Send done event
                controller.enqueue(
                  encoder.encode(`data: ${JSON.stringify({ type: 'done', conversationId: conversationId || null })}\n\n`)
                );

                // ── Persist assistant message if conversationId is provided ──
                if (conversationId && fullResponse.length > 0) {
                  supabase
                    .from('ai_messages')
                    .insert({
                      conversation_id: conversationId,
                      role: 'assistant',
                      content: fullResponse,
                      citations: sourceCitations.length > 0 ? sourceCitations : null,
                      created_by: user.id,
                    })
                    .then(({ error: insertError }: { error: unknown }) => {
                      if (insertError) console.error('Failed to persist assistant message:', insertError);
                    });
                }

                // Audit log (fire and forget)
                void insertAuditRow(adminClient, {
                    table_name: 'ai_chat',
                    record_id: user.id,
                    operation: 'INSERT',
                    performed_by: user.id,
                    action: 'ai_chat_query',
                    metadata: {
                      message_length: latestUserMessage.length,
                      response_length: fullResponse.length,
                      sources_used: sourceCitations.length,
                      model_used: selectedModel,
                      complexity: complexity.complexity,
                      cache_hit: false,
                      conversation_id: conversationId || null,
                    },
                  });

                requestSpan.setAttribute('ai.chat.cache_hit', false);
                requestSpan.setAttribute('ai.chat.outcome', 'generated');
                requestSpan.setAttribute('ai.chat.answer_chars', fullResponse.length);
                if (captureContent) requestSpan.setOutput('text', fullResponse);
              });
            });

            controller.close();
            requestSpan.end();
          } catch (streamError) {
            recordTraceException(requestSpan, streamError, captureContent);
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ type: 'error', message: 'Stream processing failed' })}\n\n`)
            );
            controller.close();
            requestSpan.end();
          }
        },
      });

      return new Response(readableStream, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        },
      });
    });
  } catch (error) {
    console.error('Unexpected error in POST /api/ai/chat:', unwrapTraceError(error));
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * Streams a single pre-built response (used for PII refusals).
 */
function streamSingleResponse(
  text: string,
  citations: Citation[],
  conversationId?: string
): Response {
  const encoder = new TextEncoder();
  const readableStream = new ReadableStream({
    start(controller) {
      if (citations.length > 0) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ type: 'sources', sources: citations })}\n\n`)
        );
      }
      controller.enqueue(
        encoder.encode(`data: ${JSON.stringify({ type: 'content', text })}\n\n`)
      );
      controller.enqueue(
        encoder.encode(`data: ${JSON.stringify({ type: 'done', conversationId: conversationId || null })}\n\n`)
      );
      controller.close();
    },
  });

  return new Response(readableStream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}
