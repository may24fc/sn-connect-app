import { neutralizeSourceText } from './prompt';

/** U+2060 WORD JOINER: invisible, not a word character, so it breaks autolink patterns. */
const JOINER = '\u2060';

/**
 * Escapes text for inline Markdown so a title, description, snippet or topic renders as literal
 * text in the shared renderer (CommonMark + GFM): no links, images, emphasis, HTML, code,
 * citation-looking markers or nested lists.
 *
 * #11: GFM autolink literals (`https://…`, `www.…`, e-mail addresses, `mailto:`/`xmpp:`) are
 * found in text after escapes are resolved, so a backslash can't stop them. An invisible word
 * joiner after every ':', before every '@' and inside `www.` breaks those patterns while the
 * text reads the same.
 */
export function escapeInlineMarkdown(text: string): string {
  return (
    neutralizeSourceText(text)
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[\\`*_{}[\]()<>#+!|~]/g, (char) => `\\${char}`)
      .replace(/:/g, `:${JOINER}`)
      .replace(/@/g, `${JOINER}@`)
      .replace(/\b(www)\./gi, `$1${JOINER}.`)
      // A leading "12." / "12)" or "-" would start a list inside the line it is placed in.
      .replace(/^(\d+)([.)])/, '$1\\$2')
      .replace(/^-/, '\\-')
  );
}
