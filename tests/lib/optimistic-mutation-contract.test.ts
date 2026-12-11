import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { queryKeys } from '@/lib/query-keys';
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
 * apps/web/src: path relative to it, method, and each call's exact arguments
 * (whitespace-normalized source text), so changing what an allowed call
 * refreshes fails the test as surely as adding a call does.
 */
const DIRECT_CALL_ALLOWLIST: ReadonlyArray<{
  file: string;
  method: 'invalidateQueries' | 'refetchQueries';
  calls: ReadonlyArray<string>;
  reason: string;
}> = [
  {
    file: 'lib/mutation-coordinator.ts',
    method: 'invalidateQueries',
    calls: ['{ queryKey: request.key }', '{ queryKey: request.key }, { cancelRefetch: false }'],
    reason: 'The coordinator itself: every coordinated refresh ends here.',
  },
  {
    file: 'app/(app)/ai-chat/conversationMessages.ts',
    method: 'refetchQueries',
    calls: ['{ queryKey: key, exact: true }'],
    reason:
      'Persisted-message handoff: forces an exact refetch of one thread even when fresh; no ' +
      'mutation writes message threads optimistically.',
  },
  {
    file: 'app/(app)/ai-chat/UnifiedAIChat.tsx',
    method: 'invalidateQueries',
    calls: ['{ queryKey: messagesKeyFor(conversation), exact: true }'],
    reason:
      'Exact invalidation of one message thread after a turn is saved; the coordinator has ' +
      'no exact-key mode and nothing writes threads optimistically.',
  },
];

/**
 * Keys in optimistic mutations whose path can't be evaluated statically (they
 * come from mutate variables, a rollback context, a parameter or an import),
 * as `file affects|writes <expression>`. Listed so they are reviewed, not
 * silently passed. Each entry's note says whether it is an OPTIMISTIC write or a
 * rollback restore, and names the declaration that covers it; re-check the note
 * whenever an entry is added or changes.
 */
const UNRESOLVED_KEYS: ReadonlyArray<string> = [
  // rollback restores of getQueriesData(['directory']) snapshots; covered by DIRECTORY_AFFECTS (directory.all).
  'app/(app)/(admin)/admin/directory/page.tsx writes queryKey x4',
  // template rollback, offboarding.template(); covered by OFFBOARDING_TEMPLATE_AFFECTS.
  'components/admin/OffboardingChecklistDialog.tsx writes context.queryKey',
  // rollback restores of OFFBOARDING_LIST_QUERY_KEY snapshots; covered by OFFBOARDING_AFFECTS (offboarding.all).
  'components/admin/OffboardingChecklistDialog.tsx writes queryKey x3',
  // rollbacks to onboarding.checklist(id); covered by CHECKLIST_AFFECTS (onboarding.checklists()).
  'components/admin/OnboardingChecklistDialog.tsx writes context.queryKey x4',
  // OPTIMISTIC write (onMutate) and its rollbacks to uhp.volumePointsPeriod(from, to), passed in through mutate; covered by VOLUME_POINTS_AFFECTS (uhp.volumePoints()).
  'components/uhp/UhpVolumePointsPage.tsx writes queryKey x8',
  // delete rollback of getQueriesData(CLIENTS_FAMILY) snapshots; covered by CLIENT_LIST_AFFECTS (uhp.clientsAll()).
  'components/uhp/uhpClientListCache.ts writes key',
  // OPTIMISTIC write: the create's temporary row in uhp.clients(filters), passed in through mutate; covered by CLIENT_LIST_AFFECTS (uhp.clientsAll()).
  'components/uhp/uhpClientListCache.ts writes listKey',
  // rollback restores of aiKnowledge.sources() snapshots; covered by AI_SOURCES_AFFECTS.
  'hooks/useAISources.ts writes key x2',
  // OPTIMISTIC comment swap and rollback in announcements.comments(id); covered by ANNOUNCEMENTS_AFFECTS (announcements.all).
  'hooks/useAnnouncementComments.ts writes context.queryKey x2',
  // rollback restores of announcements.all snapshots; covered by ANNOUNCEMENTS_AFFECTS.
  'hooks/useAnnouncementStars.ts writes key x2',
  // rollback restores of aiKnowledge.conversationsList() snapshots; covered by CONVERSATIONS_AFFECTS.
  'hooks/useConversations.ts writes key x2',
  // rollback restore of reports.all snapshots; covered by REPORTS_AFFECTS.
  'hooks/useDeleteReport.ts writes key',
  // rollback restores of expenseKeys.lists() snapshots; covered by EXPENSES_AFFECTS (expenseKeys.all).
  'hooks/useExpenses.ts writes key x2',
  // rollback restores of applications.all snapshots; covered by APPLICATIONS_AFFECTS.
  'hooks/useJobMutations.ts writes key x2',
  // rollback restore of announcements.all snapshots; covered by ANNOUNCEMENTS_AFFECTS.
  'hooks/useMarkAnnouncementRead.ts writes key',
  // rollback to notificationPreferenceKeys.user(id); covered by NOTIFICATION_PREFERENCES_AFFECTS (.all).
  'hooks/useNotificationPreferences.ts writes context.queryKey',
  // rollback restores of notifications.lists() snapshots; covered by NOTIFICATIONS_AFFECTS (notifications.all).
  'hooks/useNotifications.ts writes key x3',
  // rollback restores of paTasks.lists() snapshots; covered by PA_TASKS_AFFECTS (paTasks.all).
  'hooks/usePaTasks.ts writes key x2',
  // rollback restores of projects.lists() and workTracker.all snapshots; covered by PROJECTS_AFFECTS.
  'hooks/useProjects.ts writes key x2',
  // rollback restore of announcements.all snapshots; covered by ANNOUNCEMENTS_AFFECTS.
  'hooks/usePublishAnnouncement.ts writes key',
  // rollback restore of resources.all snapshots; covered by RESOURCES_AFFECTS.
  'hooks/useResources.ts writes key',
  // rollback restore of reports.all snapshots; covered by REPORTS_AFFECTS.
  'hooks/useRestoreReport.ts writes key',
  // rollback restores of revenueForecast.entriesAll() snapshots; covered by REVENUE_FORECAST_AFFECTS (revenueForecast.all).
  'hooks/useRevenueForecastEntries.ts writes key x3',
  // rollback restores of revenueForecast.goalsAll() snapshots; covered by REVENUE_FORECAST_AFFECTS (revenueForecast.all).
  'hooks/useRevenueForecastGoals.ts writes key x2',
  // OPTIMISTIC comment swap and rollback in tasks.comments(id); covered by TASK_COMMENTS_AFFECTS (tasks.commentsAll()).
  'hooks/useTaskComments.ts writes context.queryKey x2',
  // OPTIMISTIC comment swap and rollback in tickets.comments(id); covered by TICKET_COMMENTS_AFFECTS (tickets.commentsAll()).
  'hooks/useTickets.ts writes context.queryKey x2',
  // rollback restores of tasks.lists() and workTracker.all snapshots; covered by TASK_AFFECTS.
  'hooks/useUpdateTask.ts writes key x4',
  // createOptimisticMutation's affects, built from its callers' keys; each caller's own declaration is checked.
  'lib/mutation-helpers.ts affects affectedKeys',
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

function bindsName(name: ts.BindingName, text: string): boolean {
  if (ts.isIdentifier(name)) return name.text === text;
  return name.elements.some(
    (element) => !ts.isOmittedExpression(element) && bindsName(element.name, text)
  );
}

const NOT_CONST = Symbol('not-const');

/**
 * The initializer of the `const`/`let` an identifier refers to, found through
 * enclosing scopes (so an inner `queryKey` shadows an outer one). NOT_CONST
 * when it names a parameter or a destructured binding; undefined when it is
 * not declared in this file (an import or a global).
 */
function lookupDeclaration(
  identifier: ts.Identifier
): ts.Expression | typeof NOT_CONST | undefined {
  const text = identifier.text;
  for (let scope: ts.Node | undefined = identifier.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope)) {
      if (scope.parameters.some((parameter) => bindsName(parameter.name, text))) return NOT_CONST;
    }
    if (ts.isForOfStatement(scope) || ts.isForInStatement(scope)) {
      const initializer = scope.initializer;
      if (
        ts.isVariableDeclarationList(initializer) &&
        initializer.declarations.some((declaration) => bindsName(declaration.name, text))
      ) {
        return NOT_CONST;
      }
    }
    if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isModuleBlock(scope)) {
      for (const statement of scope.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (!bindsName(declaration.name, text)) continue;
          return ts.isIdentifier(declaration.name) && declaration.initializer
            ? declaration.initializer
            : NOT_CONST;
        }
      }
    }
  }
  return undefined;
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

// ── Key paths ───────────────────────────────────────────────────────────────
//
// Keys are compared by path, not by domain: each key expression is evaluated
// against the real `queryKeys` factory (or a same-file `...Keys` object, const
// or array literal). A value the parser can't know (a hook argument, a
// variable from `mutate`) becomes a wildcard segment that matches anything. A
// key whose prefix can't be known at all is unresolved and listed by the
// "unresolved keys" test rather than silently passing.

/** A segment that matches any segment (an argument the parser can't know). */
const WILDCARD = '\u0000*';
const UNRESOLVED = Symbol('unresolved');

class LocalObject {
  constructor(readonly node: ts.ObjectLiteralExpression) {}
}
class LocalFunction {
  constructor(readonly node: ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration) {}
}

interface Scope {
  /** Parameters of a same-file key factory being evaluated, by name. */
  bindings: ReadonlyMap<string, unknown>;
}

/** A value usable as a key segment; anything unknowable becomes a wildcard. */
function asSegment(value: unknown): unknown {
  return value === UNRESOLVED || value instanceof LocalObject || value instanceof LocalFunction
    ? WILDCARD
    : value;
}

function callLocal(fn: LocalFunction, args: Array<unknown>, scope: Scope, depth: number): unknown {
  const bindings = new Map(scope.bindings);
  fn.node.parameters.forEach((parameter, index) => {
    if (!ts.isIdentifier(parameter.name)) return;
    let value = args[index];
    if (value === undefined && parameter.initializer) {
      value = asSegment(evaluate(parameter.initializer, scope, depth + 1));
    }
    bindings.set(parameter.name.text, value);
  });
  const inner: Scope = { bindings };
  const body = fn.node.body;
  if (!body) return UNRESOLVED;
  if (!ts.isBlock(body)) return evaluate(body, inner, depth + 1);
  const [only] = body.statements;
  return body.statements.length === 1 && only && ts.isReturnStatement(only) && only.expression
    ? evaluate(only.expression, inner, depth + 1)
    : UNRESOLVED;
}

/** Evaluates a key expression statically; UNRESOLVED when it can't. */
function evaluate(expression: ts.Expression, scope: Scope, depth = 0): unknown {
  if (depth > 12) return UNRESOLVED;
  const node = unwrap(expression);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isTemplateExpression(node)) return WILDCARD;
  if (ts.isIdentifier(node)) {
    if (scope.bindings.has(node.text)) return scope.bindings.get(node.text);
    if (node.text === 'undefined') return undefined;
    if (node.text === 'queryKeys') return queryKeys;
    const initializer = lookupDeclaration(node);
    return initializer && initializer !== NOT_CONST
      ? evaluate(initializer, { bindings: new Map() }, depth + 1)
      : UNRESOLVED;
  }
  if (ts.isObjectLiteralExpression(node)) return new LocalObject(node);
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return new LocalFunction(node);
  if (ts.isPropertyAccessExpression(node)) {
    const target = evaluate(node.expression, scope, depth + 1);
    const name = node.name.text;
    if (target instanceof LocalObject) {
      const member = findMember(target.node, name);
      if (member && ts.isMethodDeclaration(member)) return new LocalFunction(member);
      if (member && ts.isPropertyAssignment(member)) {
        return evaluate(member.initializer, scope, depth + 1);
      }
      return UNRESOLVED;
    }
    if (target === null || target === undefined || target === UNRESOLVED) return UNRESOLVED;
    if (target === WILDCARD || target instanceof LocalFunction) return UNRESOLVED;
    if (typeof target !== 'object' && typeof target !== 'function') return UNRESOLVED;
    const value: unknown = Reflect.get(target, name);
    return value === undefined ? UNRESOLVED : value;
  }
  if (ts.isCallExpression(node)) {
    const callee = evaluate(node.expression, scope, depth + 1);
    const args = node.arguments.map((argument) => asSegment(evaluate(argument, scope, depth + 1)));
    if (callee instanceof LocalFunction) return callLocal(callee, args, scope, depth);
    if (typeof callee !== 'function') return UNRESOLVED;
    try {
      return Reflect.apply(callee, undefined, args);
    } catch {
      return UNRESOLVED;
    }
  }
  if (ts.isArrayLiteralExpression(node)) {
    const items: Array<unknown> = [];
    for (const element of node.elements) {
      if (ts.isSpreadElement(element)) {
        const spread = evaluate(element.expression, scope, depth + 1);
        if (!Array.isArray(spread)) return UNRESOLVED;
        items.push(...spread);
      } else {
        items.push(asSegment(evaluate(element, scope, depth + 1)));
      }
    }
    return items;
  }
  if (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    const left = evaluate(node.left, scope, depth + 1);
    if (left === UNRESOLVED || left === WILDCARD) return WILDCARD;
    const fallsThrough =
      node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        ? left === null || left === undefined
        : !left;
    return fallsThrough ? evaluate(node.right, scope, depth + 1) : left;
  }
  return UNRESOLVED;
}

/** The key path an expression evaluates to, or null when it can't be known. */
function keyPath(expression: ts.Expression): ReadonlyArray<unknown> | null {
  const value = evaluate(expression, { bindings: new Map() });
  return Array.isArray(value) ? value : null;
}

function segmentText(segment: unknown): string {
  return JSON.stringify(segment) ?? 'undefined';
}

/**
 * Whether a declared `affects` path covers a written key: it is equal to, or a
 * prefix of, the written path. Overlap is not enough: declaring a filtered child
 * list does not cover a write through the whole family. A declared segment the
 * parser could not resolve (a parameter) matches anything; a written segment it
 * could not resolve is covered only by an equally unresolved or shorter
 * declaration, since the write may touch any value there.
 */
function declaredCovers(
  declared: ReadonlyArray<unknown>,
  written: ReadonlyArray<unknown>
): boolean {
  return (
    declared.length <= written.length &&
    declared.every((segment, index) => {
      const declaredText = segmentText(segment);
      const writtenText = segmentText(written[index]);
      return declaredText.includes(WILDCARD) || declaredText === writtenText;
    })
  );
}

function pathText(key: ReadonlyArray<unknown>): string {
  return `[${key.map((segment) => (segment === WILDCARD ? '*' : segmentText(segment))).join(', ')}]`;
}

function expressionText(node: ts.Node): string {
  return node.getText().replace(/\s+/g, ' ');
}

/** The key expressions an `affects` (or key list) expression lists. */
function keyList(expression: ts.Expression, depth = 0): Array<ts.Expression> | null {
  if (depth > 6) return null;
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) {
    const initializer = lookupDeclaration(node);
    return initializer && initializer !== NOT_CONST ? keyList(initializer, depth + 1) : null;
  }
  if (!ts.isArrayLiteralExpression(node)) return null;
  const keys: Array<ts.Expression> = [];
  for (const element of node.elements) {
    if (ts.isSpreadElement(element)) {
      const spread = keyList(element.expression, depth + 1);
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

interface KeyAnalysis {
  problems: Array<string>;
  unresolved: Array<string>;
}

function keyProblems(
  object: ts.ObjectLiteralExpression,
  functions: ReadonlyMap<string, ts.Node>
): KeyAnalysis {
  const result: KeyAnalysis = { problems: [], unresolved: [] };
  const meta = findMember(object, 'meta');
  if (!meta || !ts.isPropertyAssignment(meta) || !ts.isObjectLiteralExpression(meta.initializer)) {
    return result;
  }
  const affectsMember = findMember(meta.initializer, 'affects');
  const affectsExpression =
    affectsMember && ts.isPropertyAssignment(affectsMember)
      ? affectsMember.initializer
      : affectsMember && ts.isShorthandPropertyAssignment(affectsMember)
        ? affectsMember.name
        : null;
  if (!affectsExpression) return result;
  const declared = keyList(affectsExpression);
  if (!declared) {
    result.unresolved.push(`affects ${expressionText(affectsExpression)}`);
    return result;
  }
  if (declared.length === 0) {
    result.problems.push('non-empty meta.affects');
    return result;
  }
  const declaredPaths: Array<ReadonlyArray<unknown>> = [];
  for (const key of declared) {
    const resolved = keyPath(key);
    if (resolved) declaredPaths.push(resolved);
    else result.unresolved.push(`affects ${expressionText(key)}`);
  }
  const everyDeclaredResolved = declaredPaths.length === declared.length;
  const bodies = HANDLERS.map((name) => handlerBody(findMember(object, name))).filter(
    (body): body is ts.Node => body !== null
  );
  const missing = new Set<string>();
  for (const key of writtenKeys(bodies, functions)) {
    const written = keyPath(key);
    if (!written) {
      result.unresolved.push(`writes ${expressionText(key)}`);
      continue;
    }
    if (declaredPaths.some((declaredPath) => declaredCovers(declaredPath, written))) continue;
    if (everyDeclaredResolved) missing.add(`${pathText(written)} in meta.affects`);
    else result.unresolved.push(`writes ${expressionText(key)} (affects partly unresolved)`);
  }
  result.problems.push(...[...missing].sort());
  return result;
}

interface Violation {
  file: string;
  line: number;
  missing: Array<string>;
}

interface FileAnalysis {
  violations: Array<Violation>;
  /**
   * `file affects|writes <expression>` (with ` xN` when repeated) for keys whose
   * path can't be known statically.
   */
  unresolved: Array<string>;
}

function analyze(file: string, source: string): FileAnalysis {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const violations: Array<Violation> = [];
  const unresolved = new Map<string, number>();
  const normalized = file.split(path.sep).join('/');
  const installers = installerNames(sourceFile);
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
        const keys = keyProblems(node, functions);
        missing.push(...keys.problems);
        for (const entry of keys.unresolved) {
          const label = `${normalized} ${entry}`;
          unresolved.set(label, (unresolved.get(label) ?? 0) + 1);
        }
        if (missing.length > 0) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(onMutate.getStart());
          violations.push({ file, line: line + 1, missing });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return {
    violations,
    unresolved: [...unresolved].map(([label, count]) => (count > 1 ? `${label} x${count}` : label)),
  };
}

function findViolations(file: string, source: string): Array<Violation> {
  return analyze(file, source).violations;
}

/** Source text with whitespace collapsed and trailing commas dropped. */
function normalizedText(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/,\s*([}\])])/g, ' $1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The direct-call method a callee names: `x.invalidateQueries` or `x['invalidateQueries']`. */
function directMethod(callee: ts.Expression): string | null {
  if (ts.isPropertyAccessExpression(callee) && DIRECT_METHODS.has(callee.name.text)) {
    return callee.name.text;
  }
  if (ts.isElementAccessExpression(callee)) {
    const argument = unwrap(callee.argumentExpression);
    if (
      (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) &&
      DIRECT_METHODS.has(argument.text)
    ) {
      return argument.text;
    }
  }
  return null;
}

interface DirectCall {
  method: string;
  /** The call's arguments as normalized source text. */
  args: string;
}

/** Direct invalidateQueries/refetchQueries calls, property or bracket form. */
function directCalls(file: string, source: string): Array<DirectCall> {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const found: Array<DirectCall> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const method = directMethod(node.expression);
      if (method) {
        const args = node.arguments.map((argument) => argument.getText()).join(', ');
        found.push({ method, args: normalizedText(args) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/** Direct calls the allowlist does not cover exactly, as `file method(args)`. */
function directCallViolations(file: string, source: string): Array<string> {
  const normalized = file.split(path.sep).join('/');
  const remaining = DIRECT_CALL_ALLOWLIST.filter((entry) => entry.file === normalized).flatMap(
    (entry) => entry.calls.map((args) => `${entry.method}(${args})`)
  );
  const problems: Array<string> = [];
  for (const call of directCalls(file, source)) {
    const signature = `${call.method}(${call.args})`;
    const index = remaining.indexOf(signature);
    if (index >= 0) remaining.splice(index, 1);
    else problems.push(`${normalized} ${signature}`);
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

  it('lists every key whose path the contract cannot check', () => {
    const files = sourceFiles(ROOT).filter((file) =>
      /\bonMutate\b/.test(readFileSync(file, 'utf8'))
    );
    const unresolved = files
      .flatMap((file) => analyze(path.relative(ROOT, file), readFileSync(file, 'utf8')).unresolved)
      .sort();
    // Not checked against meta.affects: these keys come from mutate variables, a
    // rollback context, a parameter or an import. A new entry here needs a look.
    expect(unresolved).toEqual(UNRESOLVED_KEYS);
  });

  it('no file calls invalidateQueries or refetchQueries outside the coordinator and allowlist', () => {
    const files = sourceFiles(ROOT).filter((file) => !/\.(test|spec)\.tsx?$/.test(file));
    const violations = files.flatMap((file) =>
      directCallViolations(path.relative(ROOT, file), readFileSync(file, 'utf8'))
    );
    expect(violations).toEqual([]);
    // Every allowlisted call still exists exactly as pinned, so the list stays small and true.
    for (const entry of DIRECT_CALL_ALLOWLIST) {
      const source = readFileSync(path.join(ROOT, entry.file), 'utf8');
      const actual = directCalls(entry.file, source)
        .filter((call) => call.method === entry.method)
        .map((call) => call.args);
      expect(actual, entry.file).toEqual(entry.calls);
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
      'hooks/useThing.ts invalidateQueries({ queryKey: queryKeys.tasks.all })',
      'hooks/useThing.ts refetchQueries({ queryKey: k })',
    ]);
  });

  it('fails a bracket-form direct call', () => {
    const source = `
      void queryClient['invalidateQueries']({ queryKey: queryKeys.tasks.all });
      await client["refetchQueries"]({ queryKey: k });
      void client[\`invalidateQueries\`]();`;
    expect(directCallViolations(path.join('hooks', 'useThing.ts'), source)).toEqual([
      'hooks/useThing.ts invalidateQueries({ queryKey: queryKeys.tasks.all })',
      'hooks/useThing.ts refetchQueries({ queryKey: k })',
      'hooks/useThing.ts invalidateQueries()',
    ]);
  });

  it('pins each allowlisted call by its arguments, not by a count', () => {
    const file = path.join('app', '(app)', 'ai-chat', 'UnifiedAIChat.tsx');
    // The pinned call, reformatted across lines with a trailing comma, still matches.
    expect(
      directCallViolations(
        file,
        `void queryClient.invalidateQueries({
          queryKey: messagesKeyFor(conversation),
          exact: true,
        });`
      )
    ).toEqual([]);
    // Same file, same method, same count, but a broader key: fails.
    expect(
      directCallViolations(file, 'void queryClient.invalidateQueries({ queryKey: ["messages"] });')
    ).toEqual([
      'app/(app)/ai-chat/UnifiedAIChat.tsx invalidateQueries({ queryKey: ["messages"] })',
    ]);
    // A second copy of the pinned call exceeds the allowance.
    const pinned =
      'void queryClient.invalidateQueries({ queryKey: messagesKeyFor(conversation), exact: true });';
    expect(directCallViolations(file, `${pinned}\n${pinned}`)).toEqual([
      'app/(app)/ai-chat/UnifiedAIChat.tsx invalidateQueries({ queryKey: messagesKeyFor(conversation), exact: true })',
    ]);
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
        ['["work-tracker"] in meta.affects'],
      ],
      [
        'same domain, different prefix',
        `const CLIENT_DETAIL_AFFECTS = [queryKeys.uhp.clientDetails()];
        useMutation({
          meta: { affects: CLIENT_DETAIL_AFFECTS },
          onMutate: () => qc.setQueriesData({ queryKey: queryKeys.uhp.clientsAll() }, patch),
          onSettled: () => requestInvalidate(qc, CLIENT_DETAIL_AFFECTS),
        });`,
        ['["uhp", "clients"] in meta.affects'],
      ],
      [
        // Overlap is not coverage: the filtered child list is a prefix-overlap of the
        // family, but the write reaches every filter set, so the family must be declared.
        'a filtered child list declared, a write through the whole family',
        `const ACTIVE_LIST_AFFECTS = [queryKeys.uhp.clients({ outreachResult: 'replied' })];
        useMutation({
          meta: { affects: ACTIVE_LIST_AFFECTS },
          onMutate: () => qc.setQueriesData({ queryKey: queryKeys.uhp.clientsAll() }, patch),
          onSettled: () => requestInvalidate(qc, ACTIVE_LIST_AFFECTS),
        });`,
        ['["uhp", "clients"] in meta.affects'],
      ],
      [
        // A key built from an unknown argument may be any value, so a concrete child
        // declaration does not cover it either.
        'a concrete child declared, a write through an unknown argument',
        `useMutation({
          meta: { affects: [queryKeys.uhp.client('c-1')] },
          onMutate: () => qc.setQueryData(queryKeys.uhp.client(id), next),
          onSettled: () => requestInvalidate(qc, [queryKeys.uhp.client('c-1')]),
        });`,
        ['["uhp", "client", *] in meta.affects'],
      ],
      [
        'a parameterised key under its declared family prefix',
        `const CLIENTS_FAMILY = queryKeys.uhp.clientsAll();
        const ROW_AFFECTS = [CLIENTS_FAMILY, queryKeys.uhp.clientDetails()];
        useMutation({
          meta: { affects: ROW_AFFECTS },
          onMutate: () => {
            qc.setQueriesData({ queryKey: CLIENTS_FAMILY }, patch);
            qc.setQueryData(queryKeys.uhp.clients(filters), next);
            qc.setQueryData(queryKeys.uhp.client(id), next);
          },
          onSettled: () => requestInvalidate(qc, ROW_AFFECTS),
        });`,
        [],
      ],
      [
        'an inner key shadows an outer one of the same name',
        `const queryKey = queryKeys.onboarding.checklist(employeeId);
        useMutation({
          meta: { affects: [queryKeys.onboarding.templates()] },
          onMutate: () => {
            const queryKey = queryKeys.onboarding.template(scope);
            qc.setQueryData(queryKey, next);
          },
          onSettled: () => requestInvalidate(qc, [queryKeys.onboarding.templates()]),
        });`,
        [],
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
      '["work-tracker"] in meta.affects'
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
