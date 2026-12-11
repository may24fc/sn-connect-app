# 05 — Testing

> Two layers. **Unit** tests answer "does the logic decide correctly?" with real processes and real
> sockets for the lane, and synthetic process lists for cleanup. **Runtime** checks answer "does it
> work on the real machine?" with real Playwright runs. The second layer ran once the machine was
> quiet.

## Tests added

| File | Cases | Covers |
| --- | --- | --- |
| `tests/scripts/local-test-speed/local-lanes.test.ts` | 15 | Port derivation (deterministic, range, distinct paths, Windows normalisation, CI ports); four processes contending for one lane at the same instant; a holder killed while holding; release by a live process; N lanes and the waiting message; skip rules; acquire and inherit; opt-out; the port check and its skip cases; the reuse matrix; a real listener |
| `tests/scripts/local-test-speed/dev-cleanup.test.ts` | 15 | Process kinds; port parsing; worktree detection under a home directory with spaces; own-evidence stop rules; runner, lane and unknown-lane holds; non-Playwright ports; `pnpm dev:web` on 3001 (live and deleted worktree); a recycled parent pid; a pid reused between snapshot and kill; never listing foreign processes |
| `tests/scripts/local-test-speed/affected-unit.test.ts` | 14 | Related-file selection; 7 full-run triggers; files outside the suite; deleted files; Windows separators; a migration-only change; a script run as a subprocess; tests that name a changed file; mapped tests that no longer exist |

The tests live under `tests/scripts/local-test-speed/`, not `tests/scripts/playwright/`, because
the root Vitest config excludes `**/playwright/**` (see `adr.md`).

## The key assertions

The lane tests use real processes and real sockets. A small client script
(`fixtures/lane-client.cjs`) is started several times; every copy spins until a "go" file appears,
so they all try to take the lane at the same instant:

Source: tests/scripts/local-test-speed/local-lanes.test.ts:82-92
```ts
  it('lets exactly one of several simultaneous runs in', async () => {
    const goFile = path.join(lockDir, 'go');
    const results = [1, 2, 3, 4].map((n) => path.join(lockDir, `result-${n}`));
    for (const file of results) startClient('contend', goFile, file, '4000');
    // Give every client time to start and spin on the go file, then release them together.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    fs.writeFileSync(goFile, '');
    const outcomes = await Promise.all(results.map((file) => waitFor(() => readResult(file))));
    expect(outcomes.filter((o) => o === 'acquired')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'busy')).toHaveLength(3);
  }, 30_000);
```

The first version's tests faked this with timestamps and pre-written lock files, so they could not
catch the race that review round 1 found. The crash test kills a client that holds the lane with
`SIGKILL`, so no cleanup code runs at all, and the next acquisition must still succeed:

Source: tests/scripts/local-test-speed/local-lanes.test.ts:94-106
```ts
  it('frees the lane at once when the holder is killed (no stale state)', async () => {
    const goFile = path.join(lockDir, 'go');
    fs.writeFileSync(goFile, '');
    const result = path.join(lockDir, 'held');
    const child = startClient('hold', goFile, result);
    expect(await waitFor(() => readResult(result))).toBe('acquired');
    expect(lanes.listLanes({ portBase, count: 1, lockDir })).toHaveLength(1);

    child.kill('SIGKILL');
    // The killed run's holder sees its stdin close and exits; the port is free within a moment.
    const held = lanes.acquireLane({ maxLanes: 1, portBase, lockDir, timeoutMs: 5_000 });
    expect(held.port).toBe(portBase);
    held.release();
```

The cleanup tests build the real Windows process shape (runner, start script, `cmd.exe`, `pnpm`,
`next dev`, Next's server child). Only the two processes with their own proof are stopped:

Source: tests/scripts/local-test-speed/dev-cleanup.test.ts:136-147
```ts
  it('stops only the servers whose own command line and port prove they are a Playwright run', () => {
    const rows = classify(playwrightTree(LIVE));
    expect(
      stopped(rows)
        .map((row) => row.kind)
        .sort()
    ).toEqual(['next-dev', 'next-server']);
    // Wrappers carry no path of their own: listed under the inferred worktree, never stopped.
    const web = rows.find((row) => row.kind === 'playwright-web');
    expect(web).toMatchObject({ worktree: LIVE.toLowerCase(), port: 3872, stop: null });
    expect(web?.keep).toMatch(/^not owned/);
  });
```

The kill step is tested with a lookup that returns a different process for the same pid:

Source: tests/scripts/local-test-speed/dev-cleanup.test.ts:244-257
```ts
  it('skips a pid that was reused between the snapshot and the kill', () => {
    const killed: Array<number> = [];
    const reused = { ...target, startedAt: (target.startedAt ?? 0) + 1_000 };
    const changed = { ...target, commandLine: 'node "C:/elsewhere/server.js"' };
    for (const current of [reused, changed, null]) {
      const [outcome] = stopTargets([target], {
        lookup: () => current,
        kill: (pid: number) => killed.push(pid),
      });
      expect(outcome.outcome).toBe('skipped');
    }
    expect(killed).toEqual([]);
    expect(sameProcess(target, { ...target, startedAt: null })).toBe(false);
  });
```

And the case that started the `test:affected` fix:

Source: tests/scripts/local-test-speed/affected-unit.test.ts:64-72
```ts
  it('runs the policy-parity test for a migration-only change', () => {
    const plan = planAffectedRun(['supabase/migrations/20261211000000_add_policy.sql'], allExist);
    expect(plan).toEqual({
      mode: 'related',
      files: [],
      tests: ['tests/migrations/privileged-policy-parity.test.ts'],
      reason: '0 changed source file(s), 1 test(s) that read changed files',
    });
  });
```

## Edge cases covered

- A lane port that can't be used for a reason other than "in use" (for example a port Windows
  reserves) fails with a message naming `PLAYWRIGHT_LANE_PORT_BASE`, instead of waiting forever.
- A release by a process that no longer owns the advisory file leaves the file alone.
- A run with `PLAYWRIGHT_BASE_URL` (an external server by design) skips the port check.
- Paths in `C:\Work\Repo` and `c:/work/repo` form get the same port.
- A worktree under a home directory with a space in its name is still recognised, and a deleted one
  is recognised as deleted.
- A `pnpm dev:web` server on 3001 in a deleted worktree is still never a target.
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
| `pnpm exec vitest run tests/scripts/local-test-speed` (first version) | 36/36 passed |
| Same, after review round 1 | 44/44 passed; the lane tests passed 5 runs in a row |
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

- That queueing holds with more than two runs, or across two different worktrees. The runtime check
  used two runs from the same worktree.
- That the integration config's lane works in a real run. Only `--list` was run for it, which skips
  the lane.
- That the lean Supabase stack serves every real-stack spec. That needs the shared stack restarted.
- That `--kill-orphans` stops a real process. List mode was run against real processes, but killing
  other agents' processes to test it was out of the question. The kill step's identity re-check is
  covered by unit tests only.
- That the listening-port evidence works outside Windows: `ps` gives no listening ports, so on
  macOS and Linux only a server's own `--port` counts.
