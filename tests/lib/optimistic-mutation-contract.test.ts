import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Regression guard for the optimistic mutation contract
 * (docs/apps/web/architecture/optimistic-ui.md, "Standard mutation contract").
 *
 * Every mutation options object in apps/web/src that declares `onMutate:` must
 * also, in the same object:
 *   - declare a `mutationKey` (its list family), and
 *   - settle through `settleOptimistic(`, which reconciles only when the family
 *     is idle.
 *
 * Parsing, kept deliberately simple:
 *   1. Mask string literals, template-literal text and comments with spaces,
 *      keeping every offset (template `${...}` expressions stay code). A
 *      comment or string that mentions `settleOptimistic` cannot satisfy the
 *      check, and braces inside strings cannot unbalance it.
 *   2. For each `onMutate:` in the masked text, the mutation is the innermost
 *      `{...}` that encloses it. That is the `useMutation({...})` argument, or
 *      the object returned by `createOptimisticMutation`.
 *   3. Search that object's masked text for `mutationKey` and `settleOptimistic(`.
 * Regex literals are not masked; a brace inside one near a mutation would need
 * an escape here.
 */

const ROOT = path.resolve(__dirname, '../../apps/web/src');

function sourceFiles(dir: string): Array<string> {
  const files: Array<string> = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== 'node_modules') files.push(...sourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) {
      files.push(full);
    }
  }
  return files;
}

/** Replace strings, template text and comments with spaces (offsets preserved). */
function maskNonCode(source: string): string {
  const out = source.split('');
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (out[i] !== '\n') out[i] = ' ';
  };
  // Stack of brace depths for open template `${` expressions.
  const templateDepths: Array<number> = [];
  let depth = 0;
  let i = 0;
  const scanTemplate = (start: number): number => {
    // `start` is just after the opening backtick or a closing `}` of `${...}`.
    let j = start;
    while (j < source.length) {
      const ch = source[j];
      if (ch === '\\') {
        j += 2;
        continue;
      }
      if (ch === '`') {
        blank(start, j);
        return j + 1;
      }
      if (ch === '$' && source[j + 1] === '{') {
        blank(start, j);
        templateDepths.push(depth);
        depth += 1;
        return j + 2;
      }
      j++;
    }
    blank(start, j);
    return j;
  };
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      const stop = end === -1 ? source.length : end;
      blank(i, stop);
      i = stop;
    } else if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < source.length && source[j] !== ch && source[j] !== '\n') {
        j += source[j] === '\\' ? 2 : 1;
      }
      blank(i + 1, j);
      i = j + 1;
    } else if (ch === '`') {
      i = scanTemplate(i + 1);
    } else if (ch === '{') {
      depth += 1;
      i++;
    } else if (ch === '}') {
      depth -= 1;
      if (templateDepths.length > 0 && templateDepths[templateDepths.length - 1] === depth) {
        templateDepths.pop();
        i = scanTemplate(i + 1);
      } else {
        i++;
      }
    } else {
      i++;
    }
  }
  return out.join('');
}

/** The innermost `{...}` in masked code that encloses `index`. */
function enclosingObject(masked: string, index: number): string | null {
  let depth = 0;
  let start = -1;
  for (let i = index; i >= 0; i--) {
    if (masked[i] === '}') depth += 1;
    else if (masked[i] === '{') {
      if (depth === 0) {
        start = i;
        break;
      }
      depth -= 1;
    }
  }
  if (start === -1) return null;
  depth = 0;
  for (let i = start; i < masked.length; i++) {
    if (masked[i] === '{') depth += 1;
    else if (masked[i] === '}') {
      depth -= 1;
      if (depth === 0) return masked.slice(start, i + 1);
    }
  }
  return null;
}

interface Violation {
  file: string;
  line: number;
  missing: Array<string>;
}

function findViolations(file: string, source: string): Array<Violation> {
  const masked = maskNonCode(source);
  const violations: Array<Violation> = [];
  for (const match of masked.matchAll(/\bonMutate\s*:/g)) {
    const index = match.index ?? 0;
    const object = enclosingObject(masked, index);
    const missing: Array<string> = [];
    if (!object || !/\bmutationKey\s*[:,}]/.test(object)) missing.push('mutationKey');
    if (!object || !/\bsettleOptimistic\s*\(/.test(object)) missing.push('settleOptimistic(');
    if (missing.length > 0) {
      violations.push({ file, line: source.slice(0, index).split('\n').length, missing });
    }
  }
  return violations;
}

describe('optimistic mutation contract', () => {
  it('every onMutate in apps/web/src declares a mutationKey and settles through settleOptimistic', () => {
    const files = sourceFiles(ROOT);
    const scanned = files.filter((file) => /\bonMutate\s*:/.test(readFileSync(file, 'utf8')));
    // Sanity: the scan must actually see the optimistic mutations.
    expect(scanned.length).toBeGreaterThan(20);

    const violations = scanned.flatMap((file) =>
      findViolations(path.relative(ROOT, file), readFileSync(file, 'utf8'))
    );
    expect(violations.map((v) => `${v.file}:${v.line} missing ${v.missing.join(', ')}`)).toEqual(
      []
    );
  });

  it('flags a mutation that invalidates directly, and ignores mentions in comments and strings', () => {
    const bad = `useMutation({
      mutationFn: del,
      onMutate: async () => { /* settleOptimistic( */ const s = \`\${'{'} mutationKey: x\`; },
      onSettled: () => queryClient.invalidateQueries({ queryKey: k }),
    });`;
    expect(findViolations('bad.ts', bad)).toEqual([
      { file: 'bad.ts', line: 3, missing: ['mutationKey', 'settleOptimistic('] },
    ]);

    const good = `useMutation({
      mutationKey: FAMILY,
      mutationFn: del,
      onMutate: async () => { const t = \`a \${b} }\`; return { t }; },
      onSettled: () => settleOptimistic(queryClient, FAMILY, [k]),
    });`;
    expect(findViolations('good.ts', good)).toEqual([]);
  });
});
