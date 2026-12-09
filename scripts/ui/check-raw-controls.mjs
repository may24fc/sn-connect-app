/**
 * Blocks new raw form controls in the Control Hub (run in CI and via `pnpm ui:guard`).
 *
 * `apps/web` must use the shared components (`Button`, `Input`, `Select`, `Textarea`,
 * `FilterSearchInput`, `FilterSelect`, ...; see `.github/skills/reuse-existing-ui/SKILL.md`)
 * instead of raw `<button>`, `<input>`, `<select>`, or `<textarea>` elements.
 * `<input type="hidden">` is allowed. When a native element is the better fit (no shared
 * component covers it), put a JSX comment `ui-guard-allow: <reason>` on the line above it.
 *
 * Files that predate the rule are listed with their raw-control count in
 * scripts/ui/raw-controls-baseline.json. A file may never exceed its count, and new files
 * start at zero. When you convert controls, lower the count (or remove the file).
 *
 *   pnpm ui:guard                     # check
 *   pnpm ui:guard -- --write-baseline # only when intentionally resetting the baseline
 */
import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();
const scanDir = 'apps/web/src';
const baselinePath = path.join(rootDir, 'scripts', 'ui', 'raw-controls-baseline.json');
const writeBaseline = process.argv.includes('--write-baseline');
const RAW_CONTROL = /<(button|input|select|textarea)\b/g;

function listTsx(dir) {
  const absolute = path.join(rootDir, dir);
  if (!fs.existsSync(absolute)) return [];
  return fs.readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return listTsx(relative);
    return entry.isFile() && entry.name.endsWith('.tsx') ? [relative] : [];
  });
}

function rawControls(file) {
  const source = fs.readFileSync(path.join(rootDir, file), 'utf8');
  const found = [];
  for (const match of source.matchAll(RAW_CONTROL)) {
    // Attributes run until the next tag; `type="hidden"` inputs carry form values only.
    const rest = source.slice(match.index + match[0].length);
    const attributes = rest.slice(0, rest.search(/<|$/));
    if (match[1] === 'input' && /\btype=["']hidden["']/.test(attributes)) continue;
    const before = source.slice(0, match.index).split('\n');
    const line = before.length;
    // A deliberate native element is allowed when the line above (or the same line) says why:
    // e.g. a JSX comment "ui-guard-allow: native file picker behind FileDropZone"
    const nearby = `${before.at(-2) ?? ''}\n${before.at(-1)}`;
    if (/ui-guard-allow:\s*\S/.test(nearby)) continue;
    found.push(`${file}:${line} <${match[1]}>`);
  }
  return found;
}

const results = new Map(listTsx(scanDir).map((file) => [file, rawControls(file)]));

if (writeBaseline) {
  const counts = Object.fromEntries(
    [...results]
      .filter(([, found]) => found.length > 0)
      .map(([file, found]) => [file, found.length])
      .sort(([a], [b]) => a.localeCompare(b))
  );
  fs.writeFileSync(baselinePath, `${JSON.stringify({ legacyFiles: counts }, null, 2)}\n`);
  console.info(
    `Wrote ${Object.keys(counts).length} legacy files to ${path.relative(rootDir, baselinePath)}`
  );
  process.exit(0);
}

const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')).legacyFiles;
const errors = [];
const stale = [];

for (const [file, found] of results) {
  const allowed = baseline[file] ?? 0;
  if (found.length > allowed) {
    errors.push(
      `${file}: ${found.length} raw control(s), ${allowed} allowed\n    ${found.join('\n    ')}`
    );
  } else if (found.length < allowed) {
    stale.push(`${file}: now ${found.length}, baseline says ${allowed}`);
  }
}
for (const file of Object.keys(baseline)) {
  if (!results.has(file)) stale.push(`${file}: file no longer exists`);
}

if (errors.length > 0) {
  console.error(
    'New raw form controls in apps/web. Use the shared components instead (see .github/skills/reuse-existing-ui/SKILL.md):\n'
  );
  console.error(`  ${errors.join('\n  ')}`);
}
if (stale.length > 0) {
  console.error(
    '\nRaw controls were removed. Lower or delete these entries in scripts/ui/raw-controls-baseline.json:\n'
  );
  console.error(`  ${stale.join('\n  ')}`);
}
if (errors.length > 0 || stale.length > 0) process.exit(1);
console.info(`ui:guard passed (${results.size} files, ${Object.keys(baseline).length} legacy).`);
