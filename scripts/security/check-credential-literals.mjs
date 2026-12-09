/**
 * Blocks credential literals in added lines (run in CI and via `pnpm check:credentials`).
 *
 * GitGuardian scans every commit in a PR, and a finding cannot be cleared without
 * rewriting history, so a literal must never be committed, not even a local default
 * such as `postgres` or `?? 'password'`. Read credentials from env vars instead. credential-check-allow: documents the pattern
 * Only lines added since the base are checked, so existing files do not fail.
 *
 *   pnpm check:credentials                  # base: origin/main
 *   BASE=<ref> pnpm check:credentials
 *
 * For a value that is not a secret, add `credential-check-allow: <reason>` on the same line.
 */
import { execFileSync } from 'node:child_process';

const base = process.env.BASE || 'origin/main';
// Lockfiles and binary or export formats are excluded at the git level to keep the diff small.
const EXCLUDE = [
  'pnpm-lock.yaml',
  'package-lock.json',
  '*.pdf',
  '*.html',
  '*.png',
  '*.jpg',
  '*.jpeg',
  '*.gif',
  '*.ico',
  '*.woff',
  '*.woff2',
].map((glob) => `:(exclude,glob)**/${glob}`);
// A value that is clearly not a literal: env lookups, interpolation, placeholders, generated values.
const NOT_A_LITERAL =
  /process\.env|import\.meta\.env|\$\{|<[^>]+>|randomUUID|crypto\.|\.\.\.|\*{3,}|x{4,}/i;
const RULES = [
  {
    name: 'credential assigned a string literal',
    pattern:
      /\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\b["']?\s*[:=]\s*(["'`])([^"'`\s]{3,})\2/i,
  },
  {
    name: 'fallback default credential',
    pattern: /\?\?\s*(["'`])(password|postgres|secret|changeme|admin)\1/i,
  },
  {
    name: 'credentials in a connection URL',
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"`]+:[^\s/@'"`]+@/i,
  },
  {
    name: 'password in a connection string',
    pattern: /\bpassword=(?!['"`]?\s*\|\|)[^\s;'"`&]{2,}/i,
  },
];

let diff;
try {
  diff = execFileSync(
    'git',
    ['diff', '-U0', '--no-color', `${base}...HEAD`, '--', '.', ...EXCLUDE],
    {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
} catch (error) {
  const reason = error instanceof Error ? (error.code ?? error.message.split('\n')[0]) : error;
  console.error(`check:credentials could not diff against ${base}: ${reason}`);
  process.exit(2);
}

const findings = [];
let file = null;
let line = 0;
for (const raw of diff.split('\n')) {
  if (raw.startsWith('+++ ')) {
    file = raw.startsWith('+++ b/') ? raw.slice(6) : null;
    continue;
  }
  const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
  if (hunk) {
    line = Number(hunk[1]);
    continue;
  }
  if (!file) continue;
  if (raw.startsWith('+')) {
    const text = raw.slice(1);
    if (!/credential-check-allow:\s*\S/.test(text)) {
      for (const rule of RULES) {
        const match = text.match(rule.pattern);
        if (match && !NOT_A_LITERAL.test(match[0])) {
          findings.push(`${file}:${line}  ${rule.name}`);
          break;
        }
      }
    }
    line += 1;
  } else if (!raw.startsWith('-')) {
    line += 1;
  }
}

if (findings.length > 0) {
  // Report locations only; never echo the matched value.
  console.error(
    `Credential literals in added lines (base ${base}). Read them from env vars instead:\n`
  );
  console.error(`  ${findings.join('\n  ')}`);
  process.exit(1);
}
console.info(`check:credentials passed (base ${base}).`);
