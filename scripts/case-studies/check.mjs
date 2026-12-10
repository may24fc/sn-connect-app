#!/usr/bin/env node
/**
 * Checks an engineering case study folder (docs/case-studies/<date>-<slug>/) without a model:
 *
 *   1. Excerpts: every code block preceded by `Source: <path>:<start>-<end>` must equal those
 *      lines of the file at HEAD (or at `@ <sha>` when given). Blocks with neither a Source marker
 *      nor an `Illustrative (not from the repo):` line are reported, except mermaid and shell.
 *   2. Required files: the 8 files named in the case-study rule.
 *   3. Hygiene: secrets, non-example email addresses, and deployment URLs.
 *   4. Links (with --links): every http(s) URL must answer with a 2xx or 3xx status.
 *
 * After a study's PR merges, pin its excerpts to the merge commit so later changes to the quoted
 * files don't make it fail: `--pin <sha>` appends `@ <sha>` to every unpinned Source line whose
 * excerpt matches the file at that commit, and reports the ones that don't (left unpinned).
 *
 *   node scripts/case-studies/check.mjs docs/case-studies/2026-12-10-example
 *   node scripts/case-studies/check.mjs <folder> --root <repo checkout> --links
 *   node scripts/case-studies/check.mjs docs/case-studies/patterns --links   (catalog: no required files)
 *   node scripts/case-studies/check.mjs <folder> --pin <merge commit sha>
 *
 * Exits 1 when any error is found. Warnings (long excerpts) do not fail the run.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const REQUIRED_FILES = [
  '01-problem.md',
  '02-design.md',
  '03-code-walkthrough.md',
  '04-patterns.md',
  '05-testing.md',
  '06-results.md',
  '07-study-guide.md',
  'adr.md',
];
const SOURCE_MARKER = /^Source: `?([^\s`]+?):(\d+)-(\d+)`?(?:\s+@\s+`?([0-9a-f]{7,40})`?)?\s*$/;
const ILLUSTRATIVE_MARKER = /^Illustrative \(not from the repo\):\s*$/;
const UNMARKED_OK = new Set([
  'mermaid',
  'bash',
  'sh',
  'shell',
  'console',
  'powershell',
  'text',
  '',
]);
const MAX_EXCERPT_LINES = 15;
const HYGIENE_RULES = [
  { name: 'JWT or Supabase key', pattern: /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/ },
  { name: 'API key', pattern: /\b(sk|pk|rk)[-_](live|test|proj|ant)?[-_]?[A-Za-z0-9]{20,}/ },
  { name: 'Supabase project URL', pattern: /\b[a-z]{20}\.supabase\.co\b/ },
  { name: 'deployment URL', pattern: /\b[\w-]+\.vercel\.app\b/ },
  { name: 'production app URL', pattern: /\bapp\.sngroup\.com\.au\b/ },
  { name: 'private key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];
const EMAIL = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const SAFE_EMAIL_DOMAINS = /(^|\.)(example\.(com|org|net)|test|invalid|localhost|anthropic\.com)$/i;
const URL_PATTERN = /https?:\/\/[^\s<>()`"'\]]+/g;

function parseArgs(argv) {
  const options = { folder: null, root: process.cwd(), links: false, pin: null, pinned: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--links') options.links = true;
    else if (arg === '--root') options.root = path.resolve(argv[++i] ?? '.');
    else if (arg === '--pin') options.pin = argv[++i] ?? '';
    else if (!options.folder) options.folder = arg;
  }
  if (!options.folder) {
    console.error('usage: check.mjs <case-study folder> [--root <repo>] [--links] [--pin <sha>]');
    process.exit(2);
  }
  if (options.pin !== null && !/^[0-9a-f]{7,40}$/.test(options.pin)) {
    console.error('--pin needs a commit sha (7-40 lowercase hex characters)');
    process.exit(2);
  }
  options.folder = path.resolve(options.root, options.folder);
  return options;
}

function normalize(lines) {
  return lines.map((line) => line.replace(/\r$/, '').replace(/\s+$/, ''));
}

function readSourceLines(root, file, sha) {
  if (sha) {
    const text = execFileSync('git', ['-C', root, 'show', `${sha}:${file}`], { encoding: 'utf8' });
    return text.split('\n');
  }
  const absolute = path.join(root, file);
  if (!fs.existsSync(absolute)) return null;
  return fs.readFileSync(absolute, 'utf8').split('\n');
}

function previousNonBlank(lines, index) {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (lines[i].trim() !== '') return lines[i].trim();
  }
  return '';
}

/** Returns the fenced block that opens at `index`, or null when the line is not a fence. */
function readFence(lines, index) {
  const open = lines[index].match(/^(\s*)(`{3,}|~{3,})\s*([\w+-]*)/);
  if (!open) return null;
  const fence = open[2];
  let end = index + 1;
  while (end < lines.length && !lines[end].trimStart().startsWith(fence)) end += 1;
  return { language: open[3].toLowerCase(), end, body: normalize(lines.slice(index + 1, end)) };
}

function loadSourceLines(root, file, sha) {
  try {
    return readSourceLines(root, file, sha);
  } catch {
    return null;
  }
}

function checkSourceExcerpt(where, source, body, root, report) {
  const [, file, startText, endText, sha] = source;
  const start = Number(startText);
  const last = Number(endText);
  const fileLines = loadSourceLines(root, file, sha);
  if (!fileLines) {
    report.error(where, `source not found: ${file}${sha ? ` @ ${sha}` : ''}`);
    return;
  }
  const expected = normalize(fileLines.slice(start - 1, last));
  const mismatch = expected.findIndex((line, k) => line !== body[k]);
  if (expected.length !== body.length || mismatch !== -1) {
    const k = mismatch === -1 ? Math.min(expected.length, body.length) : mismatch;
    report.error(
      where,
      `excerpt differs from ${file}:${start}-${last} at excerpt line ${k + 1}\n` +
        `      expected: ${JSON.stringify(expected[k] ?? '<end of range>')}\n` +
        `      found:    ${JSON.stringify(body[k] ?? '<end of excerpt>')}`
    );
  }
}

function checkFence(doc, lines, index, block, root, report) {
  const where = `${doc}:${index + 1}`;
  const marker = previousNonBlank(lines, index);
  const source = marker.match(SOURCE_MARKER);
  if (source) {
    checkSourceExcerpt(where, source, block.body, root, report);
    if (block.body.length > MAX_EXCERPT_LINES) {
      report.warn(where, `excerpt is ${block.body.length} lines (aim for 5-${MAX_EXCERPT_LINES})`);
    }
    return;
  }
  const marked = ILLUSTRATIVE_MARKER.test(marker) || UNMARKED_OK.has(block.language);
  if (!marked)
    report.error(where, `${block.language || 'code'} block has no Source or Illustrative marker`);
}

function previousNonBlankIndex(lines, index) {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (lines[i].trim() !== '') return i;
  }
  return -1;
}

/**
 * Pins one unpinned excerpt to `sha` when it matches the file at that commit. Returns the new
 * marker line, or null when the excerpt is already pinned, has no marker, or does not match.
 */
function pinFence(doc, lines, index, block, options, report) {
  const markerIndex = previousNonBlankIndex(lines, index);
  const marker = markerIndex === -1 ? '' : lines[markerIndex].trim();
  const source = marker.match(SOURCE_MARKER);
  if (!source || source[4]) return null;
  const probe = {
    errors: 0,
    error() {
      this.errors += 1;
    },
    warn() {},
  };
  const pinned = [...source];
  pinned[4] = options.pin;
  checkSourceExcerpt(`${doc}:${index + 1}`, pinned, block.body, options.root, probe);
  if (probe.errors > 0) {
    report.error(`${doc}:${index + 1}`, `excerpt does not match at ${options.pin}; not pinned`);
    return null;
  }
  lines[markerIndex] = `${marker} @ ${options.pin}`;
  return lines[markerIndex];
}

/** Rewrites a study file so every matching unpinned excerpt names the commit it was checked at. */
function pinExcerpts(doc, absolute, options, report) {
  const lines = fs.readFileSync(absolute, 'utf8').split('\n');
  let count = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const block = readFence(lines, i);
    if (!block) continue;
    if (pinFence(doc, lines, i, block, options, report)) count += 1;
    i = block.end;
  }
  if (count > 0) fs.writeFileSync(absolute, lines.join('\n'));
  return count;
}

function checkExcerpts(doc, lines, root, report) {
  for (let i = 0; i < lines.length; i += 1) {
    const block = readFence(lines, i);
    if (!block) continue;
    checkFence(doc, lines, i, block, root, report);
    i = block.end;
  }
}

function checkHygiene(doc, lines, report) {
  lines.forEach((line, index) => {
    const where = `${doc}:${index + 1}`;
    for (const rule of HYGIENE_RULES) {
      if (rule.pattern.test(line)) report.error(where, `possible ${rule.name}`);
    }
    for (const match of line.matchAll(EMAIL)) {
      if (!SAFE_EMAIL_DOMAINS.test(match[1]))
        report.error(where, `real-looking email address (${match[1]})`);
    }
  });
}

async function checkLink(url) {
  const attempt = async (method) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url, {
        method,
        redirect: 'follow',
        signal: controller.signal,
        headers: { 'user-agent': 'case-study-link-check/1.0' },
      });
      return response.status;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const status = await attempt('HEAD');
    if (status < 400) return status;
    return await attempt('GET');
  } catch (error) {
    return error instanceof Error ? error.name : 'error';
  }
}

function collectUrls(doc, lines, urls) {
  lines.forEach((line, index) => {
    for (const match of line.matchAll(URL_PATTERN)) {
      const url = match[0].replace(/[.,;:]+$/, '');
      if (!urls.has(url)) urls.set(url, `${doc}:${index + 1}`);
    }
  });
}

function checkFolder(options, report, urls) {
  const isCatalog = path.basename(options.folder) === 'patterns';
  for (const name of isCatalog ? [] : REQUIRED_FILES) {
    if (!fs.existsSync(path.join(options.folder, name)))
      report.error(name, 'required file missing');
  }
  const docs = fs
    .readdirSync(options.folder)
    .filter((name) => name.endsWith('.md'))
    .sort();
  for (const name of docs) {
    const doc = path.relative(options.root, path.join(options.folder, name)).replaceAll('\\', '/');
    if (options.pin)
      options.pinned += pinExcerpts(doc, path.join(options.folder, name), options, report);
    const lines = fs.readFileSync(path.join(options.folder, name), 'utf8').split('\n');
    checkExcerpts(doc, lines, options.root, report);
    checkHygiene(doc, lines, report);
    collectUrls(doc, lines, urls);
  }
  return docs.length;
}

async function checkLinks(urls, report) {
  const results = await Promise.all(
    [...urls].map(async ([url, where]) => [url, where, await checkLink(url)])
  );
  for (const [url, where, status] of results) {
    // 429 means the site rate-limited or challenged the checker, not that the page is gone.
    if (status === 429)
      report.warn(where, `link not checked (429, rate-limited or bot challenge): ${url}`);
    else if (typeof status !== 'number' || status >= 400)
      report.error(where, `link failed (${status}): ${url}`);
  }
}

function print(text) {
  process.stdout.write(`${text}\n`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const errors = [];
  const warnings = [];
  const report = {
    error: (where, message) => errors.push(`  ${where}  ${message}`),
    warn: (where, message) => warnings.push(`  ${where}  ${message}`),
  };
  if (!fs.existsSync(options.folder)) {
    console.error(`folder not found: ${options.folder}`);
    process.exit(2);
  }

  const urls = new Map();
  const fileCount = checkFolder(options, report, urls);
  if (options.links) await checkLinks(urls, report);

  const fetched = options.links ? '' : ' (not fetched; pass --links)';
  print(`Checked ${fileCount} files, ${urls.size} unique links${fetched}.`);
  if (options.pin) print(`Pinned ${options.pinned} excerpts to ${options.pin}.`);
  if (warnings.length) print(`\nWarnings (${warnings.length}):\n${warnings.join('\n')}`);
  if (errors.length) {
    print(`\nErrors (${errors.length}):\n${errors.join('\n')}`);
    process.exit(1);
  }
  print('\nNo errors.');
}

await main();
