/**
 * Starts `next dev` for Playwright (and `pnpm dev:web:e2e`).
 *
 * Port: PLAYWRIGHT_WEB_PORT, else this worktree's derived port (scripts/playwright/local-lanes.js;
 * 3002/3004 in CI). Bundler: Turbopack locally, webpack in CI or with PLAYWRIGHT_TURBOPACK=0.
 *
 * Each auth mode compiles into its own persistent dist dir, so warm runs reuse the
 * compile cache and never touch the `.next` that `pnpm dev:web` uses:
 *   mock auth (default)          -> apps/web/.next-playwright
 *   PLAYWRIGHT_MOCK_AUTH=false   -> apps/web/.next-playwright-real
 *   NEXT_DIST_DIR=<dir>          -> that dir (playwright.integration.config.ts uses
 *                                   .next-playwright-integration)
 *
 * `NEXT_PUBLIC_*` values (including NEXT_PUBLIC_ENABLE_MOCK_AUTH) are inlined at compile
 * time, so a cache built with other values can serve the wrong auth mode. A stamp file
 * records a fingerprint of the auth mode and every NEXT_PUBLIC_* value; the dist dir is
 * cleared only when that fingerprint changes. An explicit NEXT_DIST_DIR=.next is shared
 * with `pnpm dev:web`, which writes no stamp, so it is always cleared.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { playwrightPorts } = require('./local-lanes');

const rootDir = process.cwd();
const webDir = path.join(rootDir, 'apps', 'web');
// `false` starts a real-auth server (playwright.integration.config.ts, or specs that sign in
// with the seeded local Supabase accounts).
const mockAuth = process.env.PLAYWRIGHT_MOCK_AUTH !== 'false';
// The configs always pass PLAYWRIGHT_WEB_PORT; the default only matters for `pnpm dev:web:e2e`.
const ports = playwrightPorts();
const webPort = process.env.PLAYWRIGHT_WEB_PORT ?? String(mockAuth ? ports.mock : ports.real);
// Turbopack compiles routes faster than webpack in `next dev`. CI keeps webpack.
const turbopack = !process.env.CI && process.env.PLAYWRIGHT_TURBOPACK !== '0';
const bundler = turbopack ? 'turbopack' : 'webpack';
const webDistDir =
  process.env.NEXT_DIST_DIR || (mockAuth ? '.next-playwright' : '.next-playwright-real');
if (path.isAbsolute(webDistDir) || webDistDir.includes('..') || webDistDir.includes('\\')) {
  throw new Error('NEXT_DIST_DIR must be a relative directory inside apps/web');
}
const webCacheDir = path.join(webDir, webDistDir);
// `next dev` empties the dist dir on start except `cache/`, so the stamp lives there.
const stampPath = path.join(webCacheDir, 'cache', 'playwright-env-stamp.json');
// Files `next dev` loads from apps/web in development.
const NEXT_ENV_FILES = ['.env', '.env.development', '.env.local', '.env.development.local'];

const childEnv = {
  ...process.env,
  NEXT_DIST_DIR: webDistDir,
  NEXT_PUBLIC_ENABLE_MOCK_AUTH: mockAuth ? 'true' : 'false',
};

/** Hash of everything that is inlined into the bundle; never stores the values. */
function buildFingerprint() {
  const processValues = Object.keys(childEnv)
    .filter((key) => key.startsWith('NEXT_PUBLIC_'))
    .sort()
    .map((key) => `${key}=${childEnv[key]}`);
  const fileValues = NEXT_ENV_FILES.flatMap((file) => {
    const filePath = path.join(webDir, file);
    if (!fs.existsSync(filePath)) return [];
    return fs
      .readFileSync(filePath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^(export\s+)?NEXT_PUBLIC_/.test(line))
      .map((line) => `${file}:${line}`);
  });
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ mockAuth, bundler, processValues, fileValues }))
    .digest('hex');
}

function readStamp() {
  try {
    return JSON.parse(fs.readFileSync(stampPath, 'utf8')).fingerprint ?? null;
  } catch {
    return null;
  }
}

const fingerprint = buildFingerprint();
// Logs go to stderr because Playwright's webServer hides stdout by default.
if (fs.existsSync(webCacheDir)) {
  let reason = null;
  if (webDistDir === '.next') reason = 'shared with pnpm dev:web';
  else if (readStamp() !== fingerprint) reason = 'auth mode, bundler or NEXT_PUBLIC_* env changed';
  if (reason) {
    console.warn(`[playwright-web] Clearing apps/web/${webDistDir} (${reason}).`);
    fs.rmSync(webCacheDir, { recursive: true, force: true });
  } else {
    console.warn(`[playwright-web] Reusing apps/web/${webDistDir} compile cache.`);
  }
}
if (webDistDir !== '.next') {
  fs.mkdirSync(path.dirname(stampPath), { recursive: true });
  fs.writeFileSync(
    stampPath,
    `${JSON.stringify({ mockAuth, bundler, fingerprint, writtenAt: new Date().toISOString() }, null, 2)}\n`
  );
}

console.warn(`[playwright-web] next dev on port ${webPort} (${bundler}, apps/web/${webDistDir}).`);
const child = spawn(
  'pnpm',
  [
    '--filter',
    '@hr-portal/web',
    'exec',
    'next',
    'dev',
    '--port',
    webPort,
    ...(turbopack ? ['--turbopack'] : []),
  ],
  {
    cwd: rootDir,
    env: childEnv,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  }
);

child.on('exit', (code) => {
  process.exit(code ?? 0);
});
