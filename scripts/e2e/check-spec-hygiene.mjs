/**
 * Enforces Playwright spec conventions (run in CI and via `pnpm e2e:hygiene`):
 *   - specs import `test` from e2e/fixtures (page guard, validation-layer annotation)
 *   - no `waitForTimeout`, `test.only`, or assertion-free specs
 *   - no `page.route` / `context.route` stubs in e2e/integration (real-stack only)
 *   - e2e/spec-map.json references existing specs
 * Existing specs that predate these rules are listed in e2e/hygiene-baseline.json.
 * Remove a file from the baseline when it is migrated; never add new files to it.
 *
 *   pnpm e2e:hygiene                     # check
 *   pnpm e2e:hygiene -- --write-baseline # only when intentionally resetting the baseline
 */
import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();
const baselinePath = path.join(rootDir, 'e2e', 'hygiene-baseline.json');
const writeBaseline = process.argv.includes('--write-baseline');

function listSpecs(dir) {
  const absolute = path.join(rootDir, dir);
  if (!fs.existsSync(absolute)) return [];
  return fs
    .readdirSync(absolute, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.spec.ts'))
    .map((entry) => `${dir}/${entry.name}`);
}

function violationsFor(spec) {
  const source = fs.readFileSync(path.join(rootDir, spec), 'utf8');
  const violations = [];
  if (!/from\s+['"](\.\.?\/)+fixtures['"]/.test(source)) {
    violations.push("import { test, expect } from './fixtures' (or '../fixtures')");
  }
  if (/\.waitForTimeout\(/.test(source))
    violations.push('waitForTimeout (wait for a condition instead)');
  if (/\b(test|describe)\.only\(/.test(source)) violations.push('.only');
  if (!/\bexpect(\.poll|\.soft)?\(/.test(source)) violations.push('no assertions');
  if (spec.startsWith('e2e/integration/') && /\b(page|context)\.route\(/.test(source)) {
    violations.push('API stubs are not allowed in real-stack specs');
  }
  return violations;
}

const specs = [...listSpecs('e2e'), ...listSpecs('e2e/integration')];
const results = new Map(specs.map((spec) => [spec, violationsFor(spec)]));

if (writeBaseline) {
  const failing = [...results]
    .filter(([, v]) => v.length > 0)
    .map(([spec]) => spec)
    .sort();
  fs.writeFileSync(baselinePath, `${JSON.stringify({ legacySpecs: failing }, null, 2)}\n`);
  console.info(`Wrote ${failing.length} legacy specs to e2e/hygiene-baseline.json`);
  process.exit(0);
}

const baseline = new Set(JSON.parse(fs.readFileSync(baselinePath, 'utf8')).legacySpecs);
const errors = [];
const migrated = [];

for (const [spec, violations] of results) {
  if (baseline.has(spec)) {
    if (violations.length === 0) migrated.push(spec);
    // Even legacy specs may never ship a focused test.
    if (violations.includes('.only')) errors.push(`${spec}: .only`);
    continue;
  }
  for (const violation of violations) errors.push(`${spec}: ${violation}`);
}

const map = JSON.parse(fs.readFileSync(path.join(rootDir, 'e2e', 'spec-map.json'), 'utf8'));
for (const rule of map.rules) {
  for (const spec of rule.specs) {
    if (!fs.existsSync(path.join(rootDir, spec))) errors.push(`e2e/spec-map.json: missing ${spec}`);
  }
}
for (const spec of map.realAuthSpecs ?? []) {
  const specPath = path.join(rootDir, spec);
  if (!fs.existsSync(specPath)) {
    errors.push(`e2e/spec-map.json realAuthSpecs: missing ${spec}`);
  } else if (/@smoke\b/.test(fs.readFileSync(specPath, 'utf8'))) {
    // CI's smoke step runs `--grep @smoke` with mock auth, where these specs always fail.
    // Cover the flow in CI with a real-stack spec under e2e/integration instead.
    errors.push(`${spec}: @smoke on a realAuthSpecs spec (CI runs @smoke with mock auth)`);
  }
}

for (const spec of migrated) {
  console.info(`${spec} now passes; remove it from e2e/hygiene-baseline.json.`);
}
if (errors.length > 0) {
  console.error('E2E spec hygiene failed:');
  for (const error of errors) console.error(`  ${error}`);
  process.exit(1);
}
console.info(`E2E spec hygiene passed (${specs.length} specs, ${baseline.size} legacy).`);
