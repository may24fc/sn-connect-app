/**
 * Resolves Supabase credentials for local-only test tooling (real-stack Playwright,
 * RLS tests, and the sample-account seed) and refuses any non-loopback URL, so these
 * tools can never create known-password accounts or test data in production or staging.
 *
 * Precedence: process.env, then apps/web/.env.local.
 */
import fs from 'node:fs';
import path from 'node:path';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function readEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const env = {};
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    const separator = trimmed.indexOf('=');
    if (!trimmed || trimmed.startsWith('#') || separator === -1) continue;
    let value = trimmed.slice(separator + 1).trim();
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    env[trimmed.slice(0, separator).trim()] = value;
  }
  return env;
}

/**
 * True only for an http(s) URL on a loopback host with no userinfo. The userinfo rule closes
 * look-alikes such as `http://localhost@remote.example`, which a hostname check alone would catch
 * but a naive string check would not.
 */
export function isLocalSupabaseUrl(url) {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password &&
      LOCAL_HOSTS.has(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export function loadLocalSupabaseEnv(rootDir = process.cwd(), env = process.env) {
  const fileEnv = readEnvFile(path.join(rootDir, 'apps', 'web', '.env.local'));
  const pick = (key) => env[key] || fileEnv[key] || '';
  const url = (pick('NEXT_PUBLIC_SUPABASE_URL') || pick('SUPABASE_URL')).replace(/\/$/, '');
  const anonKey = pick('NEXT_PUBLIC_SUPABASE_ANON_KEY');
  const serviceRoleKey = pick('SUPABASE_SERVICE_ROLE_KEY');

  if (!(url && anonKey && serviceRoleKey)) {
    throw new Error(
      'Local Supabase env is incomplete. Start it with `pnpm supabase:start` and set NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY in apps/web/.env.local (or the shell).'
    );
  }
  if (!isLocalSupabaseUrl(url)) {
    // Never echo the value: it can carry a project host or embedded credentials.
    throw new Error(
      'Refusing to run local test tooling: the Supabase URL is not a plain http(s) loopback URL (localhost, 127.0.0.1 or [::1], no credentials). Point NEXT_PUBLIC_SUPABASE_URL at the local stack (pnpm env:use-local).'
    );
  }
  return { url, anonKey, serviceRoleKey };
}

/**
 * The same validated settings, named as the web app reads them. The integration launcher
 * (scripts/e2e/start-integration-web.mjs) hands this to the Next.js server as child process env,
 * which outranks every `.env*` file Next loads, so the server and the specs cannot end up on
 * different Supabase projects, e.g. when apps/web/.env.development.local (which Next prefers over
 * .env.local) names a remote one. Keep it out of Playwright's `webServer.env`: that object is part
 * of the serialized config and would carry the service-role key into reports.
 */
export function localSupabaseServerEnv(rootDir = process.cwd(), env = process.env) {
  const { url, anonKey, serviceRoleKey } = loadLocalSupabaseEnv(rootDir, env);
  return {
    NEXT_PUBLIC_SUPABASE_URL: url,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: anonKey,
    SUPABASE_SERVICE_ROLE_KEY: serviceRoleKey,
  };
}
