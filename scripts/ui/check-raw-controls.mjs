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
 * with the PR base (`origin/$GITHUB_BASE_REF`, or `origin/main`; override with `UI_GUARD_BASE_REF`).
 * A higher count or a new file in any section that already exists there fails the check, including
 * after `--write-baseline`. A section missing at the base (a new rule) is skipped, and so is the
 * whole comparison when git or the base ref is unavailable.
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

/** Names the file declares itself (functions, variables, parameters, imports). */
function declaredNames(sourceFile) {
  const names = new Set();
  const visit = (node) => {
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isImportSpecifier(node) ||
        ts.isImportClause(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return names;
}

function nativeDialogCalls(sourceFile) {
  const shadowed = declaredNames(sourceFile);
  const found = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      let name = null;
      if (ts.isIdentifier(callee)) {
        // A bare call to a name this file declares is its own function, not the browser dialog.
        if (NATIVE_DIALOGS.has(callee.text) && !shadowed.has(callee.text)) name = callee.text;
      } else if (ts.isPropertyAccessExpression(callee)) {
        const owner = unwrap(callee.expression);
        if (
          ts.isIdentifier(owner) &&
          BROWSER_GLOBALS.has(owner.text) &&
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

/** The baseline at the merge base with the PR base, or null when git or the ref is unavailable. */
function baseBaseline() {
  const baseRef =
    process.env.UI_GUARD_BASE_REF ||
    (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'origin/main');
  const git = (args) =>
    execFileSync('git', args, {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  try {
    const mergeBase = git(['merge-base', 'HEAD', baseRef]).trim();
    return JSON.parse(git(['show', `${mergeBase}:${baselineRelative}`]));
  } catch {
    return null;
  }
}

/** Entries of `candidate` that raise a count or add a file compared with the base baseline. */
function raisedEntries(candidate, base) {
  const raised = [];
  for (const rule of rules) {
    const baseSection = base[rule.key];
    if (!baseSection) continue; // new rule: nothing to compare against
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
  const base = baseBaseline();
  const raised = base ? raisedEntries(baseline, base) : [];
  if (raised.length > 0) {
    reportRaised(raised);
    process.exit(1);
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

const base = baseBaseline();
const raised = base ? raisedEntries(baselineFile, base) : [];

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
if (raised.length > 0) reportRaised(raised);
if (errors.length > 0 || stale.length > 0 || raised.length > 0) process.exit(1);
console.info(
  `ui:guard passed (${scannedFiles.size} files, ${legacyCount} legacy entries${base ? '' : '; base baseline unavailable, ratchet check skipped'}).`
);
