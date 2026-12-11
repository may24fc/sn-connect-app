# 04 — Patterns

> Each pattern has a general description and how it shows up in this feature. A catalog of
> patterns across case studies is in [`../patterns/`](../patterns/).

## 1. Lock files as a cross-process semaphore

#### In general

When processes that don't know each other need to share a scarce resource, an exclusive file create
(`O_CREAT | O_EXCL`, Node's `'wx'` flag) is the most portable mutual-exclusion primitive available.
It needs no daemon and no native module, and it works the same on Windows and POSIX. A semaphore
with N slots is N lock files. The hard part is never the lock. It's what happens when the holder
dies without releasing it.

#### In this feature

`lane-<n>.json` files in `os.tmpdir()`, created under a short `guard.lock`. Each file records who
holds it (pid, worktree, port, config, start time), which lets a waiting run print a useful message
instead of hanging silently.

## 2. Stale-lock recovery needs two signals

#### In general

"Is the owner still alive?" is the obvious staleness test, and it's not enough on its own: operating
systems reuse process ids, so a dead owner's pid can come back as an unrelated process. Combine
liveness with a maximum age, and make recovery visible (log it), so crashed holders don't go
unnoticed.

#### In this feature

`isStale` checks `process.kill(pid, 0)` (where `EPERM` still means alive) and a 3-hour maximum age.
Recovery happens inside the guard, and the caller logs each recovered lane.

Known limit: the guard's own staleness check (older than 10 s) has a narrow race. Two processes
could both judge an abandoned guard stale at the same instant. That needs a process to have died
inside a millisecond-long critical section and two waiters to be woken in the same 25 ms window.
That's accepted for a developer tool, and recorded here instead of hidden.

## 3. Derive, don't allocate

#### In general

When each of many independent agents needs its own value from a small space (a port, a temp
directory, a database name), deriving it from a stable identity (a hash of a path) avoids shared
state entirely: no registry, no lock and no cleanup. The cost is the chance of collision, which you
estimate and guard separately.

#### In this feature

`3200 + (sha256(path) mod 266) × 3`. With five worktrees, the chance that any two collide is about
4%. The lane cap (one run at a time by default) means two colliding worktrees can't run at the same
time, and `pnpm dev:cleanup` shows which worktree owns a server on a port.

## 4. Gate at the earliest hook that covers every entry point

#### In general

When adding a cross-cutting gate to a tool, find the earliest point that every invocation passes
through, and check the tool's actual lifecycle order rather than the documented intent of each hook.

#### In this feature

The config module is the one place `pnpm test:e2e*`, `npx playwright test` and IDE runners all load.
`globalSetup` looks like the right hook, but Playwright starts the `webServer` before it. So the gate
is a blocking call at config load, with environment inheritance so workers don't take it again.

## 5. Fail toward safety in destructive tools

#### In general

A cleanup tool that kills processes should need positive proof before it acts: the process is
provably ours, and provably abandoned. Anything it can't classify is left alone. A default of "list
only" lets people see what it would do before it does it.

#### In this feature

`pnpm dev:cleanup` lists by default. It only considers processes whose command line, or a relative's,
is inside a known checkout, and it never treats a human's `pnpm dev:web` in a live worktree as an
orphan. The test suite includes a home directory with spaces, the exact input that would have made a
looser regex misread a live worktree as deleted.

## 6. Measure under contention, or don't claim

#### In general

On a shared machine, a single timing is mostly noise. Record the load next to each sample, take
medians, compare before and after under similar load, and don't measure at all when the machine is
saturated. A number taken then measures the neighbors.

#### In this feature

The harness records free memory and the Node process count with every sample. When free RAM was
0.1 GB with seven lanes running, the capacity scheduler held all measurement, and the record says so
instead of publishing numbers (see `06-results.md`).
