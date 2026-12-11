import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Regression guard for the mutation coordinator contract
 * (docs/apps/web/architecture/optimistic-ui.md, "Concurrent mutations").
 *
 * Every object literal in apps/web/src that declares `onMutate` (property or
 * method syntax) is a mutation's options and must:
 *   1. declare `meta: { affects: ... }`, the cache keys it touches; and
 *   2. settle through the coordinator on success AND failure: an `onSettled`
 *      that calls `requestInvalidate(...)`, or both an `onSuccess` and an
 *      `onError` that do.
 *
 * A server-confirmed mutation (`mutationFn` without `onMutate`) writes no
 * optimistic state, so it may declare `meta.affects` only when it installs a
 * full server response through `installOrRefetch` (directly or through a
 * function in the same file that calls it). Otherwise it would block other
 * mutations' refetches and rollbacks while protecting nothing.
 *
 * Every family an optimistic mutation writes (`setQueryData`,
 * `setQueriesData` or `installOrRefetch`, in its handlers or in same-file
 * helpers they call) must be in its `meta.affects`, and `affects` must not be
 * empty. A family is the `queryKeys.<domain>` (or local `...Keys` factory) a
 * key is built from; keys the parser cannot trace to one are not checked.
 *
 * No file outside the coordinator calls `invalidateQueries` or
 * `refetchQueries` directly, except the documented DIRECT_CALL_ALLOWLIST.
 *
 * Files are parsed with the TypeScript compiler, so comments and strings never
 * count, and handlers must be inline functions (a handler passed by reference
 * cannot be checked and is reported).
 */

const ROOT = path.resolve(__dirname, '../../apps/web/src');
const COORDINATOR_SETTLE = 'requestInvalidate';
const FULL_RESPONSE_INSTALL = 'installOrRefetch';

/**
 * The only direct `invalidateQueries`/`refetchQueries` calls allowed in
 * apps/web/src (path relative to it, method, how many, why).
 */
const DIRECT_CALL_ALLOWLIST: ReadonlyArray<{
  file: string;
  method: 'invalidateQueries' | 'refetchQueries';
  count: number;
  reason: string;
}> = [
  {
    file: 'lib/mutation-coordinator.ts',
    method: 'invalidateQueries',
    count: 2,
    reason: 'The coordinator itself: every coordinated refresh ends here.',
  },
  {
    file: 'app/(app)/ai-chat/conversationMessages.ts',
    method: 'refetchQueries',
    count: 1,
    reason:
      'Persisted-message handoff: forces an exact refetch of one thread even when fresh; no ' +
      'mutation writes message threads optimistically.',
  },
  {
    file: 'app/(app)/ai-chat/UnifiedAIChat.tsx',
    method: 'invalidateQueries',
    count: 1,
    reason:
      'Exact invalidation of one message thread after a turn is saved; the coordinator has ' +
      'no exact-key mode and nothing writes threads optimistically.',
  },
];
const DIRECT_METHODS = new Set(['invalidateQueries', 'refetchQueries']);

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

function propertyName(member: ts.ObjectLiteralElementLike): string | null {
  const name = member.name;
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return null;
}

function findMember(
  object: ts.ObjectLiteralExpression,
  name: string
): ts.ObjectLiteralElementLike | undefined {
  return object.properties.find((member) => propertyName(member) === name);
}

/** The function node behind a handler property, or null when not inline. */
function handlerBody(member: ts.ObjectLiteralElementLike | undefined): ts.Node | null {
  if (!member) return null;
  if (ts.isMethodDeclaration(member)) return member.body ?? null;
  if (ts.isPropertyAssignment(member)) {
    const value = member.initializer;
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return value.body;
  }
  return null;
}

function calls(node: ts.Node | null, names: ReadonlySet<string>): boolean {
  if (!node) return false;
  let found = false;
  const visit = (child: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(child)) {
      const callee = child.expression;
      if (
        (ts.isIdentifier(callee) && names.has(callee.text)) ||
        (ts.isPropertyAccessExpression(callee) && names.has(callee.name.text))
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

const SETTLE_NAMES = new Set([COORDINATOR_SETTLE]);
const callsCoordinator = (node: ts.Node | null): boolean => calls(node, SETTLE_NAMES);

/** `installOrRefetch` plus same-file functions whose body calls it. */
function installerNames(sourceFile: ts.SourceFile): Set<string> {
  const names = new Set([FULL_RESPONSE_INSTALL]);
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && calls(node.body ?? null, names)) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return names;
}

function declaresAffects(object: ts.ObjectLiteralExpression): boolean {
  const meta = findMember(object, 'meta');
  if (!meta || !ts.isPropertyAssignment(meta)) return false;
  const value = meta.initializer;
  return ts.isObjectLiteralExpression(value) && findMember(value, 'affects') !== undefined;
}

// ── Families ────────────────────────────────────────────────────────────────

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isAsExpression(current) ||
    ts.isParenthesizedExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/** Same-file `const name = <initializer>` (first declaration of that name). */
function constInitializers(sourceFile: ts.SourceFile): Map<string, ts.Expression> {
  const found = new Map<string, ts.Expression>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      !found.has(node.name.text)
    ) {
      found.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/** Same-file functions by name (declarations and `const f = () => ...`). */
function localFunctions(sourceFile: ts.SourceFile): Map<string, ts.Node> {
  const found = new Map<string, ts.Node>();
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      found.set(node.name.text, node.body);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      found.set(node.name.text, node.initializer.body);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/** The family a key expression is built from, or null when it can't be traced. */
function familyOf(
  expression: ts.Expression,
  consts: ReadonlyMap<string, ts.Expression>,
  depth = 0
): string | null {
  if (depth > 6) return null;
  const node = unwrap(expression);
  if (ts.isCallExpression(node)) return familyOf(node.expression, consts, depth + 1);
  if (ts.isArrayLiteralExpression(node)) {
    const first = node.elements[0];
    return first && ts.isSpreadElement(first)
      ? familyOf(first.expression, consts, depth + 1)
      : null;
  }
  if (ts.isPropertyAccessExpression(node)) {
    const path: Array<string> = [node.name.text];
    let root: ts.Expression = node.expression;
    while (ts.isPropertyAccessExpression(root)) {
      path.unshift(root.name.text);
      root = root.expression;
    }
    if (!ts.isIdentifier(root)) return null;
    if (root.text === 'queryKeys') return `queryKeys.${path[0]}`;
    return /Keys$/.test(root.text) ? root.text : null;
  }
  if (ts.isIdentifier(node)) {
    const initializer = consts.get(node.text);
    return initializer ? familyOf(initializer, consts, depth + 1) : null;
  }
  return null;
}

/** The key expressions an `affects` (or key list) expression lists. */
function keyList(
  expression: ts.Expression,
  consts: ReadonlyMap<string, ts.Expression>,
  depth = 0
): Array<ts.Expression> | null {
  if (depth > 6) return null;
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) {
    const initializer = consts.get(node.text);
    return initializer ? keyList(initializer, consts, depth + 1) : null;
  }
  if (!ts.isArrayLiteralExpression(node)) return null;
  const keys: Array<ts.Expression> = [];
  for (const element of node.elements) {
    if (ts.isSpreadElement(element)) {
      const spread = keyList(element.expression, consts, depth + 1);
      if (!spread) return null;
      keys.push(...spread);
    } else {
      keys.push(element);
    }
  }
  return keys;
}

function queryKeyProperty(argument: ts.Expression | undefined): ts.Expression | null {
  if (!argument || !ts.isObjectLiteralExpression(argument)) return null;
  const member = findMember(argument, 'queryKey');
  if (member && ts.isPropertyAssignment(member)) return member.initializer;
  if (member && ts.isShorthandPropertyAssignment(member)) return member.name;
  return null;
}

/** Keys a code region writes, following calls into same-file helpers. */
function writtenKeys(
  roots: ReadonlyArray<ts.Node>,
  functions: ReadonlyMap<string, ts.Node>
): Array<ts.Expression> {
  const keys: Array<ts.Expression> = [];
  const seen = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? callee.text
          : '';
      if (name === 'setQueryData' && node.arguments[0]) keys.push(node.arguments[0]);
      if (name === 'setQueriesData') {
        const key = queryKeyProperty(node.arguments[0]);
        if (key) keys.push(key);
      }
      if (name === FULL_RESPONSE_INSTALL && node.arguments[1]) keys.push(node.arguments[1]);
      const helper = ts.isIdentifier(callee) ? functions.get(callee.text) : undefined;
      if (helper && !seen.has(helper)) {
        seen.add(helper);
        visit(helper);
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const root of roots) visit(root);
  return keys;
}

const HANDLERS = ['onMutate', 'onError', 'onSuccess', 'onSettled'];

function familyProblems(
  object: ts.ObjectLiteralExpression,
  consts: ReadonlyMap<string, ts.Expression>,
  functions: ReadonlyMap<string, ts.Node>
): Array<string> {
  const meta = findMember(object, 'meta');
  if (!meta || !ts.isPropertyAssignment(meta) || !ts.isObjectLiteralExpression(meta.initializer)) {
    return [];
  }
  const affectsMember = findMember(meta.initializer, 'affects');
  const affectsExpression =
    affectsMember && ts.isPropertyAssignment(affectsMember)
      ? affectsMember.initializer
      : affectsMember && ts.isShorthandPropertyAssignment(affectsMember)
        ? affectsMember.name
        : null;
  if (!affectsExpression) return [];
  const declared = keyList(affectsExpression, consts);
  if (!declared) return []; // imported or computed: not traceable here
  if (declared.length === 0) return ['non-empty meta.affects'];
  const families = new Set(declared.map((key) => familyOf(key, consts)));
  const bodies = HANDLERS.map((name) => handlerBody(findMember(object, name))).filter(
    (body): body is ts.Node => body !== null
  );
  const missing = new Set<string>();
  for (const key of writtenKeys(bodies, functions)) {
    const family = familyOf(key, consts);
    if (family && !families.has(family)) missing.add(family);
  }
  return [...missing].sort().map((family) => `${family} in meta.affects`);
}

interface Violation {
  file: string;
  line: number;
  missing: Array<string>;
}

function findViolations(file: string, source: string): Array<Violation> {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const violations: Array<Violation> = [];
  const installers = installerNames(sourceFile);
  const consts = constInitializers(sourceFile);
  const functions = localFunctions(sourceFile);

  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const onMutate = findMember(node, 'onMutate');
      const meta = findMember(node, 'meta');
      if (!onMutate && meta && findMember(node, 'mutationFn') && declaresAffects(node)) {
        if (!calls(node, installers)) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(meta.getStart());
          violations.push({
            file,
            line: line + 1,
            missing: ['server-confirmed meta.affects needs installOrRefetch'],
          });
        }
      }
      if (onMutate) {
        const missing: Array<string> = [];
        if (!declaresAffects(node)) missing.push('meta.affects');
        const settled = callsCoordinator(handlerBody(findMember(node, 'onSettled')));
        const both =
          callsCoordinator(handlerBody(findMember(node, 'onSuccess'))) &&
          callsCoordinator(handlerBody(findMember(node, 'onError')));
        if (!settled && !both) missing.push(`${COORDINATOR_SETTLE} on success and failure`);
        missing.push(...familyProblems(node, consts, functions));
        if (missing.length > 0) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(onMutate.getStart());
          violations.push({ file, line: line + 1, missing });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
}

/** Direct invalidateQueries/refetchQueries calls, counted per file and method. */
function directCalls(file: string, source: string): Map<string, number> {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const counts = new Map<string, number>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      DIRECT_METHODS.has(node.expression.name.text)
    ) {
      const method = node.expression.name.text;
      counts.set(method, (counts.get(method) ?? 0) + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return counts;
}

/** Direct calls over what the allowlist permits, as `file method xN`. */
function directCallViolations(file: string, source: string): Array<string> {
  const problems: Array<string> = [];
  const normalized = file.split(path.sep).join('/');
  for (const [method, count] of directCalls(file, source)) {
    const allowed =
      DIRECT_CALL_ALLOWLIST.find((entry) => entry.file === normalized && entry.method === method)
        ?.count ?? 0;
    if (count > allowed) problems.push(`${normalized} ${method} x${count - allowed}`);
  }
  return problems;
}

describe('mutation coordinator contract', () => {
  it('every onMutate in apps/web/src declares meta.affects and settles through the coordinator', () => {
    const files = sourceFiles(ROOT).filter((file) =>
      /\bonMutate\b/.test(readFileSync(file, 'utf8'))
    );
    // Sanity: the scan must actually see the optimistic mutations.
    expect(files.length).toBeGreaterThan(20);

    const violations = files.flatMap((file) =>
      findViolations(path.relative(ROOT, file), readFileSync(file, 'utf8'))
    );
    expect(violations.map((v) => `${v.file}:${v.line} missing ${v.missing.join(', ')}`)).toEqual(
      []
    );
  });

  it('no file calls invalidateQueries or refetchQueries outside the coordinator and allowlist', () => {
    const files = sourceFiles(ROOT).filter((file) => !/\.(test|spec)\.tsx?$/.test(file));
    const violations = files.flatMap((file) =>
      directCallViolations(path.relative(ROOT, file), readFileSync(file, 'utf8'))
    );
    expect(violations).toEqual([]);
    // Every allowlist entry is still needed, so the list stays small and true.
    for (const entry of DIRECT_CALL_ALLOWLIST) {
      const source = readFileSync(path.join(ROOT, entry.file), 'utf8');
      expect(directCalls(entry.file, source).get(entry.method), entry.file).toBe(entry.count);
    }
  });

  it('fails a direct invalidation or refetch outside the allowlist', () => {
    const source = `
      function useThing() {
        void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
        await client.refetchQueries({ queryKey: k });
        requestInvalidate(queryClient, [queryKeys.tasks.all]);
      }`;
    expect(directCallViolations(path.join('hooks', 'useThing.ts'), source)).toEqual([
      'hooks/useThing.ts invalidateQueries x1',
      'hooks/useThing.ts refetchQueries x1',
    ]);
    // The same calls in an allowlisted file count against its allowance.
    expect(
      directCallViolations(
        path.join('app', '(app)', 'ai-chat', 'UnifiedAIChat.tsx'),
        'void queryClient.invalidateQueries({ queryKey: k, exact: true });'
      )
    ).toEqual([]);
  });

  it('fails an empty affects, or a written family missing from affects', () => {
    const cases: Array<[string, string, Array<string>]> = [
      [
        'empty affects',
        `useMutation({
          meta: { affects: [] },
          onMutate: () => queryClient.setQueryData(queryKeys.tasks.detail(id), next),
          onSettled: () => requestInvalidate(queryClient, [queryKeys.tasks.all]),
        });`,
        ['non-empty meta.affects'],
      ],
      [
        'writes a family it does not declare (through a same-file helper)',
        `const TASK_AFFECTS = [queryKeys.tasks.all];
        function patchBoards(qc) {
          qc.setQueriesData({ queryKey: queryKeys.workTracker.all }, (old) => old);
        }
        useMutation({
          meta: { affects: TASK_AFFECTS },
          onMutate: () => { qc.setQueryData(queryKeys.tasks.detail(id), next); patchBoards(qc); },
          onSettled: () => requestInvalidate(qc, TASK_AFFECTS),
        });`,
        ['queryKeys.workTracker in meta.affects'],
      ],
      [
        'declares every written family (spread and local key)',
        `const BASE = [queryKeys.tasks.all];
        const AFFECTS = [...BASE, queryKeys.workTracker.all];
        const listKey = queryKeys.workTracker.list(filters);
        useMutation({
          meta: { affects: AFFECTS },
          onMutate: () => qc.setQueryData(listKey, next),
          onSettled: () => requestInvalidate(qc, AFFECTS),
        });`,
        [],
      ],
    ];
    for (const [label, source, missing] of cases) {
      expect(
        findViolations(`${label}.ts`, source).flatMap((v) => v.missing),
        label
      ).toEqual(missing);
    }
  });

  it('fails the real useUpdateTask when workTracker.all is removed from TASK_AFFECTS', () => {
    const file = path.join('hooks', 'useUpdateTask.ts');
    const source = readFileSync(path.join(ROOT, file), 'utf8');
    expect(findViolations(file, source)).toEqual([]);
    const declaration = source.match(/export const TASK_AFFECTS[^;]*;/s)?.[0];
    expect(declaration, 'TASK_AFFECTS declaration').toContain('queryKeys.workTracker.all,');
    const broken = source.replace(
      declaration ?? '',
      (declaration ?? '').replace('queryKeys.workTracker.all,', '')
    );
    expect(findViolations(file, broken).flatMap((v) => v.missing)).toContain(
      'queryKeys.workTracker in meta.affects'
    );
  });

  it('checks property and method syntax and ignores comments and strings', () => {
    const cases: Array<[string, string, Array<string>]> = [
      [
        'compliant arrow handlers',
        `useMutation({
          meta: { affects: [k] },
          onMutate: async () => ({}),
          onSettled: () => requestInvalidate(queryClient, [k]),
        });`,
        [],
      ],
      [
        'compliant method syntax',
        `useMutation({
          meta: { affects: AFFECTS },
          onMutate() { return {}; },
          onSettled() { requestInvalidate(queryClient, [k]); },
        });`,
        [],
      ],
      [
        'success and error both settle',
        `useMutation({
          meta: { affects },
          async onMutate() {},
          onSuccess: () => { requestInvalidate(queryClient, [k]); },
          onError: () => { requestInvalidate(queryClient, [k]); },
        });`,
        [],
      ],
      [
        'method onMutate without meta or settle',
        `useMutation({
          onMutate() { /* requestInvalidate(queryClient, [k]) */ return 'meta: { affects }'; },
          onSettled: () => queryClient.invalidateQueries({ queryKey: k }),
        });`,
        ['meta.affects', 'requestInvalidate on success and failure'],
      ],
      [
        'settles only on success',
        `useMutation({
          meta: { affects: [k] },
          onMutate: async () => ({}),
          onSuccess: () => requestInvalidate(queryClient, [k]),
        });`,
        ['requestInvalidate on success and failure'],
      ],
      [
        'server-confirmed without affects',
        `useMutation({
          mutationFn: save,
          onSettled: () => requestInvalidate(queryClient, [k]),
        });`,
        [],
      ],
      [
        'server-confirmed affects without a full-response install',
        `useMutation({
          meta: { affects: [k] },
          mutationFn: save,
          onSettled: () => requestInvalidate(queryClient, [k]),
        });`,
        ['server-confirmed meta.affects needs installOrRefetch'],
      ],
      [
        'server-confirmed affects installing through a same-file wrapper',
        `function installTree(qc, data) { installOrRefetch(qc, KEY, data); }
        useMutation({
          meta: { affects: [KEY] },
          mutationFn: save,
          onSuccess: (data) => installTree(queryClient, data),
          onSettled: () => requestInvalidate(queryClient, [KEY]),
        });`,
        [],
      ],
      [
        'handler passed by reference',
        `useMutation({
          meta: { affects: [k] },
          onMutate: async () => ({}),
          onSettled: settle,
        });`,
        ['requestInvalidate on success and failure'],
      ],
    ];
    for (const [label, source, missing] of cases) {
      const found = findViolations(`${label}.ts`, source);
      expect(
        found.flatMap((v) => v.missing),
        label
      ).toEqual(missing);
    }
  });
});
