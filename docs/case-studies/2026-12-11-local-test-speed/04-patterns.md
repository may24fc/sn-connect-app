# 04 — Patterns

> Each pattern has a general description and how it shows up in this feature. A catalog of
> patterns across case studies is in [`../patterns/`](../patterns/).

## 1. Let the operating system own the lock

#### In general

When processes that don't know each other share a scarce resource, the safest lock is one the
operating system releases for you when the holder dies: a listening socket on a fixed port, an
`flock`ed file descriptor, a named mutex. Lock *files* look simpler but leave the hard part to you:
deciding when an abandoned file is stale, and deleting it without racing another process doing the
same. Every "read the file, decide, delete it" sequence is a window for two processes to both win.
A file can still say who holds the lock, as advisory information, as long as nothing trusts it for
ownership.

#### In this feature

The first version used `lane-<n>.json` files under a short guard file, with liveness and age checks
to recover lanes from crashed runs. Review round 1 showed the recovery steps raced (`adr.md`). Each
lane is now a socket the Playwright runner listens on itself. A crashed run frees its lane the
instant it dies, and the JSON file only tells a waiting run whom it is waiting for.

## 2. The lock must live in the process it protects

#### In general

A lock held by a helper process protects the helper, not the process that needs it. If the helper
dies, the real worker keeps going without the lock, and supervising the helper adds a second
failure mode. Before reaching for a helper because an API looks asynchronous, check whether a
synchronous path exists.

#### In this feature

Round 1 held the lane socket in a child process because `listen()` with a host is asynchronous.
Round 2 found the gap (a dead child left the run going without a lane) and the synchronous path:
without a host, Node binds before `listen()` returns. The runner now holds its own lane.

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

A tool that kills processes by pid has a window it can't close: between "this pid is the process I
mean" and the kill, the pid can change hands. Positive proof from the process itself (its own command
line and port, not its place in a process tree) narrows the window; a re-check right before the kill
narrows it further; neither removes it. When a wrong kill would hurt someone else's work, the safe
end state is to classify and print the command, and let a person decide.

#### In this feature

`pnpm dev:cleanup` went from killing trees (first version) to killing single pids after a re-check
(round 1) to listing only (round 2). It still flags a likely orphan only from the process's own
evidence, never on 3000/3001, and prints `taskkill /PID <pid> /F` for each. A test fails if a kill
call ever comes back.

## 6. Measure under contention, or don't claim

#### In general

On a shared machine, a single timing is mostly noise. Record the load next to each sample, take
medians, compare before and after under similar load, and don't measure at all when the machine is
saturated. A number taken then measures the neighbors.

#### In this feature

The harness records free memory and the Node process count with every sample. When free RAM was
0.1 GB with seven lanes running, the capacity scheduler held all measurement, and the record says so
instead of publishing numbers (see `06-results.md`).
