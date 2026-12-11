# 05 — Testing

> Two layers. **Unit** tests answer "does the logic decide correctly?" with real files in a temp
> directory and synthetic process lists. **Runtime** checks answer "does it work on the real
> machine?" with real Playwright runs and real processes. The second layer ran once the machine was
> quiet.

## Tests added

| File | Cases | Covers |
| --- | --- | --- |
| `tests/scripts/local-test-speed/local-lanes.test.ts` | 16 | Port derivation (deterministic, range, distinct paths, Windows normalisation, CI ports); lane contention; N lanes; dead-pid, max-age and unreadable-file recovery; abandoned guard; release ownership; live-lane listing; skip rules; acquire and inherit; opt-out; waiting message and timeout |
| `tests/scripts/local-test-speed/dev-cleanup.test.ts` | 10 | Process kinds; port parsing; worktree detection under a home directory with spaces; orphan rules; kill roots through `cmd.exe`; never listing foreign or unrelated processes |
| `tests/scripts/local-test-speed/affected-unit.test.ts` | 10 | Related-file selection; 7 full-run triggers; files outside the suite; deleted files; Windows separators |

The tests live under `tests/scripts/local-test-speed/`, not `tests/scripts/playwright/`, because
the root Vitest config excludes `**/playwright/**` (see `adr.md`).

## The key assertions

Stale recovery uses a real dead pid, not a mocked liveness check. The test spawns a Node process
that prints its own pid and exits:

Source: tests/scripts/local-test-speed/local-lanes.test.ts:90-98
```ts
  it('recovers a lane whose pid has exited', () => {
    const gone = deadPid();
    expect(lanes.isPidAlive(gone)).toBe(false);
    lanes.tryAcquireLane({ owner: owner(gone), lockDir });

    const next = lanes.tryAcquireLane({ owner: owner(process.pid), lockDir });
    expect(next.acquired).toBe(true);
    expect(next.recovered).toEqual([expect.objectContaining({ lane: 1, pid: gone })]);
  });
```

Source: tests/scripts/local-test-speed/local-lanes.test.ts:100-108
```ts
  it('recovers a lane older than the maximum age even if its pid is alive (pid reuse)', () => {
    const start = Date.parse('2026-12-11T00:00:00Z');
    lanes.tryAcquireLane({ owner: owner(process.ppid), lockDir, now: () => start });

    const later = () => start + 181 * 60_000;
    const next = lanes.tryAcquireLane({ owner: owner(process.pid), lockDir, now: later });
    expect(next.acquired).toBe(true);
    expect(next.recovered).toHaveLength(1);
  });
```

The second case pins the pid-reuse defence: the holder's pid is alive (the test runner's parent),
but the lane is past its maximum age.

The guard test simulates a crash inside the critical section:

Source: tests/scripts/local-test-speed/local-lanes.test.ts:115-123
```ts
  it('breaks a guard file abandoned by a crashed process', () => {
    const guard = path.join(lockDir, 'guard.lock');
    fs.writeFileSync(guard, '999999');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(guard, old, old);

    expect(lanes.tryAcquireLane({ owner: owner(process.pid), lockDir }).acquired).toBe(true);
    expect(fs.existsSync(guard)).toBe(false);
  });
```

The cleanup tests build the real Windows process shape (runner, start script, `cmd.exe`, `pnpm`,
`next dev`, Next's server child) and check both directions of the rule:

Source: tests/scripts/local-test-speed/dev-cleanup.test.ts:126-138
```ts
  it('flags a Playwright server whose runner is gone, and kills it from the top of its tree', () => {
    const rows = classify(playwrightTree(LIVE));
    const orphans = rows.filter((row) => row.orphan);
    expect(orphans.map((row) => row.kind).sort()).toEqual(
      ['next-dev', 'next-server', 'playwright-web', 'pnpm-wrapper'].sort()
    );
    // The start script carries no path; it inherits the worktree and port from its children.
    expect(rows.find((row) => row.kind === 'playwright-web')).toMatchObject({
      worktree: LIVE.toLowerCase(),
      port: 3872,
    });
    expect(killRoots(rows).map((row) => row.pid)).toEqual([101]);
  });
```

Source: tests/scripts/local-test-speed/dev-cleanup.test.ts:155-165
```ts
  it('never flags a human-started `pnpm dev:web` server in a live worktree', () => {
    const devWeb = proc(
      300,
      1,
      `node "${LIVE}/apps/web/node_modules/.bin/../next/dist/bin/next" "dev" "--port" "3001"`,
      600
    );
    const rows = classify([devWeb]);
    expect(rows).toHaveLength(1);
    expect(rows[0].orphan).toBeNull();
  });
```

## Edge cases covered

- A lane file that isn't valid JSON (a crash mid-write) is recovered, not trusted.
- A release by a process that no longer owns the lane leaves the file alone.
- `PLAYWRIGHT_LANE_TIMEOUT_MIN=0` still prints the holder before it gives up.
- Paths in `C:\Work\Repo` and `c:/work/repo` form get the same port.
- A worktree under a home directory with a space in its name is still recognised, and a deleted one
  is recognised as deleted.
- `apps\web\package.json` (Windows separators) still triggers a full unit run.

## How to run

```bash
# Unit (no servers, no network)
pnpm exec vitest run tests/scripts/local-test-speed

# Plan only for affected unit tests
pnpm test:affected --dry-run

# List servers and lanes (read-only)
pnpm dev:cleanup
```

## Results

| Check | Result |
| --- | --- |
| `pnpm exec vitest run tests/scripts/local-test-speed` | 36/36 passed |
| Scoped `tsc --noEmit` of the four Playwright configs with `local-lanes.js` | No errors (after adding a JSDoc options type) |
| `pnpm precheck` | Passed |
| `pnpm dev:cleanup` against the real process table | Listed 12 processes in two other worktrees, 2,371 MB, 0 orphans; found a 1.7 GB server with no runner |
| `pnpm test:affected --dry-run` | `full: package.json changed` (correct for this branch) |
| `pnpm typecheck` (all packages, after the rebase) | Passed |
| Mocked spec, 12 runs on port 3950 (lane off and on, warm and cold) | 12/12 passed (`ui-mocked`) |
| Two real runs started 8 s apart | The second waited 40 s, printing the holder, then passed; one dev server at a time |
| `playwright test --config playwright.integration.config.ts --list` | The config loads with the derived port: 55 tests in 12 files |
| `pnpm dev:cleanup` after all runs | 0 processes left behind |
| `next dev --turbopack` with the same spec | Failed: `Module not found` for a pnpm transitive dependency until the 180 s web-server timeout. Reverted |

Timings are in `06-results.md`. The full `pnpm test:e2e:smoke` set was planned as the Turbopack
regression check. With Turbopack reverted, the shipped server is `main`'s webpack server on a
different port, so the single smoke spec above stands in for it.

## What these tests do not prove

- That queueing holds with more than two runs, or across two different worktrees. The runtime check used
  two runs from the same worktree.
- That the integration config's lane works in a real run. Only `--list` was run for it, which skips the
  lane.
- That the lean Supabase stack serves every real-stack spec. That needs the shared stack restarted.
- That `--kill-orphans` stops a real process tree. List mode was run against real processes, but
  killing other agents' processes to test it was out of the question.
