// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const script = path.resolve(__dirname, '../../scripts/ui/check-raw-controls.mjs');
const baselineRelative = 'scripts/ui/raw-controls-baseline.json';
const emptyBaseline = {
  legacyFiles: {},
  legacyUiControls: {},
  legacyNativeDialogs: {},
  legacyDetails: {},
};
const tempDirs: Array<string> = [];

function project(files: Record<string, string>, baseline: object = emptyBaseline): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-guard-'));
  tempDirs.push(dir);
  const all: Record<string, string> = {
    [baselineRelative]: JSON.stringify(baseline),
    ...files,
  };
  for (const [relative, content] of Object.entries(all)) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

function runGuard(dir: string, args: Array<string> = [], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: dir,
    encoding: 'utf8',
    // A temp dir is not a git repo, so the base-branch comparison is skipped unless a test opts in.
    env: {
      ...process.env,
      CI: '',
      GITHUB_ACTIONS: '',
      // Actions sets GITHUB_BASE_REF on PR runs; clear it so the guard's fallback doesn't leak in.
      GITHUB_BASE_REF: '',
      UI_GUARD_BASE_REF: 'refs/none',
      ...env,
    },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('ui guard: native dialogs', () => {
  it('flags every way of calling the browser dialogs', () => {
    const dir = project({
      'apps/web/src/a.tsx': [
        'export function A(x: string) {',
        '  window.confirm(x);',
        '  window?.confirm(x);',
        "  window['confirm'](x);",
        '  (window as Window).confirm(x);',
        '  window.confirm?.(x);',
        '  globalThis.alert(x);',
        '  alert(x);',
        '  prompt(x);',
        '  return null;',
        '}',
      ].join('\n'),
      'apps/web/src/b.ts': "export const ok = () => window.confirm('x');\n",
      'packages/ui/src/components/c.tsx': "export const C = () => { prompt('x'); return null; };\n",
    });
    const { status, output } = runGuard(dir);
    expect(status).toBe(1);
    for (const line of [2, 3, 4, 5, 6, 7, 8, 9]) {
      expect(output).toContain(`apps/web/src/a.tsx:${line}`);
    }
    expect(output).toContain('apps/web/src/b.ts:1');
    expect(output).toContain('packages/ui/src/components/c.tsx:1');
  });

  it('ignores strings, JSX text, comments, member calls, local functions and allow comments', () => {
    const dir = project({
      'apps/web/src/ok.tsx': [
        "const message = 'call window.confirm(x) to ask';",
        '// window.confirm(x)',
        '/* alert(x) */',
        'async function confirm() {}',
        'export function B({ onConfirm }: { onConfirm: () => void }) {',
        "  dialog.confirm('member');",
        '  onConfirm();',
        '  handleConfirm();',
        '  void confirm();',
        '  // ui-guard-allow: legacy embed',
        "  window.alert('allowed');",
        '  return <p>Use window.confirm(x) and {message}</p>;',
        '}',
      ].join('\n'),
    });
    const { status, output } = runGuard(dir);
    expect(output).not.toContain('native-dialogs');
    expect(status).toBe(0);
  });
});

describe('ui guard: lexical scope', () => {
  it('exempts a shadowed name only where it is shadowed, and flags a real call in the same file', () => {
    const dir = project({
      'apps/web/src/a.tsx': [
        'export function ask(confirm: (m: string) => boolean) {',
        "  return confirm('shadowed parameter');",
        '}',
        'export function local({ prompt }: { prompt: () => void }) {',
        '  prompt();',
        '}',
        'export function shadowedWindow() {',
        '  const { window } = props;',
        "  window.confirm('local window');",
        '}',
        'export function real() {',
        "  return confirm('genuine');",
        '}',
        'export function realWindow() {',
        "  return window.alert('genuine');",
        '}',
      ].join('\n'),
    });
    const { status, output } = runGuard(dir);
    expect(status).toBe(1);
    expect(output).toContain('apps/web/src/a.tsx: 2 found');
    expect(output).toContain('apps/web/src/a.tsx:12 confirm()');
    expect(output).toContain('apps/web/src/a.tsx:15 alert()');
    for (const line of [2, 5, 9]) expect(output).not.toContain(`a.tsx:${line} `);
  });

  it('treats imports, destructuring and top-level declarations as local bindings', () => {
    const dir = project({
      'apps/web/src/ok.tsx': [
        "import { confirm } from './dialogs';",
        'const [alert] = useThing();',
        "export const run = () => { confirm('x'); alert('y'); };",
      ].join('\n'),
    });
    expect(runGuard(dir).status).toBe(0);
  });
});

describe('ui guard: details and controls', () => {
  it('flags raw details and raw controls in both directories, but not primitives or hidden inputs', () => {
    const dir = project({
      'apps/web/src/a.tsx':
        'export const A = () => <details><summary>s</summary><input type="hidden" /><button>x</button></details>;\n',
      'packages/ui/src/components/c.tsx':
        'export const C = () => <div><button>x</button><input /><select /><textarea /><details /></div>;\n',
      'packages/ui/src/primitives/p.tsx': 'export const P = () => <button>ok</button>;\n',
    });
    const { status, output } = runGuard(dir);
    expect(status).toBe(1);
    expect(output).toContain('apps/web/src/a.tsx:1 <details>');
    expect(output).toContain('apps/web/src/a.tsx:1 <button>');
    expect(output).not.toContain('a.tsx:1 <input>');
    expect(output).toContain('packages/ui/src/components/c.tsx: 4 found');
    expect(output).toContain('packages/ui/src/components/c.tsx:1 <details>');
    expect(output).not.toContain('primitives/p.tsx');
  });

  it('ignores element names in strings, comments and look-alike components', () => {
    const dir = project({
      'apps/web/src/ok.tsx': [
        "const html = '<details><button>';",
        '// <details> and <button> in a comment',
        'export const A = () => (',
        '  <div>',
        '    <Details />',
        '    <p>Write &lt;details&gt; or <code>{"<button>"}</code></p>',
        '    {/* ui-guard-allow: native picker */}',
        '    <input type="file" />',
        '  </div>',
        ');',
      ].join('\n'),
    });
    expect(runGuard(dir).status).toBe(0);
  });
});

describe('ui guard: baseline', () => {
  it('allows files up to their baseline count and reports stale entries', () => {
    const source = 'export const A = () => <details />;\n';
    const dir = project(
      { 'apps/web/src/a.tsx': source },
      { ...emptyBaseline, legacyDetails: { 'apps/web/src/a.tsx': 1 } }
    );
    expect(runGuard(dir).status).toBe(0);

    fs.writeFileSync(path.join(dir, 'apps/web/src/a.tsx'), 'export const A = () => null;\n');
    const stale = runGuard(dir);
    expect(stale.status).toBe(1);
    expect(stale.output).toContain('now 0, baseline says 1');
  });
});

describe('ui guard: baseline ratchet against the base branch', () => {
  function repoWithBase(baseline: object): string {
    const dir = project(
      { 'apps/web/src/a.tsx': 'export const A = () => <details />;\n' },
      baseline
    );
    const git = (...args: Array<string>) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], {
        cwd: dir,
        stdio: 'ignore',
      });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    return dir;
  }
  const baseEnv = { UI_GUARD_BASE_REF: 'HEAD' };

  it('rejects a raised count or a new file, even though the candidate baseline matches the code', () => {
    const dir = repoWithBase({ ...emptyBaseline, legacyDetails: { 'apps/web/src/a.tsx': 1 } });
    fs.writeFileSync(path.join(dir, 'apps/web/src/b.tsx'), 'export const B = () => <details />;\n');
    fs.writeFileSync(
      path.join(dir, baselineRelative),
      JSON.stringify({
        ...emptyBaseline,
        legacyDetails: { 'apps/web/src/a.tsx': 1, 'apps/web/src/b.tsx': 1 },
      })
    );
    const { status, output } = runGuard(dir, [], baseEnv);
    expect(status).toBe(1);
    expect(output).toContain('[details] apps/web/src/b.tsx: 0 -> 1');
  });

  it('refuses --write-baseline when it would raise a count', () => {
    const dir = repoWithBase({ ...emptyBaseline, legacyDetails: { 'apps/web/src/a.tsx': 1 } });
    fs.writeFileSync(
      path.join(dir, 'apps/web/src/a.tsx'),
      'export const A = () => <><details /><details /></>;\n'
    );
    const { status, output } = runGuard(dir, ['--write-baseline'], baseEnv);
    expect(status).toBe(1);
    expect(output).toContain('[details] apps/web/src/a.tsx: 1 -> 2');
    expect(
      JSON.parse(fs.readFileSync(path.join(dir, baselineRelative), 'utf8')).legacyDetails
    ).toEqual({
      'apps/web/src/a.tsx': 1,
    });
  });

  it('compares a section that is new on this PR with a scan of the base tree', () => {
    const dir = repoWithBase({ legacyFiles: {} });
    // The base tree already has one <details>, so one is allowed; a second is a raise.
    fs.writeFileSync(
      path.join(dir, baselineRelative),
      JSON.stringify({ ...emptyBaseline, legacyDetails: { 'apps/web/src/a.tsx': 1 } })
    );
    expect(runGuard(dir, [], baseEnv).status).toBe(0);

    fs.writeFileSync(
      path.join(dir, 'apps/web/src/a.tsx'),
      'export const A = () => <><details /><details /></>;\n'
    );
    fs.writeFileSync(
      path.join(dir, baselineRelative),
      JSON.stringify({ ...emptyBaseline, legacyDetails: { 'apps/web/src/a.tsx': 2 } })
    );
    const { status, output } = runGuard(dir, [], baseEnv);
    expect(status).toBe(1);
    expect(output).toContain('[details] apps/web/src/a.tsx: 1 -> 2');
  });

  function gitIn(dir: string, ...args: Array<string>) {
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], {
      cwd: dir,
      stdio: 'ignore',
    });
  }

  it('treats a base commit that predates the baseline file as all-new sections', () => {
    const dir = project({ 'apps/web/src/a.tsx': 'export const A = () => <details />;\n' });
    fs.rmSync(path.join(dir, baselineRelative));
    gitIn(dir, 'init', '-q');
    gitIn(dir, 'add', '-A');
    gitIn(dir, 'commit', '-q', '-m', 'base without baseline');
    // The candidate adds the baseline file: one <details> is allowed (the base tree has one).
    fs.mkdirSync(path.dirname(path.join(dir, baselineRelative)), { recursive: true });
    fs.writeFileSync(
      path.join(dir, baselineRelative),
      JSON.stringify({ ...emptyBaseline, legacyDetails: { 'apps/web/src/a.tsx': 1 } })
    );
    const ci = { CI: 'true', UI_GUARD_BASE_REF: 'HEAD' };
    expect(runGuard(dir, [], ci).status).toBe(0);

    // Raising a count over the scan of the base tree still fails.
    fs.writeFileSync(
      path.join(dir, 'apps/web/src/a.tsx'),
      'export const A = () => <><details /><details /></>;\n'
    );
    fs.writeFileSync(
      path.join(dir, baselineRelative),
      JSON.stringify({ ...emptyBaseline, legacyDetails: { 'apps/web/src/a.tsx': 2 } })
    );
    const { status, output } = runGuard(dir, [], ci);
    expect(status).toBe(1);
    expect(output).toContain('[details] apps/web/src/a.tsx: 1 -> 2');
  });

  it("shows git's command error when git fails without printing anything", () => {
    const dir = repoWithBase({ ...emptyBaseline, legacyDetails: { 'apps/web/src/a.tsx': 1 } });
    // An unrelated root commit: `git merge-base` exits 1 with an empty stderr.
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
    gitIn(dir, 'checkout', '-q', '--orphan', 'unrelated');
    gitIn(dir, 'commit', '-q', '--allow-empty', '-m', 'unrelated root');
    gitIn(dir, 'checkout', '-q', branch);
    const { status, output } = runGuard(dir, [], { CI: 'true', UI_GUARD_BASE_REF: 'unrelated' });
    expect(status).toBe(1);
    expect(output).toContain('ref: unrelated');
    expect(output).toContain('Command failed: git merge-base HEAD unrelated');
    expect(output).not.toContain('undefined');
  });

  const unreadableProject = () =>
    project(
      { 'apps/web/src/a.tsx': 'export const A = () => <details />;\n' },
      { ...emptyBaseline, legacyDetails: { 'apps/web/src/a.tsx': 1 } }
    );

  it('warns and skips locally when the base ref is unavailable', () => {
    const { status, output } = runGuard(unreadableProject());
    expect(status).toBe(0);
    expect(output).toContain('ratchet check skipped');
    expect(output).toContain('refs/none');
  });

  it('fails in CI when the base cannot be read, naming the ref and the git error', () => {
    const { status, output } = runGuard(unreadableProject(), [], { CI: 'true' });
    expect(status).toBe(1);
    expect(output).toContain('ref: refs/none');
    expect(output).toMatch(/not a git repository|Not a valid object name/i);
  });

  it('fails in CI when no base ref is configured', () => {
    const { status, output } = runGuard(unreadableProject(), [], {
      CI: 'true',
      UI_GUARD_BASE_REF: '',
    });
    expect(status).toBe(1);
    expect(output).toContain('UI_GUARD_BASE_REF is not set');
  });

  it('--write-baseline reports when it could not compare', () => {
    const local = runGuard(unreadableProject(), ['--write-baseline']);
    expect(local.status).toBe(0);
    expect(local.output).toContain('WITHOUT comparing');
    const ci = runGuard(unreadableProject(), ['--write-baseline'], { CI: 'true' });
    expect(ci.status).toBe(1);
  });
});
