/**
 * Requests for another person's personal data are refused before retrieval. Moved unchanged from
 * the knowledge chat route so the unified assistant applies the same patterns (D14).
 */
export const PII_PATTERNS = [
  /(?:tell me|show me|what is|give me|find|look up|get).{0,30}(?:salary|compensation|pay|wage)/i,
  /(?:tell me|show me|what is|give me|find|look up|get).{0,30}(?:performance|review|rating)\s+(?:of|for|about)\s+/i,
  /(?:tell me|show me|what is|give me|find|look up|get).{0,30}(?:about|for|of)\s+(?:[A-Z][a-z]+\s+[A-Z][a-z]+)/,
  /(?:ssn|social security|government id|tax id)\s*(?:of|for|about)/i,
  /(?:address|phone|email|contact)\s+(?:of|for|about)\s+(?:[A-Z][a-z]+)/,
];

export function detectsPIIRequest(query: string): boolean {
  return PII_PATTERNS.some((pattern) => pattern.test(query));
}

export const PII_REFUSAL =
  'For privacy and security reasons, I am only authorized to discuss company-wide policies or your own personal HR data. I cannot provide information about other employees. Please contact HR directly if you need assistance.';
