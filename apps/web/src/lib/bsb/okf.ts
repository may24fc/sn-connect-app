export interface OkfFact {
  id: string;
  exactQuote: string;
}

export interface OkfV02 {
  version: '0.2';
  sourceText: string;
  facts: OkfFact[];
}

export function okfParseError(text: string): string | null {
  if (text.trim().length < 20) return 'Doc has fewer than 20 readable characters';
  if (text.length > 200_000) return `Doc has ${text.length.toLocaleString()} characters; limit is 200,000`;
  const passageCount = text.split(/\r?\n\s*\r?\n/).map((part) => part.trim()).filter(Boolean)
    .reduce((total, part) => total + Math.ceil(part.length / 1200), 0);
  if (passageCount > 300) return `Doc produces ${passageCount} passages; limit is 300`;
  return null;
}

// Deterministic draft parser: preserve source text verbatim. No model sees an unapproved note.
export function parseOkfV02(text: string): OkfV02 {
  const parseError = okfParseError(text);
  if (parseError) throw new Error(parseError);
  const facts = text.split(/\r?\n\s*\r?\n/).map((part) => part.trim()).filter(Boolean)
    .flatMap((part) => part.length <= 1200 ? [part] : part.match(/[\s\S]{1,1200}/g) ?? [])
    .map((exactQuote, index) => ({ id: `F${index + 1}`, exactQuote }));
  if (facts.length === 0 || facts.length > 300) throw new Error('Doc exceeds the 300 passage limit');
  return { version: '0.2', sourceText: text, facts };
}

export function isOkfV02(value: unknown): value is OkfV02 {
  if (!value || typeof value !== 'object') return false;
  const okf = value as Partial<OkfV02>;
  return okf.version === '0.2' && typeof okf.sourceText === 'string'
    && okf.sourceText.length >= 20 && okf.sourceText.length <= 200_000
    && Array.isArray(okf.facts)
    && okf.facts.length > 0 && okf.facts.length <= 300
    && okf.facts.every((fact) => typeof fact.id === 'string' && typeof fact.exactQuote === 'string'
      && fact.exactQuote.length > 0 && okf.sourceText?.includes(fact.exactQuote));
}

const DRIVE_ID = /^[A-Za-z0-9_-]{20,128}$/;

// Accept a docs.google.com/document link or a bare file ID. Anything else is rejected, never guessed.
export function parseGoogleDocId(input: string): string | null {
  const value = input.trim();
  if (DRIVE_ID.test(value)) return value;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'docs.google.com') return null;
  const match = url.pathname.match(/^\/document\/(?:u\/\d+\/)?d\/([^/]+)/);
  return match?.[1] && DRIVE_ID.test(match[1]) ? match[1] : null;
}

export function normalizePrincipal(email: string): string {
  return email.trim().toLowerCase();
}

// Google returns `...Z`; PostgREST serializes timestamptz as `...+00:00`. Compare instants, fail closed.
export function isSameInstant(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Date.parse(a);
  const right = Date.parse(b);
  return Number.isFinite(left) && Number.isFinite(right) && left === right;
}

export function isPublishable(row: Record<string, unknown>, now = new Date()): boolean {
  return meetsPublishMetadataRules(row, now) && isOkfV02(row.okf);
}

/**
 * The release rules over a note's metadata columns only (no OKF payload). The meeting-note
 * catalog lists titles under this rule without reading note text; anything that reads text uses
 * `isPublishable`.
 */
export function meetsPublishMetadataRules(row: Record<string, unknown>, now = new Date()): boolean {
  const required = ['source_owner_email', 'classification'];
  return required.every((key) => typeof row[key] === 'string' && Boolean((row[key] as string).trim()))
    && row.processor === 'openai' // This release has an OpenAI integration only.
    && typeof row.acl_checked_at === 'string'
    && (row.retention_rule === 'never' ||
      (row.retention_rule === 'until' && typeof row.retention_until === 'string'
        && new Date(row.retention_until).getTime() > now.getTime()))
    && (row.expires_at == null || (typeof row.expires_at === 'string'
      && new Date(row.expires_at).getTime() > now.getTime()));
}
