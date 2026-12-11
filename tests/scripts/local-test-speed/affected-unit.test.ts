// @vitest-environment node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectChangedFiles,
  fileReadingTests,
  planAffectedRun,
} from '../../../scripts/test/affected-unit.mjs';

const allExist = () => true;

describe('test:affected plan', () => {
  it('runs related tests for changed source files only', () => {
    const plan = planAffectedRun(
      [
        'apps/web/src/lib/a.ts',
        'apps/web/src/components/B.tsx',
        'docs/README.md',
        'apps/web/src/lib/a.ts',
      ],
      allExist
    );
    expect(plan).toMatchObject({
      mode: 'related',
      files: ['apps/web/src/lib/a.ts', 'apps/web/src/components/B.tsx'],
    });
    expect(plan.reason).toMatch(/^2 changed source file\(s\)/);
  });

  it.each([
    'vitest.config.ts',
    'tests/setup.ts',
    'package.json',
    'apps/web/package.json',
    'pnpm-lock.yaml',
    'tsconfig.base.json',
    'apps/web/tsconfig.json',
  ])('falls back to the full suite when %s changed', (file) => {
    const plan = planAffectedRun(['apps/web/src/lib/a.ts', file], allExist);
    expect(plan.mode).toBe('full');
    expect(plan.reason).toBe(`${file} changed`);
  });

  it('skips files outside the root suite and deleted files', () => {
    const plan = planAffectedRun(
      [
        'apps/www/src/page.tsx',
        'e2e/x.spec.ts',
        'tests/rls/y.rls.test.ts',
        'tests/lib/gone.test.ts',
      ],
      (file) => file !== 'tests/lib/gone.test.ts'
    );
    expect(plan).toEqual({
      mode: 'none',
      files: [],
      tests: [],
      reason: 'no unit-test-relevant files changed',
    });
  });

  it('normalises Windows separators', () => {
    expect(planAffectedRun(['apps\\web\\src\\lib\\a.ts'], allExist).files).toEqual([
      'apps/web/src/lib/a.ts',
    ]);
    expect(planAffectedRun(['apps\\web\\package.json'], allExist).mode).toBe('full');
  });

  it('runs the policy-parity test for a migration-only change', () => {
    const plan = planAffectedRun(['supabase/migrations/20261211000000_add_policy.sql'], allExist);
    expect(plan).toEqual({
      mode: 'related',
      files: [],
      tests: ['tests/migrations/privileged-policy-parity.test.ts'],
      reason: '0 changed source file(s), 1 test(s) that read changed files',
    });
  });

  it('runs the UI guard tests when the script they run as a subprocess changes', () => {
    const plan = planAffectedRun(['scripts/ui/check-raw-controls.mjs'], allExist);
    expect(plan.mode).toBe('related');
    expect(plan.tests).toContain('tests/scripts/ui-guard.test.ts');
  });

  it('finds tests whose text names a changed non-imported file', () => {
    const sources = new Map([
      ['tests/scripts/reads-fixture.test.ts', "readFileSync('scripts/data/fixture.json')"],
      ['tests/scripts/unrelated.test.ts', 'expect(1).toBe(1)'],
    ]);
    expect(fileReadingTests(['scripts/data/fixture.json'], sources)).toContain(
      'tests/scripts/reads-fixture.test.ts'
    );
    expect(fileReadingTests(['scripts/data/fixture.json'], sources)).not.toContain(
      'tests/scripts/unrelated.test.ts'
    );
    const plan = planAffectedRun(['docs/notes.md'], allExist, sources);
    expect(plan.mode).toBe('none');
  });

  it('drops mapped tests that no longer exist', () => {
    const plan = planAffectedRun(
      ['supabase/migrations/x.sql'],
      (file) => !file.startsWith('tests/migrations/')
    );
    expect(plan.mode).toBe('none');
  });
});

describe('test:affected git collection', () => {
  it('keeps paths with spaces and non-ASCII characters intact (NUL-separated git output)', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-git-'));
    const git = (...args: Array<string>) =>
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
        cwd: repo,
        stdio: 'ignore',
      });
    try {
      git('init', '-q', '-b', 'main');
      // The default: without -z, git would print these paths quoted and octal-escaped.
      git('config', 'core.quotePath', 'true');
      fs.writeFileSync(path.join(repo, 'base.ts'), 'export {};\n');
      git('add', '.');
      git('commit', '-q', '-m', 'base');
      git('checkout', '-q', '-b', 'feature');
      fs.mkdirSync(path.join(repo, 'dir with space'));
      fs.writeFileSync(path.join(repo, 'dir with space', 'café.ts'), 'export {};\n');
      git('add', '.');
      git('commit', '-q', '-m', 'change');
      fs.writeFileSync(path.join(repo, "naïve 'quoted'.ts"), 'export {};\n');

      const files = collectChangedFiles(repo);
      expect(files).toContain('dir with space/café.ts');
      expect(files).toContain("naïve 'quoted'.ts");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);
});
