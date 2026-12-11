// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { planAffectedRun } from '../../../scripts/test/affected-unit.mjs';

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
    expect(plan).toEqual({
      mode: 'related',
      files: ['apps/web/src/lib/a.ts', 'apps/web/src/components/B.tsx'],
      reason: '2 changed source file(s)',
    });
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
      ['apps/www/src/page.tsx', 'e2e/x.spec.ts', 'tests/rls/y.rls.test.ts', 'apps/web/src/gone.ts'],
      (file) => file !== 'apps/web/src/gone.ts'
    );
    expect(plan).toEqual({
      mode: 'none',
      files: [],
      reason: 'no unit-test-relevant files changed',
    });
  });

  it('normalises Windows separators', () => {
    expect(planAffectedRun(['apps\\web\\src\\lib\\a.ts'], allExist).files).toEqual([
      'apps/web/src/lib/a.ts',
    ]);
    expect(planAffectedRun(['apps\\web\\package.json'], allExist).mode).toBe('full');
  });
});
