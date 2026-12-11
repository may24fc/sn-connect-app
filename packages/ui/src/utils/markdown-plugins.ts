/**
 * Small remark (mdast) transforms for AI answers. Local node types keep `packages/ui`
 * from depending on `@types/mdast`, which it does not declare.
 */

interface MdNode {
  type: string;
  children?: Array<MdNode>;
  value?: string;
  label?: string | null;
  identifier?: string;
  referenceType?: 'shortcut' | 'collapsed' | 'full';
  url?: string;
  title?: string | null;
}

const NUMERIC_LABEL = /^\d+$/;

function textNode(value: string): MdNode {
  return { type: 'text', value };
}

/** The label as written in the source (e.g. ` 1 `), used when turning a node back into text. */
function labelOf(node: MdNode): string {
  return node.label ?? node.identifier ?? '';
}

/**
 * Numeric-ness comes from the normalized `identifier` (whitespace collapsed and trimmed),
 * which is what references and definitions are matched on, so `[ 1 ]` and `[1]` behave
 * the same in both directions.
 */
function isNumericReference(node: MdNode): boolean {
  return (
    (node.type === 'linkReference' || node.type === 'definition') &&
    NUMERIC_LABEL.test((node.identifier ?? labelOf(node)).trim())
  );
}

function definitionText(node: MdNode): string {
  const title = node.title ? ` "${node.title}"` : '';
  return `[${labelOf(node)}]: ${node.url ?? ''}${title}`;
}

function neutralizeChildren(parent: MdNode): void {
  if (!parent.children) return;
  const next: Array<MdNode> = [];
  let definitionParagraph: MdNode | null = null;

  for (const child of parent.children) {
    neutralizeChildren(child);

    if (child.type === 'definition' && isNumericReference(child)) {
      // Consecutive `[n]: url` lines become one plain-text paragraph, one line each.
      if (definitionParagraph?.children) {
        definitionParagraph.children.push({ type: 'break' }, textNode(definitionText(child)));
      } else {
        definitionParagraph = { type: 'paragraph', children: [textNode(definitionText(child))] };
        next.push(definitionParagraph);
      }
      continue;
    }
    definitionParagraph = null;

    if (child.type === 'linkReference' && isNumericReference(child)) {
      const suffix =
        child.referenceType === 'full'
          ? `[${labelOf(child)}]`
          : child.referenceType === 'collapsed'
            ? '[]'
            : '';
      next.push(textNode('['), ...(child.children ?? []), textNode(`]${suffix}`));
      continue;
    }

    next.push(child);
  }

  parent.children = next;
}

/**
 * Keeps citation markers literal. Without this, `See [1].` plus a later `[1]: https://…`
 * definition becomes a clickable "1" and the definition line disappears. Numeric
 * reference links and their definitions are turned back into their source text.
 */
export function remarkLiteralCitations() {
  return (tree: MdNode): void => {
    neutralizeChildren(tree);
  };
}

const LINE_BREAK = /[\t ]*\r?\n[\t ]*/;

function addBreaks(parent: MdNode): void {
  if (!parent.children) return;
  const next: Array<MdNode> = [];
  for (const child of parent.children) {
    if (child.type === 'text' && child.value?.includes('\n')) {
      child.value.split(LINE_BREAK).forEach((part, index) => {
        if (index > 0) next.push({ type: 'break' });
        if (part) next.push(textNode(part));
      });
      continue;
    }
    addBreaks(child);
    next.push(child);
  }
  parent.children = next;
}

/**
 * Shows a single newline inside a paragraph as a line break (like the legacy renderer and
 * `remark-breaks`), so labelled lines such as `Strengths: …` / `Risks: …` stay separate.
 * Code is untouched: code and inline code carry `value`, not text children.
 */
export function remarkSoftBreaks() {
  return (tree: MdNode): void => {
    addBreaks(tree);
  };
}
