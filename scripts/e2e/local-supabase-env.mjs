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

export function isLocalSupabaseUrl(url) {
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

export function loadLocalSupabaseEnv(rootDir = process.cwd()) {
  const fileEnv = readEnvFile(path.join(rootDir, 'apps', 'web', '.env.local'));
  const pick = (key) => process.env[key] || fileEnv[key] || '';
  const url = (pick('NEXT_PUBLIC_SUPABASE_URL') || pick('SUPABASE_URL')).replace(/\/$/, '');
  const anonKey = pick('NEXT_PUBLIC_SUPABASE_ANON_KEY');
  const serviceRoleKey = pick('SUPABASE_SERVICE_ROLE_KEY');

  if (!(url && anonKey && serviceRoleKey)) {
    throw new Error(
      'Local Supabase env is incomplete. Start it with `pnpm supabase:start` and set NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY in apps/web/.env.local (or the shell).'
    );
  }
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(
      `Refusing to run local test tooling against ${new URL(url).host}. Point NEXT_PUBLIC_SUPABASE_URL at the local stack (pnpm env:use-local).`
    );
  }
  return { url, anonKey, serviceRoleKey };
}
