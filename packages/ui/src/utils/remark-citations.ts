/**
 * Citation chips for AI answers (unified RAG, PR5).
 *
 * The server streams an answer raw and validates its `[n]` markers once at the end
 * (`citations-final`). This plugin is the renderer's half of that contract:
 * - `valid: null` is a draft: markers stay literal text, nothing is clickable;
 * - a set is the final answer: a marker whose number is in the set becomes a chip, and every other
 *   marker is removed, because the server persisted the text without it.
 *
 * The chip is a `button` element carrying `data-citation="n"`; the renderer (`MarkdownContent`)
 * attaches the click handler through its `button` component, because mdast node data is structured-
 * cloned on the way to hast and cannot hold a function.
 *
 * Only prose is rewritten. Code (`code`, `inlineCode`) carries `value`, not text children, so it is
 * never touched. Inside a link the chip would nest a button in an anchor: valid markers stay literal
 * there and invalid ones are still removed.
 *
 * Local node types keep `packages/ui` from depending on `@types/mdast`, as in `markdown-plugins`.
 */

interface MdNode {
  type: string;
  children?: Array<MdNode>;
  value?: string;
  label?: string | null;
  identifier?: string;
  referenceType?: 'shortcut' | 'collapsed' | 'full';
  // `data` must stay structured-cloneable (mdast-util-to-hast clones it): no functions here.
  data?: {
    hName?: string;
    hProperties?: Record<string, string | number | boolean>;
  };
}

export interface RemarkCitationsOptions {
  /** `null` while the answer is a draft; the validated source numbers once it is final. */
  valid: ReadonlySet<number> | null;
  /** Accessible name for a chip, for example "Source 2: Leave policy". */
  labelFor?: ((n: number) => string) | undefined;
}

/** `[1]` and `[1, 2]`, as the server's validator reads them in rendered text. */
const MARKER = /\[[ \t]*(\d+(?:[ \t]*,[ \t]*\d+)*)[ \t]*\]/g;
const NUMERIC_LABEL = /^\d+$/;
const MAX_SOURCE_NUMBER = 200;

export const CITATION_CHIP_ATTRIBUTE = 'data-citation';

function textNode(value: string): MdNode {
  return { type: 'text', value };
}

function chipNode(n: number, options: RemarkCitationsOptions): MdNode {
  const label = options.labelFor?.(n) ?? `Source ${n}`;
  return {
    type: 'citationChip',
    children: [textNode(String(n))],
    data: {
      hName: 'button',
      hProperties: {
        type: 'button',
        [CITATION_CHIP_ATTRIBUTE]: n,
        'aria-label': label,
        title: label,
      },
    },
  };
}

/** Drops one space before a removed marker, as the server does ("a claim [9]." -> "a claim."). */
function dropTrailingSpace(parts: Array<MdNode>): void {
  const last = parts[parts.length - 1];
  if (last?.type === 'text' && last.value?.endsWith(' ')) last.value = last.value.slice(0, -1);
}

/**
 * Chips that follow each other (`[1, 2]`, `[1][2]`) are separated by one space, so they read as two
 * chips. A chip next to text gets no margin of its own, which keeps it flush against punctuation.
 */
function pushChip(parts: Array<MdNode>, chip: MdNode): void {
  if (parts[parts.length - 1]?.type === 'citationChip') parts.push(textNode(' '));
  parts.push(chip);
}

function rewriteText(
  value: string,
  options: RemarkCitationsOptions,
  valid: ReadonlySet<number>,
  allowChips: boolean
): Array<MdNode> | null {
  const parts: Array<MdNode> = [];
  let last = 0;
  let changed = false;
  for (const match of value.matchAll(MARKER)) {
    const start = match.index ?? 0;
    const numbers = (match[1] ?? '')
      .split(',')
      .map((part) => Number(part.trim()))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= MAX_SOURCE_NUMBER);
    const kept = numbers.filter((n) => valid.has(n));
    // Literal inside a link: leave the text alone when every number is valid.
    if (!allowChips && kept.length === numbers.length) continue;
    changed = true;
    if (start > last) parts.push(textNode(value.slice(last, start)));
    if (kept.length === 0) {
      dropTrailingSpace(parts);
    } else if (allowChips) {
      for (const n of kept) pushChip(parts, chipNode(n, options));
    } else {
      parts.push(textNode(`[${kept.join(', ')}]`));
    }
    last = start + match[0].length;
  }
  if (!changed) return null;
  if (last < value.length) parts.push(textNode(value.slice(last)));
  return parts;
}

function isNumericShortcut(node: MdNode): boolean {
  return (
    node.type === 'linkReference' &&
    node.referenceType === 'shortcut' &&
    NUMERIC_LABEL.test((node.identifier ?? '').trim())
  );
}

function transform(
  parent: MdNode,
  options: RemarkCitationsOptions,
  valid: ReadonlySet<number>,
  allowChips: boolean
): void {
  if (!parent.children) return;
  const next: Array<MdNode> = [];
  for (const child of parent.children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      const rewritten = rewriteText(child.value, options, valid, allowChips);
      if (rewritten) next.push(...rewritten);
      else next.push(child);
      continue;
    }
    // `[1]` next to a `[1]: https://…` definition parses as a reference link; it is a marker, not
    // a link, so handle it as one (remarkLiteralCitations turns the rest back into text).
    if (isNumericShortcut(child)) {
      const n = Number((child.identifier ?? '').trim());
      if (valid.has(n) && allowChips) {
        pushChip(next, chipNode(n, options));
        continue;
      }
      if (!valid.has(n)) {
        dropTrailingSpace(next);
        continue;
      }
      next.push(child);
      continue;
    }
    // A chip inside a link would nest a button in an anchor.
    const inLink = child.type === 'link' || child.type === 'linkReference';
    transform(child, options, valid, allowChips && !inLink);
    next.push(child);
  }
  parent.children = next;
}

/**
 * remark plugin: turns validated `[n]` markers into chips. Run it before `remarkLiteralCitations`,
 * which turns the references it leaves behind back into text.
 */
export function remarkCitations(options: RemarkCitationsOptions) {
  return (tree: MdNode): void => {
    if (options.valid === null) return;
    transform(tree, options, options.valid, true);
  };
}
