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
 * Files are parsed with the TypeScript compiler, so comments and strings never
 * count, and handlers must be inline functions (a handler passed by reference
 * cannot be checked and is reported).
 */

const ROOT = path.resolve(__dirname, '../../apps/web/src');
const COORDINATOR_SETTLE = 'requestInvalidate';
const FULL_RESPONSE_INSTALL = 'installOrRefetch';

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
