/**
 * Playwright `webServer.command` for the real-stack suite (playwright.integration.config.ts).
 *
 * Resolves the local Supabase settings itself, refuses to start on anything that is not a plain
 * loopback http(s) URL, and starts the Next.js server with the validated URL and keys as child
 * process env. Process env outranks every `.env*` file Next loads, so a remote URL in
 * apps/web/.env.development.local cannot reach the server. The keys live only here and in the
 * child: they are not in the Playwright config, so they are not in the serialized
 * `FullConfig.webServer` that reporters write out. Because this runs whenever Playwright starts the
 * server (CLI, IDE, test-server), the guarantee does not depend on how the run was invoked.
 *
 * Errors name the problem, never a URL or a key.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { localSupabaseServerEnv } from './local-supabase-env.mjs';

const START_SCRIPT = path.join('scripts', 'playwright', 'start-playwright-web.js');

/**
 * Validates the settings, then spawns the Next.js starter with them. Throws before spawning when
 * the settings are incomplete or not local.
 */
export function startIntegrationWeb({
  rootDir = process.cwd(),
  env = process.env,
  spawn = nodeSpawn,
} = {}) {
  const pinned = localSupabaseServerEnv(rootDir, env);
  return spawn(process.execPath, [path.join(rootDir, START_SCRIPT)], {
    cwd: rootDir,
    env: { ...env, ...pinned },
    stdio: 'inherit',
  });
}

function main() {
  let child;
  try {
    child = startIntegrationWeb();
  } catch (error) {
    console.error(`[integration-web] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => child.kill(signal));
  }
  child.on('exit', (code) => process.exit(code ?? 0));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
