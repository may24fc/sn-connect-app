/**
 * Lists the validation to run for the current change set.
 *
 *   pnpm e2e:affected                 # committed changes since origin/main + working tree
 *   pnpm e2e:affected -- --base dev   # compare against another ref
 *
 * Specs are selected from e2e/spec-map.json rules and by matching each changed app
 * route/component folder (for example `reports`) to specs whose `page.goto` paths
 * start with the same segment or whose file name contains it.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { base: { type: 'string', default: 'origin/main' } } });
const rootDir = process.cwd();

function git(args) {
  try {
    return execFileSync('git', args, {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split(/\r?\n/)
      .filter(Boolean);
  } catch {
    return [];
  }
}

function globToRegExp(glob) {
  const pattern = glob
    .split('**/')
    .map((part) =>
      part
        .split('**')
        .map((piece) =>
          piece
            .split('*')
            .map((text) => text.replace(/[.+^${}()|[\]\\]/g, '\\$&'))
            .join('[^/]*')
        )
        .join('.*')
    )
    .join('(?:.*/)?');
  return new RegExp(`^${pattern}$`);
}
/** First meaningful route or feature segment for an app file, e.g. `reports`. */
function featureSegment(file) {
  const match = file.match(
    /^apps\/web\/src\/(?:app\/(?:\([^)]+\)\/)*(?:api\/)?|components\/|lib\/|hooks\/)([^/.]+)\//
  );
  return match?.[1] ?? null;
}

function specRoutes(specPath) {
  const source = fs.readFileSync(path.join(rootDir, specPath), 'utf8');
  const routes = [...source.matchAll(/goto\(\s*['"`]\/([^/'"`?#]*)/g)].map((m) => m[1]);
  return new Set(routes.filter(Boolean));
}

function listSpecs(dir) {
  return fs
    .readdirSync(path.join(rootDir, dir), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.spec.ts'))
    .map((entry) => `${dir}/${entry.name}`);
}

function matchFile(file, context) {
  const { map, routesBySpec, specs, layers } = context;
  let matched = false;
  for (const rule of map.rules) {
    if (rule.paths.some((glob) => globToRegExp(glob).test(file))) {
      for (const spec of rule.specs) specs.add(spec);
      for (const layer of rule.layers) layers.add(layer);
      matched = true;
    }
  }
  if (/^e2e\/[^/]+\.spec\.ts$/.test(file)) {
    specs.add(file);
    matched = true;
  }
  if (file.startsWith('e2e/integration/')) {
    layers.add('integration');
    matched = true;
  }
  const segment = featureSegment(file);
  if (!segment) return matched;
  for (const [spec, routes] of routesBySpec) {
    if (routes.has(segment) || path.basename(spec).includes(segment)) {
      specs.add(spec);
      matched = true;
    }
  }
  return matched;
}

function report(files, specs, layers, unmapped, realAuthSpecs) {
  const existingSpecs = [...specs].filter((spec) => fs.existsSync(path.join(rootDir, spec))).sort();
  // Server-side page gates in these specs need a real local Supabase session.
  const mockSpecs = existingSpecs.filter((spec) => !realAuthSpecs.has(spec));
  const realSpecs = existingSpecs.filter((spec) => realAuthSpecs.has(spec));
  console.info(`Changed files: ${files.length} (base ${values.base})`);
  console.info('\nRun:');
  if (mockSpecs.length > 0) {
    console.info(`  pnpm exec playwright test ${mockSpecs.join(' ')}`);
  }
  if (realSpecs.length > 0) {
    const specList = realSpecs.join(' ');
    console.info(
      `  PLAYWRIGHT_MOCK_AUTH=false pnpm exec playwright test ${specList}  # real auth (worktree real-auth port; run pnpm e2e:seed first)`
    );
  }
  if (layers.has('smoke')) console.info('  pnpm test:e2e:smoke');
  if (layers.has('integration')) console.info('  pnpm test:e2e:integration');
  if (layers.has('rls')) console.info('  pnpm test:rls');
  if (unmapped.length > 0) {
    console.info(
      '\nNo spec covers these UI/runtime files; verify them in the browser and consider'
    );
    console.info('adding a spec or an e2e/spec-map.json rule:');
    for (const file of unmapped.slice(0, 25)) console.info(`  ${file}`);
  }
}

function main() {
  const changed = new Set([
    ...git(['diff', '--name-only', `${values.base}...HEAD`]),
    ...git(['diff', '--name-only', 'HEAD']),
    ...git(['ls-files', '--others', '--exclude-standard']),
  ]);
  const files = [...changed].map((file) => file.replace(/\\/g, '/'));
  const context = {
    map: JSON.parse(fs.readFileSync(path.join(rootDir, 'e2e/spec-map.json'), 'utf8')),
    routesBySpec: new Map(listSpecs('e2e').map((spec) => [spec, specRoutes(spec)])),
    specs: new Set(),
    layers: new Set(['smoke']),
  };
  const unmapped = files.filter(
    (file) => !matchFile(file, context) && /^(apps\/(web|www)|packages)\/.*\.(tsx?|css)$/.test(file)
  );
  report(files, context.specs, context.layers, unmapped, new Set(context.map.realAuthSpecs ?? []));
}

main();
