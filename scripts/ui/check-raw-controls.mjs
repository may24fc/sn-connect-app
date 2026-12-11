/**
 * Blocks new raw UI elements in the Control Hub and the shared components
 * (run in CI and via `pnpm ui:guard`). Three rules, scanned in `apps/web/src` and
 * `packages/ui/src/components` (not `packages/ui/src/primitives`, which wrap the raw elements):
 *
 *   controls       Raw `<button>`, `<input>`, `<select>`, `<textarea>`. Use the shared components
 *                  (`Button`, `Input`, `Select`, `Textarea`, `FilterSearchInput`, `FilterSelect`, ...;
 *                  see `.github/skills/reuse-existing-ui/SKILL.md`). `<input type="hidden">` is allowed.
 *   native-dialogs `window.confirm(`, `window.alert(`, `window.prompt(` and the bare `confirm(`,
 *                  `alert(`, `prompt(`. Use `ConfirmActionDialog`, `Dialog`, or a toast.
 *   details        Raw `<details>`. Use the shared disclosure/collapsible components.
 *
 * When a native element is the better fit (no shared component covers it), put a comment
 * `ui-guard-allow: <reason>` on the line above it (a JSX comment in markup).
 *
 * Files that predate a rule are listed with their count in scripts/ui/raw-controls-baseline.json
 * (one section per rule). A file may never exceed its count, and new files start at zero.
 * When you convert elements, lower the count (or remove the file).
 *
 *   pnpm ui:guard                     # check
 *   pnpm ui:guard -- --write-baseline # only when intentionally resetting the baseline
 */
import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();
const scanDirs = ['apps/web/src', 'packages/ui/src/components'];
const baselinePath = path.join(rootDir, 'scripts', 'ui', 'raw-controls-baseline.json');
const writeBaseline = process.argv.includes('--write-baseline');

const RAW_CONTROL = /<(button|input|select|textarea)\b/g;
const RAW_DETAILS = /<(details)\b/g;
// `window.confirm(`, `globalThis.alert(` and bare `prompt(`; a member call such as `dialog.confirm(`
// or a name such as `onConfirm(` is not matched.
const NATIVE_DIALOG = /(?<![\w$.])(?:(?:window|globalThis)\.)?(confirm|alert|prompt)\s*\(/g;

/** Each rule: the baseline section it uses, the files it reads, and how it finds matches. */
const rules = [
  {
    id: 'controls',
    key: 'legacyFiles',
    extensions: ['.tsx'],
    pattern: RAW_CONTROL,
    skip: ({ tag, attributes }) => tag === 'input' && /\btype=["']hidden["']/.test(attributes),
    hint: 'New raw form controls. Use the shared components instead (see .github/skills/reuse-existing-ui/SKILL.md)',
  },
  {
    id: 'native-dialogs',
    key: 'legacyNativeDialogs',
    extensions: ['.ts', '.tsx'],
    pattern: NATIVE_DIALOG,
    skip: ({ before, line }) =>
      // A local function named `confirm` is a declaration, not the browser dialog.
      /\bfunction\s*\*?\s+$/.test(before) || /^\s*(\/\/|\/\*|\*)/.test(line),
    hint: 'New browser-native confirm/alert/prompt calls. Use ConfirmActionDialog (apps/web/src/components/ConfirmActionDialog.tsx), Dialog, or a toast',
  },
  {
    id: 'details',
    key: 'legacyDetails',
    extensions: ['.tsx'],
    pattern: RAW_DETAILS,
    skip: () => false,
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

function findViolations(file, source, rule) {
  const found = [];
  for (const match of source.matchAll(rule.pattern)) {
    const before = source.slice(0, match.index);
    const lines = before.split('\n');
    const lineNumber = lines.length;
    const line = source.split('\n')[lineNumber - 1] ?? '';
    // Attributes run until the next tag; `type="hidden"` inputs carry form values only.
    const rest = source.slice(match.index + match[0].length);
    const attributes = rest.slice(0, rest.search(/<|$/));
    if (rule.skip({ tag: match[1], attributes, before, line })) continue;
    // A deliberate native element is allowed when the line above (or the same line) says why:
    // e.g. a JSX comment "ui-guard-allow: native file picker behind FileDropZone"
    const nearby = `${lines.at(-2) ?? ''}\n${lines.at(-1)}`;
    if (/ui-guard-allow:\s*\S/.test(nearby)) continue;
    found.push(
      `${file}:${lineNumber} ${rule.id === 'native-dialogs' ? `${match[1]}()` : `<${match[1]}>`}`
    );
  }
  return found;
}

// rule id -> (file -> violations)
const results = new Map(rules.map((rule) => [rule.id, new Map()]));
const sources = new Map();
const readSource = (file) => {
  if (!sources.has(file)) sources.set(file, fs.readFileSync(path.join(rootDir, file), 'utf8'));
  return sources.get(file);
};
const scannedFiles = new Set();
for (const rule of rules) {
  const files = scanDirs.flatMap((dir) => listFiles(dir, rule.extensions));
  for (const file of files) {
    scannedFiles.add(file);
    results.get(rule.id).set(file, findViolations(file, readSource(file), rule));
  }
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
  fs.writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  console.info(
    `Wrote ${rules
      .map((rule) => `${Object.keys(baseline[rule.key]).length} ${rule.id} files`)
      .join(', ')} to ${path.relative(rootDir, baselinePath)}`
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
if (errors.length > 0 || stale.length > 0) process.exit(1);
console.info(`ui:guard passed (${scannedFiles.size} files, ${legacyCount} legacy entries).`);
