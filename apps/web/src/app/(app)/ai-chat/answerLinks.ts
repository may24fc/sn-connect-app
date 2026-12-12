import type { StreamSource } from '@/lib/ai/rag/stream-events';
import type { Citation } from './chatTypes';

/**
 * Links in an assistant answer follow the same rule as citation markers (D12/D13): the model may
 * only link to something the server sent this turn. A link is live only when its exact href is a
 * URL that appears in a source sent for the turn (and, for v2, only after `citations-final`).
 * Everything else renders as its link text.
 *
 * A source carries a title and a locator, never a URL field of its own (S4), so a URL can only be
 * found where a title or locator contains one (a document titled by its address, for example).
 * Only a complete URL token counts: a whitespace-delimited word that is an absolute http(s) URL
 * from its first character to its last. Text such as `(https://x.test/a)` or `https://x.test/a.`
 * does not say where its URL ends, and no variant is guessed, so those register nothing and a link
 * to them stays inert. Most answers therefore have no live links, which is the intended default.
 */

const URL_TOKEN = /^https?:\/\/[^\s<>"'`]+$/i;
const AMBIGUOUS_END = /[.,;:!?)\]}'"]$/;

function addUrlTokens(urls: Set<string>, text: string): void {
  for (const token of text.split(/\s+/)) {
    if (!URL_TOKEN.test(token) || AMBIGUOUS_END.test(token)) continue;
    try {
      new URL(token);
    } catch {
      continue;
    }
    urls.add(token);
  }
}

/** The exact URLs written as complete tokens in a v2 source's title and locator. */
export function allowedLinkHrefs(sources: ReadonlyArray<StreamSource>): ReadonlySet<string> {
  const urls = new Set<string>();
  for (const source of sources) {
    addUrlTokens(urls, source.title);
    addUrlTokens(urls, source.locator);
  }
  return urls;
}

/**
 * The same for a v1 or saved legacy answer. A legacy citation has a source name and a quote of the
 * text that was used; only the source name is the source's own label, so a URL in the quote (text
 * written by someone else) never counts. With no URL in any source name, the set is empty and every
 * link is inert.
 */
export function allowedLegacyLinkHrefs(
  citations: ReadonlyArray<Pick<Citation, 'sourceName'>>
): ReadonlySet<string> {
  const urls = new Set<string>();
  for (const citation of citations) addUrlTokens(urls, citation.sourceName);
  return urls;
}
