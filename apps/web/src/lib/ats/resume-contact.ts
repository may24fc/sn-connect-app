/**
 * Name and email from the top of a résumé's text.
 *
 * The text is untrusted and can be up to 2,000,000 characters, so only the first
 * `MAX_CONTACT_SCAN_CHARS` are scanned (contact details sit at the top) and the email is found by a
 * single left-to-right pass with bounded candidate lengths. A backtracking regex here would retry
 * from every position of a long run without an `@` match, costing quadratic time on the server.
 */

export const MAX_CONTACT_SCAN_CHARS = 200_000;
const MAX_LOCAL_PART = 64;
const MAX_DOMAIN = 255;

function isWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 // _
  );
}

/** `[\w.+-]` */
function isLocalChar(code: number): boolean {
  return isWordChar(code) || code === 46 || code === 43 || code === 45;
}

/** `[\w-]` */
function isLabelChar(code: number): boolean {
  return isWordChar(code) || code === 45;
}

/**
 * End (exclusive) of a domain `[\w-]+(?:\.[\w-]+)+` starting at `from`, or -1. Reads at most
 * `MAX_DOMAIN + 1` characters.
 */
function domainEnd(text: string, from: number): number {
  const limit = Math.min(text.length, from + MAX_DOMAIN + 1);
  let at = from;
  while (at < limit && isLabelChar(text.charCodeAt(at))) at++;
  if (at === from) return -1;
  let end = -1;
  while (at < limit && text.charCodeAt(at) === 46) {
    let label = at + 1;
    while (label < limit && isLabelChar(text.charCodeAt(label))) label++;
    if (label === at + 1) break;
    end = label;
    at = label;
  }
  if (end < 0 || end - from > MAX_DOMAIN) return -1;
  return end;
}

/**
 * The first `local@domain.tld` whose `@` is among the first `scanChars` characters, in one pass:
 * the length of the local-part run before each `@` is tracked as the scan goes, so nothing is
 * rescanned to the left, and each domain read stops at its first character outside the domain set
 * (an `@` included), so domain reads do not overlap. Total work is linear in `scanChars`.
 *
 * The domain is read from the whole text, not just the scanned part, so an address that straddles
 * the scan limit is returned whole, never cut at the limit.
 */
export function findFirstEmail(text: string, scanChars: number = text.length): string | null {
  const scanEnd = Math.min(text.length, scanChars);
  let localRun = 0;
  for (let i = 0; i < scanEnd; i++) {
    const code = text.charCodeAt(i);
    if (code === 64 /* @ */) {
      if (localRun > 0 && localRun <= MAX_LOCAL_PART) {
        const end = domainEnd(text, i + 1);
        if (end > 0) return text.slice(i - localRun, end);
      }
      localRun = 0;
    } else if (isLocalChar(code)) {
      localRun++;
    } else {
      localRun = 0;
    }
  }
  return null;
}

export function extractApplicantContactInfoFromResumeText(text: string): {
  email?: string;
  full_name?: string;
} {
  const updates: {
    email?: string;
    full_name?: string;
  } = {};
  const head = text.slice(0, MAX_CONTACT_SCAN_CHARS);

  const email = findFirstEmail(text, MAX_CONTACT_SCAN_CHARS);
  if (email) {
    const extracted = email.toLowerCase();
    if (!extracted.endsWith('@example.com') && !extracted.endsWith('@placeholder.local')) {
      updates.email = extracted;
    }
  }

  const lines = head
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of lines.slice(0, 10)) {
    const clean = line.replace(/^#+\s*/, '').trim();
    const words = clean.split(/\s+/);

    if (
      clean.length >= 3 &&
      clean.length <= 60 &&
      !/\d/.test(clean) &&
      !clean.includes('@') &&
      !clean.includes('http') &&
      !clean.includes(':') &&
      words.length >= 2 &&
      words.length <= 5
    ) {
      updates.full_name = clean;
      break;
    }
  }

  return updates;
}
