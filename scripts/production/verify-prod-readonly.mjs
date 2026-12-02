#!/usr/bin/env node
/**
 * Read-only production verification helper. Every network call is an HTTP GET or HEAD; the
 * script never imports a Supabase client, so it has no write path to production.
 *
 *   node scripts/production/verify-prod-readonly.mjs deploy
 *   node scripts/production/verify-prod-readonly.mjs live <commit-sha>
 *   node scripts/production/verify-prod-readonly.mjs probe /api/tickets/<uuid>/attachments/<uuid> --expect 401
 *   node scripts/production/verify-prod-readonly.mjs count marketing_platforms --eq code=linkedin --approved
 *   node scripts/production/verify-prod-readonly.mjs select marketing_platforms --columns code,name,is_active --eq code=tiktok --approved
 *
 * Database commands (`count`, `select`) require `--approved`, which the agent may pass only
 * after the user has explicitly approved read-only production data access in the session.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const GITHUB_REPOSITORY = 'may24fc/sn-connect-app';
const PRODUCTION_PROJECT_REF = 'tccdupkjmwwxcvpqnpeb';
const DEFAULT_APP_URL = 'https://app.sngroup.com.au';
const ENV_FILE = path.resolve('apps/web/.env.local.prodops');
const MAX_SELECT_ROWS = 20;
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
// Columns that commonly hold personal, financial, medical, or credential data are never selected.
const SENSITIVE_COLUMN =
  /(email|phone|mobile|password|token|secret|key|bank|account_number|salary|pay|tax|tin|sss|address|birth|medical|health|passport|license|ssn|iban|bsb)/i;

function fail(message) {
  console.error(`verify-prod-readonly: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const positional = [];
  const options = { eq: [] };
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const name = token.slice(2);
    if (name === 'approved') {
      options.approved = true;
      continue;
    }
    const value = rest[index + 1];
    if (value === undefined || value.startsWith('--')) fail(`--${name} needs a value`);
    index += 1;
    if (name === 'eq') options.eq.push(value);
    else options[name] = value;
  }
  return { command, positional, options };
}

function loadProductionEnv() {
  if (!fs.existsSync(ENV_FILE)) fail(`missing ${path.relative(process.cwd(), ENV_FILE)}`);
  const env = {};
  for (const line of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) env[match[1]] = match[2].replace(/^["']|["']$/g, '');
  }
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) fail('production env file lacks the Supabase URL or service key');
  if (new URL(url).host !== `${PRODUCTION_PROJECT_REF}.supabase.co`) {
    fail(`env file does not target production project ${PRODUCTION_PROJECT_REF}`);
  }
  return { url, key };
}

function buildFilters(eqOptions) {
  return eqOptions.map((pair) => {
    const separator = pair.indexOf('=');
    const column = pair.slice(0, separator);
    const value = pair.slice(separator + 1);
    if (separator < 1 || !IDENTIFIER.test(column)) fail(`invalid --eq filter "${pair}"`);
    return `${column}=eq.${encodeURIComponent(value)}`;
  });
}

function requireApproval(options) {
  if (!options.approved) {
    fail(
      'database reads require --approved after explicit user approval for read-only production access'
    );
  }
}

async function restGet(table, query, extraHeaders = {}, method = 'GET') {
  if (!IDENTIFIER.test(table)) fail(`invalid table name "${table}"`);
  const { url, key } = loadProductionEnv();
  const response = await fetch(`${url}/rest/v1/${table}?${query}`, {
    method,
    headers: { apikey: key, Authorization: `Bearer ${key}`, ...extraHeaders },
  });
  if (!response.ok) fail(`${method} ${table} returned HTTP ${response.status}`);
  return response;
}

async function deploy() {
  const response = await fetch(`${DEFAULT_APP_URL}/version.json`, { cache: 'no-store' });
  if (!response.ok) fail(`version.json returned HTTP ${response.status}`);
  const body = await response.json();
  console.log(
    JSON.stringify({ deploymentId: body.version, generatedAt: body.generatedAt }, null, 2)
  );
  return body.version;
}

/** Compares the live portal deployment with the Vercel status recorded on a commit (read-only `gh api`). */
async function live(positional) {
  const sha = positional[0];
  if (!/^[0-9a-f]{7,40}$/i.test(sha ?? '')) fail('live needs a commit SHA');
  const liveDeploymentId = await deploy();
  const status = JSON.parse(
    execFileSync('gh', ['api', `repos/${GITHUB_REPOSITORY}/commits/${sha}/status`], {
      encoding: 'utf8',
    })
  );
  const portal = (status.statuses ?? []).find((entry) => String(entry.context).includes('portal'));
  if (!portal) fail(`no portal deployment status on ${sha}`);
  const commitDeploymentId = `dpl_${String(portal.target_url).split('/').pop()}`;
  const isLive = commitDeploymentId === liveDeploymentId;
  console.log(
    `${sha}: portal ${portal.state}, deployment ${commitDeploymentId} -> ${isLive ? 'LIVE' : 'not the live deployment'}`
  );
  if (!isLive) process.exitCode = 1;
}

async function probe(positional, options) {
  const routePath = positional[0];
  if (!routePath?.startsWith('/')) fail('probe needs an absolute path such as /api/example');
  const baseUrl = options['base-url'] ?? DEFAULT_APP_URL;
  if (!baseUrl.startsWith('https://')) fail('--base-url must use https');
  // Unauthenticated GET with redirects disabled: proves a route is deployed without touching data.
  const response = await fetch(`${baseUrl}${routePath}`, { method: 'GET', redirect: 'manual' });
  console.log(`GET ${routePath} -> HTTP ${response.status}`);
  if (options.expect && String(response.status) !== options.expect) {
    fail(`expected HTTP ${options.expect}`);
  }
}

async function count(positional, options) {
  requireApproval(options);
  const table = positional[0];
  const filters = buildFilters(options.eq);
  const response = await restGet(
    table,
    ['select=*', ...filters].join('&'),
    { Prefer: 'count=exact' },
    'HEAD'
  );
  const total = response.headers.get('content-range')?.split('/')[1] ?? 'unknown';
  console.log(`${table}${filters.length ? ` [${options.eq.join(', ')}]` : ''}: ${total} row(s)`);
}

async function select(positional, options) {
  requireApproval(options);
  const table = positional[0];
  const columns = (options.columns ?? '')
    .split(',')
    .map((column) => column.trim())
    .filter(Boolean);
  if (columns.length === 0) fail('select needs --columns (never *)');
  for (const column of columns) {
    if (!IDENTIFIER.test(column)) fail(`invalid column "${column}"`);
    if (SENSITIVE_COLUMN.test(column))
      fail(`column "${column}" may hold sensitive data; use count or a safer column`);
  }
  const limit = Math.min(Number(options.limit ?? 5) || 5, MAX_SELECT_ROWS);
  const query = [`select=${columns.join(',')}`, ...buildFilters(options.eq), `limit=${limit}`].join(
    '&'
  );
  const rows = await (await restGet(table, query)).json();
  console.log(JSON.stringify(rows, null, 2));
}

const { command, positional, options } = parseArgs(process.argv.slice(2));
const commands = { deploy, live, probe, count, select };
if (!commands[command]) {
  fail(
    'usage: deploy | live <sha> | probe <path> [--expect <status>] | count <table> [--eq col=value] --approved | select <table> --columns a,b [--eq col=value] [--limit n] --approved'
  );
}
await commands[command](positional, options);
