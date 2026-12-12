export const KNOWLEDGE_ABSTAIN = 'I cannot find the answer to this in the uploaded documents.';

export type UnifiedAnswerParts = {
  knowledgeAnswer: string | null;
  performanceAnswer: string | null;
  /** Verbatim approved-note text, already carrying its citation marker. */
  bsbText: string | null;
};

/**
 * Rebuilds a stored v1 turn (`answer_version` 1: separate knowledge, reflection and note columns)
 * on reload. PR6 retired the v1 route that wrote them, but the rows stay readable. New turns go
 * through `lib/ai/rag/reload.ts`.
 */
export function composeUnifiedAnswer({
  knowledgeAnswer,
  performanceAnswer,
  bsbText,
}: UnifiedAnswerParts): string {
  const knowledgeAbstained = Boolean(knowledgeAnswer?.includes(KNOWLEDGE_ABSTAIN));
  const parts: string[] = [];
  if (knowledgeAnswer && !(knowledgeAbstained && (bsbText || performanceAnswer)))
    parts.push(knowledgeAnswer);
  if (performanceAnswer) parts.push(`5% reflections:\n${performanceAnswer}`);
  if (bsbText) parts.push(`Approved meeting note:\n${bsbText}`);
  return parts.join('\n\n');
}

export function withCitation(bsbText: string, citation: number): string {
  return /\[\d+\]\s*$/.test(bsbText)
    ? bsbText.replace(/\[\d+\]\s*$/, `[${citation}]`)
    : `${bsbText} [${citation}]`;
}
