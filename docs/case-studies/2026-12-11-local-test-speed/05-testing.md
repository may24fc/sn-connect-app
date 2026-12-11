# 05 — Testing

> Two layers. **Unit** tests answer "does the logic decide correctly?" with real processes and real
> sockets for the lane, and synthetic process lists for cleanup. **Runtime** checks answer "does it
> work on the real machine?" with real Playwright runs.

## Tests added

| File | Cases | Covers |
| --- | --- | --- |
| `tests/scripts/local-test-speed/local-lanes.test.ts` | 20 | Port derivation (deterministic, range, distinct paths, Windows normalisation, CI ports); four processes contending for one lane at the same instant; a killed run (its child keeps no lane); a killed child (the run keeps its lane); release by a live process; N lanes and the waiting message; lane range validation (base 0, past 65535, overlap with a server port, invalid env value); an unusable lane port skipped; all unusable fails; skip rules; acquire and inherit; opt-out; the port check and its skip cases; the reuse matrix; a real listener |
| `tests/scripts/local-test-speed/dev-cleanup.test.ts` | 14 | Process kinds; port parsing; worktree detection under a home directory with spaces; own-evidence orphan rules; runner, lane and unknown-lane holds; non-Playwright ports; `pnpm dev:web` on 3001 (live and deleted worktree); a recycled parent pid; never listing foreign processes; the printed single-process command; no code path that terminates a process |
| `tests/scripts/local-test-speed/affected-unit.test.ts` | 15 | Related-file selection; 7 full-run triggers; files outside the suite; deleted files; Windows separators; a migration-only change; a script run as a subprocess; tests that name a changed file; mapped tests that no longer exist; the real git collector with a space and non-ASCII characters in paths |

The tests live under `tests/scripts/local-test-speed/`, not `tests/scripts/playwright/`, because
the root Vitest config excludes `**/playwright/**` (see `adr.md`).

## The key assertions

The lane tests use real processes and real sockets. A client script (`fixtures/lane-client.cjs`)
is started several times. Each copy writes a "ready" file once loaded and then spins until a "go"
file appears; the test waits for every ready file before writing "go", so no fixed delay decides
whether they really start together (round 2):

Source: tests/scripts/local-test-speed/local-lanes.test.ts:88-91
```ts
async function releaseTogether(clients: Array<{ ready: string }>) {
  await Promise.all(clients.map(({ ready }) => waitFor(() => readResult(ready))));
  fs.writeFileSync(path.join(lockDir, 'go'), '');
}
```

Source: tests/scripts/local-test-speed/local-lanes.test.ts:136-145
```ts
  it('lets exactly one of several simultaneous runs in, with no startup errors', async () => {
    const clients = [1, 2, 3, 4].map((n) => startClient('contend', `c${n}`, '4000'));
    await releaseTogether(clients);
    const outcomes = await Promise.all(
      clients.map(({ result }) => waitFor(() => readResult(result)))
    );
    expect(outcomes.filter((o) => o.startsWith('error:'))).toEqual([]);
    expect(outcomes.filter((o) => o === 'acquired')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'busy')).toHaveLength(3);
  }, 30_000);
```

A client reports `busy` only when acquisition timed out waiting, and `error:<message>` for
anything else, so a startup failure can't pass as contention.

Both death directions. Killing the run frees the lane even though the run's child process lives on,
and killing only the child leaves the lane with the run:

Source: tests/scripts/local-test-speed/local-lanes.test.ts:147-161
```ts
  it('frees the lane at once when the run is killed, even if its child process lives on', async () => {
    const holder = startClient('hold', 'holder');
    await releaseTogether([holder]);
    const result = await waitFor(() => readResult(holder.result));
    expect(result).toMatch(/^acquired \d+$/);
    const childPid = Number(result.split(' ')[1]);
    extraPids.push(childPid);
    expect(lanes.listLanes({ portBase, count: 1, lockDir })).toHaveLength(1);

    holder.child.kill('SIGKILL');
    const held = lanes.acquireLane({ maxLanes: 1, portBase, lockDir, timeoutMs: 5_000 });
    expect(held.port).toBe(portBase);
    expect(isAlive(childPid)).toBe(true); // The run's child did not inherit the lane.
    held.release();
  }, 30_000);
```

Source: tests/scripts/local-test-speed/local-lanes.test.ts:163-172
```ts
  it("keeps the lane while the run lives, even when the run's child process is killed", async () => {
    const holder = startClient('hold', 'holder');
    await releaseTogether([holder]);
    const childPid = Number((await waitFor(() => readResult(holder.result))).split(' ')[1]);
    process.kill(childPid, 'SIGKILL');
    await waitFor(() => (isAlive(childPid) ? null : true));
    expect(() => lanes.acquireLane({ maxLanes: 1, portBase, lockDir, timeoutMs: 1_000 })).toThrow(
      expect.objectContaining({ code: 'LANE_TIMEOUT' })
    );
  }, 30_000);
```

The child is spawned detached. On Windows, libuv puts a normal child into a job object that is
killed with its parent, which would hide the case the test is about.

Ports come from the OS at setup (`freePortBase`: bind port 0, check the next ports, retry on any
collision), so a parallel suite or another program can't make these tests flaky.

`dev:cleanup` is list-only, and a test keeps it that way:

Source: tests/scripts/local-test-speed/dev-cleanup.test.ts:239-244
```ts
  it('has no code path that terminates a process', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'scripts/dev/cleanup.mjs'), 'utf8');
    // No process.kill, and taskkill/kill appear only inside the printed command string.
    expect(source).not.toMatch(/process\.kill\(/);
    expect(source).not.toMatch(/['"](taskkill|kill)['"]/);
  });
```

The `-z` test runs the real collector on a throwaway repository. Without `-z`, git prints both
paths quoted and octal-escaped, and the test fails:

Source: tests/scripts/local-test-speed/affected-unit.test.ts:127-135
```ts
      git('checkout', '-q', '-b', 'feature');
      fs.mkdirSync(path.join(repo, 'dir with space'));
      fs.writeFileSync(path.join(repo, 'dir with space', 'café.ts'), 'export {};\n');
      git('add', '.');
      git('commit', '-q', '-m', 'change');
      fs.writeFileSync(path.join(repo, "naïve 'quoted'.ts"), 'export {};\n');

      const files = collectChangedFiles(repo);
      expect(files).toContain('dir with space/café.ts');
```

## Edge cases covered

- A lane port that can't be bound and has no listener (reserved, excluded) is skipped with a
  warning; only an all-unusable range fails, with a message naming `PLAYWRIGHT_LANE_PORT_BASE`.
- `PLAYWRIGHT_LANE_PORT_BASE=0`, `abc`, or a range covering the server port fails before binding.
- A release by a process that no longer owns the advisory file leaves the file alone.
- A run with `PLAYWRIGHT_BASE_URL` (an external server by design) skips the port check.
- Paths in `C:\Work\Repo` and `c:/work/repo` form get the same port.
- A worktree under a home directory with a space in its name is still recognised, and a deleted one
  is recognised as deleted.
- A `pnpm dev:web` server on 3001 in a deleted worktree is still never flagged.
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
| Same, after review round 2 | 49/49 passed; the lane tests passed 5 runs in a row |
| `-z` test with `-z` removed from the collector (local check, reverted) | Failed, as intended |
| Two real runs 8 s apart after round 1 (machine under load, about 0.8 GB free) | The second waited 934 s, printing the holder, then passed; the first hit the 180 s web-server timeout under load. `pnpm dev:cleanup` during the first run listed its 10 processes as owned, 0 orphans |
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

- That queueing holds with more than two runs, or across two different worktrees. The runtime
  checks used two runs from the same worktree.
- That the integration config's lane works in a real run. Only `--list` was run for it, which skips
  the lane.
- That the lean Supabase stack serves every real-stack spec. That needs the shared stack restarted.
- That the listening-port evidence works outside Windows: `ps` gives no listening ports, so on
  macOS and Linux only a server's own `--port` counts.
