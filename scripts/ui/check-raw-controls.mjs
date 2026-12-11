/**
 * Blocks new raw UI elements in the Control Hub and the shared components
 * (run in CI and via `pnpm ui:guard`). Rules, scanned with the TypeScript parser so strings,
 * comments and JSX text never match:
 *
 *   controls        `apps/web/src`: raw `<button>`, `<input>`, `<select>`, `<textarea>`. Use the
 *                   shared components (`Button`, `Input`, `Select`, `Textarea`, `FilterSearchInput`,
 *                   `FilterSelect`, ...; see `.github/skills/reuse-existing-ui/SKILL.md`).
 *                   `<input type="hidden">` is allowed.
 *   ui-controls     The same elements in `packages/ui/src/components` (not `packages/ui/src/primitives`,
 *                   which wrap the raw elements).
 *   native-dialogs  Calls to the browser's `confirm`, `alert` or `prompt` in both directories:
 *                   bare, or on `window` / `globalThis` / `self` (including `window?.confirm(x)`,
 *                   `window['confirm'](x)` and `(window as Window).confirm(x)`). Use
 *                   `ConfirmActionDialog`, `Dialog`, or a toast. A local function or variable with the
 *                   same name is not the browser dialog.
 *   details         A raw `<details>` element in both directories. Use the shared disclosure components.
 *
 * When a native element is the better fit (no shared component covers it), put a comment
 * `ui-guard-allow: <reason>` on the line above it (a JSX comment in markup).
 *
 * Files that predate a rule are listed with their count in scripts/ui/raw-controls-baseline.json
 * (one section per rule). A file may never exceed its count, and new files start at zero.
 * When you convert elements, lower the count (or remove the file).
 *
 * The baseline can only go down. The candidate baseline is compared with the one at the merge base
 * with the base ref: `UI_GUARD_BASE_REF` (CI's Code Quality job passes its BASE through
 * `pnpm precheck`: the PR base branch, or the previous commit on a push), else
 * `origin/$GITHUB_BASE_REF`, else `origin/main` outside CI. A higher count or a new file fails the
 * check, including after `--write-baseline`. A section that is new on the PR (missing at the base)
 * is compared with a scan of the base tree; so is every section when the base commit predates the
 * baseline file. If the base ref cannot be resolved, CI (`CI=true`) fails and
 * prints the ref and the git error; locally the comparison is skipped with a warning (and
 * `--write-baseline` says it wrote without comparing).
 *
 *   pnpm ui:guard                     # check
 *   pnpm ui:guard -- --write-baseline # reset the baseline; refuses to raise a count over the base
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const rootDir = process.cwd();
const baselineRelative = 'scripts/ui/raw-controls-baseline.json';
const baselinePath = path.join(rootDir, baselineRelative);
const writeBaseline = process.argv.includes('--write-baseline');

const RAW_CONTROLS = new Set(['button', 'input', 'select', 'textarea']);
const NATIVE_DIALOGS = new Set(['confirm', 'alert', 'prompt']);
const BROWSER_GLOBALS = new Set(['window', 'globalThis', 'self']);

/** Strips parentheses and type assertions: `(window as Window)` -> `window`. */
function unwrap(node) {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isHiddenInput(node) {
  const attribute = node.attributes.properties.find(
    (property) => ts.isJsxAttribute(property) && property.name.getText() === 'type'
  );
  const value = attribute?.initializer;
  if (!value) return false;
  const literal = ts.isJsxExpression(value) && value.expression ? unwrap(value.expression) : value;
  return (
    (ts.isStringLiteral(literal) || ts.isNoSubstitutionTemplateLiteral(literal)) &&
    literal.text === 'hidden'
  );
}

/** JSX opening/self-closing element names matching `names`; `<input type="hidden">` is skipped. */
function jsxElements(names) {
  return (sourceFile) => {
    const found = [];
    const visit = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(sourceFile);
        if (names.has(tag) && !(tag === 'input' && isHiddenInput(node))) {
          found.push({ node, label: `<${tag}>` });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return found;
  };
}

/** Adds every identifier bound by a declaration name or destructuring pattern. */
function bindingNames(name, out) {
  if (ts.isIdentifier(name)) out.add(name.text);
  else {
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) bindingNames(element.name, out);
    }
  }
}

const FUNCTION_LIKE = (node) =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isConstructorDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node);

/** `var` declarations and function declarations hoisted to a function or file scope. */
function collectHoisted(node, out) {
  ts.forEachChild(node, (child) => {
    if (FUNCTION_LIKE(child)) {
      if (ts.isFunctionDeclaration(child) && child.name) out.add(child.name.text);
      return;
    }
    if (ts.isVariableDeclarationList(child) && !(child.flags & ts.NodeFlags.BlockScoped)) {
      for (const declaration of child.declarations) bindingNames(declaration.name, out);
    }
    collectHoisted(child, out);
  });
}

function statementNames(statements, out) {
  for (const statement of statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        bindingNames(declaration.name, out);
      }
    } else if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name
    ) {
      out.add(statement.name.text);
    } else if (ts.isImportDeclaration(statement) && statement.importClause) {
      const { name, namedBindings } = statement.importClause;
      if (name) out.add(name.text);
      if (namedBindings && ts.isNamespaceImport(namedBindings)) out.add(namedBindings.name.text);
      if (namedBindings && ts.isNamedImports(namedBindings)) {
        for (const specifier of namedBindings.elements) out.add(specifier.name.text);
      }
    }
  }
}

/** Names that `scope` itself introduces (parameters, hoisted vars, block declarations, imports). */
function scopeNames(scope) {
  const names = new Set();
  if (ts.isSourceFile(scope)) {
    statementNames(scope.statements, names);
    collectHoisted(scope, names);
  } else if (FUNCTION_LIKE(scope)) {
    for (const parameter of scope.parameters) bindingNames(parameter.name, names);
    if ((ts.isFunctionExpression(scope) || ts.isClassExpression(scope)) && scope.name) {
      names.add(scope.name.text);
    }
    if (scope.body) collectHoisted(scope.body, names);
    if (scope.body && ts.isBlock(scope.body)) statementNames(scope.body.statements, names);
  } else if (ts.isBlock(scope) || ts.isModuleBlock(scope)) {
    statementNames(scope.statements, names);
  } else if (ts.isCaseBlock(scope)) {
    for (const clause of scope.clauses) statementNames(clause.statements, names);
  } else if (ts.isCatchClause(scope) && scope.variableDeclaration) {
    bindingNames(scope.variableDeclaration.name, names);
  } else if (
    (ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope)) &&
    scope.initializer &&
    ts.isVariableDeclarationList(scope.initializer)
  ) {
    for (const declaration of scope.initializer.declarations) bindingNames(declaration.name, names);
  } else if (ts.isClassExpression(scope) && scope.name) {
    names.add(scope.name.text);
  }
  return names;
}

/** True when `identifier` resolves to a binding in an enclosing lexical scope of the file. */
function isLocallyBound(identifier) {
  for (let node = identifier.parent; node; node = node.parent) {
    if (scopeNames(node).has(identifier.text)) return true;
  }
  return false;
}

function nativeDialogCalls(sourceFile) {
  const found = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      let name = null;
      if (ts.isIdentifier(callee)) {
        // A name bound in an enclosing scope is the file's own function, not the browser dialog.
        if (NATIVE_DIALOGS.has(callee.text) && !isLocallyBound(callee)) name = callee.text;
      } else if (ts.isPropertyAccessExpression(callee)) {
        const owner = unwrap(callee.expression);
        if (
          ts.isIdentifier(owner) &&
          BROWSER_GLOBALS.has(owner.text) &&
          !isLocallyBound(owner) &&
          NATIVE_DIALOGS.has(callee.name.text)
        ) {
          name = callee.name.text;
        }
      } else if (ts.isElementAccessExpression(callee)) {
        const owner = unwrap(callee.expression);
        const key = callee.argumentExpression;
        if (
          ts.isIdentifier(owner) &&
          BROWSER_GLOBALS.has(owner.text) &&
          !isLocallyBound(owner) &&
          (ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) &&
          NATIVE_DIALOGS.has(key.text)
        ) {
          name = key.text;
        }
      }
      if (name) found.push({ node, label: `${name}()` });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

const WEB = 'apps/web/src';
const UI_COMPONENTS = 'packages/ui/src/components';

/** Each rule: the baseline section it uses, where it looks, and how it finds matches. */
const rules = [
  {
    id: 'controls',
    key: 'legacyFiles',
    dirs: [WEB],
    extensions: ['.tsx'],
    prefilter: /<(?:button|input|select|textarea)\b/,
    find: jsxElements(RAW_CONTROLS),
    hint: 'New raw form controls. Use the shared components instead (see .github/skills/reuse-existing-ui/SKILL.md)',
  },
  {
    id: 'ui-controls',
    key: 'legacyUiControls',
    dirs: [UI_COMPONENTS],
    extensions: ['.tsx'],
    prefilter: /<(?:button|input|select|textarea)\b/,
    find: jsxElements(RAW_CONTROLS),
    hint: 'New raw form controls in packages/ui/src/components. Build on the primitives in packages/ui/src/primitives instead',
  },
  {
    id: 'native-dialogs',
    key: 'legacyNativeDialogs',
    dirs: [WEB, UI_COMPONENTS],
    extensions: ['.ts', '.tsx'],
    prefilter: /\b(?:confirm|alert|prompt)\b/,
    find: nativeDialogCalls,
    hint: 'New browser-native confirm/alert/prompt calls. Use ConfirmActionDialog (apps/web/src/components/ConfirmActionDialog.tsx), Dialog, or a toast',
  },
  {
    id: 'details',
    key: 'legacyDetails',
    dirs: [WEB, UI_COMPONENTS],
    extensions: ['.tsx'],
    prefilter: /<details\b/,
    find: jsxElements(new Set(['details'])),
    hint: 'New raw <details>. Use the shared disclosure/collapsible components',
  },
];

function listFiles(dir, extensions) {
  const absolute = path.join(rootDir, dir);
  if (!fs.existsSync(absolute)) return [];
  return fs.readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return listFiles(relative, extensions);
    return entry.isFile() && extensions.some((extension) => entry.name.endsWith(extension))
      ? [relative]
      : [];
  });
}

function scan(file, source, rule) {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const lines = source.split('\n');
  const found = [];
  for (const { node, label } of rule.find(sourceFile)) {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
    // A deliberate native element is allowed when the line above (or the same line) says why:
    // e.g. a JSX comment "ui-guard-allow: native file picker behind FileDropZone"
    const nearby = `${lines[line - 1] ?? ''}\n${lines[line] ?? ''}`;
    if (/ui-guard-allow:\s*\S/.test(nearby)) continue;
    found.push(`${file}:${line + 1} ${label}`);
  }
  return found;
}

// rule id -> (file -> violations)
const results = new Map(rules.map((rule) => [rule.id, new Map()]));
const sources = new Map();
const scannedFiles = new Set();
for (const rule of rules) {
  for (const file of rule.dirs.flatMap((dir) => listFiles(dir, rule.extensions))) {
    scannedFiles.add(file);
    if (!sources.has(file)) sources.set(file, fs.readFileSync(path.join(rootDir, file), 'utf8'));
    const source = sources.get(file);
    results.get(rule.id).set(file, rule.prefilter.test(source) ? scan(file, source, rule) : []);
  }
}

const inCi = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';
const git = (args, input) =>
  execFileSync('git', args, {
    cwd: rootDir,
    input: input === undefined ? undefined : Buffer.from(input),
    encoding: input === undefined ? 'utf8' : 'buffer',
    maxBuffer: 1024 * 1024 * 512,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

/** Last line of git's stderr, or the command error's message when git printed nothing. */
function errorDetail(caught) {
  const stderr = String(caught?.stderr ?? '').trim();
  return (stderr || String(caught?.message ?? caught).trim()).split('\n').at(-1);
}

/**
 * The baseline at the merge base with the PR base. The ref is `UI_GUARD_BASE_REF` (CI passes the
 * base its Code Quality job selected through `pnpm precheck`), else `origin/$GITHUB_BASE_REF`, else
 * `origin/main` outside CI. Returns `{ error }` when it cannot be read.
 */
function readBase() {
  const baseRef =
    process.env.UI_GUARD_BASE_REF ||
    (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : null) ||
    (inCi ? null : 'origin/main');
  if (!baseRef) {
    return {
      ref: '(none)',
      error: 'UI_GUARD_BASE_REF is not set and this is not a pull request run',
    };
  }
  try {
    const mergeBase = git(['merge-base', 'HEAD', baseRef]).trim();
    // A base commit that predates the baseline file is valid: every section is new there.
    const hasBaseline = git(['ls-tree', mergeBase, '--', baselineRelative]).trim() !== '';
    const baseline = hasBaseline
      ? JSON.parse(git(['show', `${mergeBase}:${baselineRelative}`]))
      : {};
    return { ref: baseRef, mergeBase, baseline };
  } catch (caught) {
    return { ref: baseRef, error: errorDetail(caught) };
  }
}

/** Per-file counts for `rule` in the merge-base tree (for a rule whose section is new on this PR). */
function countsAtBase(rule, mergeBase) {
  const listing = git(['ls-tree', '-r', '-z', '--name-only', mergeBase, '--', ...rule.dirs]);
  const files = listing
    .split('\0')
    .filter((file) => rule.extensions.some((extension) => file.endsWith(extension)));
  const input = `${files.map((file) => `${mergeBase}:${file}`).join('\n')}\n`;
  const output = git(['cat-file', '--batch'], input);
  const counts = {};
  let position = 0;
  for (const file of files) {
    const lineEnd = output.indexOf(0x0a, position);
    const [, type, size] = output.toString('utf8', position, lineEnd).split(' ');
    if (type !== 'blob') {
      position = lineEnd + 1;
      continue;
    }
    const start = lineEnd + 1;
    const source = output.toString('utf8', start, start + Number(size));
    position = start + Number(size) + 1;
    if (!rule.prefilter.test(source)) continue;
    const count = scan(file, source, rule).length;
    if (count > 0) counts[file] = count;
  }
  return counts;
}

/** Entries of `candidate` that raise a count or add a file compared with the base. */
function raisedEntries(candidate, base) {
  const raised = [];
  for (const rule of rules) {
    // A section that is new on this PR is compared with a scan of the base tree.
    const baseSection = base.baseline[rule.key] ?? countsAtBase(rule, base.mergeBase);
    for (const [file, count] of Object.entries(candidate[rule.key] ?? {})) {
      const allowed = baseSection[file] ?? 0;
      if (count > allowed) raised.push(`[${rule.id}] ${file}: ${allowed} -> ${count}`);
    }
  }
  return raised;
}

function reportRaised(raised) {
  console.error(
    '\nThe baseline may only go down. These entries raise a count or add a file compared with the base branch:\n'
  );
  console.error(`  ${raised.join('\n  ')}`);
  console.error('\nFix the code instead of raising the baseline.');
}

/** The base could not be read: CI fails (and says why), a local run warns and skips. */
function unreadable(ref, detail) {
  const message = `ui:guard could not compare the baseline with the base branch (ref: ${ref}): ${detail}`;
  if (inCi) {
    console.error(
      `\n${message}\nCI needs the base to be fetched (fetch-depth: 0) and UI_GUARD_BASE_REF set.`
    );
    return { failed: true, skipped: true };
  }
  console.warn(`\nWarning: ${message}. The baseline ratchet was not checked.`);
  return { failed: false, skipped: true };
}

/** Compares `candidate` with the base. */
function checkRatchet(candidate) {
  const base = readBase();
  if (base.error) return unreadable(base.ref, base.error);
  let raised;
  try {
    raised = raisedEntries(candidate, base);
  } catch (caught) {
    return unreadable(base.ref, errorDetail(caught));
  }
  if (raised.length > 0) reportRaised(raised);
  return { failed: raised.length > 0, skipped: false };
}

if (writeBaseline) {
  const baseline = {};
  for (const rule of rules) {
    baseline[rule.key] = Object.fromEntries(
      [...results.get(rule.id)]
        .filter(([, found]) => found.length > 0)
        .map(([file, found]) => [file, found.length])
        .sort(([a], [b]) => a.localeCompare(b))
    );
  }
  const ratchet = checkRatchet(baseline);
  if (ratchet.failed) process.exit(1);
  if (ratchet.skipped) {
    console.warn('Wrote the baseline WITHOUT comparing it to the base branch; CI will compare it.');
  }
  fs.writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  console.info(
    `Wrote ${rules
      .map((rule) => `${Object.keys(baseline[rule.key]).length} ${rule.id} files`)
      .join(', ')} to ${baselineRelative}`
  );
  process.exit(0);
}

const baselineFile = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
const errors = [];
const stale = [];
let legacyCount = 0;

for (const rule of rules) {
  const baseline = baselineFile[rule.key] ?? {};
  legacyCount += Object.keys(baseline).length;
  const ruleErrors = [];
  for (const [file, found] of results.get(rule.id)) {
    const allowed = baseline[file] ?? 0;
    if (found.length > allowed) {
      ruleErrors.push(
        `${file}: ${found.length} found, ${allowed} allowed\n    ${found.join('\n    ')}`
      );
    } else if (found.length < allowed) {
      stale.push(`[${rule.id}] ${file}: now ${found.length}, baseline says ${allowed}`);
    }
  }
  for (const file of Object.keys(baseline)) {
    if (!results.get(rule.id).has(file)) {
      stale.push(`[${rule.id}] ${file}: file no longer exists`);
    }
  }
  if (ruleErrors.length > 0) errors.push({ rule, ruleErrors });
}

const ratchet = checkRatchet(baselineFile);

for (const { rule, ruleErrors } of errors) {
  console.error(`\n${rule.hint}:\n`);
  console.error(`  ${ruleErrors.join('\n  ')}`);
}
if (stale.length > 0) {
  console.error(
    '\nLegacy elements were removed. Lower or delete these entries in scripts/ui/raw-controls-baseline.json:\n'
  );
  console.error(`  ${stale.join('\n  ')}`);
}
if (errors.length > 0 || stale.length > 0 || ratchet.failed) process.exit(1);
console.info(
  `ui:guard passed (${scannedFiles.size} files, ${legacyCount} legacy entries${ratchet.skipped ? '; ratchet check skipped' : ''}).`
);
