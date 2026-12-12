import type { StreamSource } from '@/lib/ai/rag/stream-events';

/**
 * Links in a unified-assistant answer follow the same rule as citation markers (D12/D13): the
 * model may only link to something the server sent this turn. A link is live only when its exact
 * href is a URL that appears in a source sent for the turn, and only after `citations-final`.
 * Everything else renders as its link text.
 *
 * A source carries a title and a locator, never a URL of its own (S4), so a URL can only appear
 * where a title or locator contains one (a document titled by its address, for example). Most
 * answers therefore have no live links, which is the intended default-deny.
 */

const URL_RUN = /https?:\/\/[^\s<>"'`)\]}]+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

/** The exact URLs that appear in the sources' titles and locators, as written. */
export function allowedLinkHrefs(sources: ReadonlyArray<StreamSource>): ReadonlySet<string> {
  const urls = new Set<string>();
  for (const source of sources) {
    for (const text of [source.title, source.locator]) {
      for (const match of text.matchAll(URL_RUN)) {
        urls.add(match[0]);
        // A URL at the end of a sentence: "see https://x.test/a." names https://x.test/a.
        urls.add(match[0].replace(TRAILING_PUNCTUATION, ''));
      }
    }
  }
  return urls;
}
