#!/usr/bin/env node
/**
 * Paseo worktree setup: seed `.env.local` files from the source checkout.
 *
 * Run by `paseo.json` (`worktree.setup`) with the new worktree as cwd.
 * Copies `<source>/<dir>/.env.local.localdev` to `<worktree>/<dir>/.env.local`
 * only when the destination does not exist. The `.localdev` variant is used on
 * purpose: the source checkout's `.env.local` may be swapped to a production
 * variant (`.env.local.prodops`) at any time.
 *
 * Refuses to copy unless NEXT_PUBLIC_SUPABASE_URL points at 127.0.0.1 or
 * localhost. Never prints env values; only paths and copied/skipped status.
 */
import { constants, copyFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const SOURCE_FILE = '.env.local.localdev';
const DEST_FILE = '.env.local';
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);
const TARGETS = [
  { dir: '.', required: true },
  { dir: 'apps/web', required: true },
  { dir: 'apps/www', required: false },
];

function fail(message) {
  console.error(`[setup-env] ERROR: ${message}`);
  process.exit(1);
}

function readSupabaseHost(filePath) {
  const content = readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const match = rawLine.match(/^\s*(?:export\s+)?NEXT_PUBLIC_SUPABASE_URL\s*=\s*(.*)$/);
    if (!match) continue;
    const value = match[1].trim().replace(/^(['"])(.*)\1$/, '$2');
    try {
      return new URL(value).hostname;
    } catch {
      return null;
    }
  }
  return null;
}

const sourceRoot = process.env.PASEO_SOURCE_CHECKOUT_PATH;
if (!sourceRoot) {
  fail(
    'PASEO_SOURCE_CHECKOUT_PATH is not set. Run this from Paseo worktree setup, or set it to the main checkout path.'
  );
}
const worktreeRoot = path.resolve(process.env.PASEO_WORKTREE_PATH || process.cwd());
if (path.resolve(sourceRoot) === worktreeRoot) {
  fail('Source checkout and worktree are the same directory; nothing to do.');
}

// Validate every pending copy before writing anything, so a refusal leaves no partial state.
const plan = [];
for (const { dir, required } of TARGETS) {
  const source = path.join(sourceRoot, dir, SOURCE_FILE);
  const dest = path.join(worktreeRoot, dir, DEST_FILE);

  if (existsSync(dest)) {
    const host = readSupabaseHost(dest);
    const note =
      host && LOCAL_HOSTS.has(host)
        ? ''
        : ' (WARNING: existing file does not point at local Supabase)';
    plan.push({ dest, action: 'skip', note });
    continue;
  }
  if (!existsSync(source)) {
    if (required)
      fail(`Missing ${source}. Create it in the source checkout with local Supabase settings.`);
    plan.push({ dest, action: 'none', note: ` (no ${SOURCE_FILE} in source)` });
    continue;
  }
  const host = readSupabaseHost(source);
  if (!host) fail(`${source} has no parseable NEXT_PUBLIC_SUPABASE_URL; refusing to copy.`);
  if (!LOCAL_HOSTS.has(host)) {
    fail(`${source} NEXT_PUBLIC_SUPABASE_URL is not 127.0.0.1/localhost; refusing to copy.`);
  }
  plan.push({ source, dest, action: 'copy', note: '' });
}

for (const item of plan) {
  if (item.action === 'copy') {
    // COPYFILE_EXCL: never overwrite, even if the file appeared since validation.
    copyFileSync(item.source, item.dest, constants.COPYFILE_EXCL);
    console.log(`[setup-env] copied   ${item.dest}`);
  } else if (item.action === 'skip') {
    console.log(`[setup-env] skipped  ${item.dest} (exists)${item.note}`);
  } else {
    console.log(`[setup-env] skipped  ${item.dest}${item.note}`);
  }
}
