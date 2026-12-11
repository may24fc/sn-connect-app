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
lane is now a loopback socket held by a small child process that exits when the runner's pipe
closes. A crashed run frees its lane the instant it dies, and the JSON file only tells a waiting run
whom it is waiting for.

## 2. A lock you can't take synchronously belongs in a child process

#### In general

Some code paths must block: a config file a tool loads synchronously, a module initializer. If the
lock primitive is asynchronous (Node's `server.listen()` completes on a later event-loop turn), take
it in a child process and wait for the child's answer with a real blocking sleep. Tie the child's
life to the parent's with a pipe, so the lock can't outlive the process it protects.

#### In this feature

`acquireLane` spawns `lane-holder.js` with a `stdin` pipe and polls a status file the holder appends
to, using `Atomics.wait` to sleep without spinning. On Windows the status file has to be
append-only: renaming over a file the parent has open fails with `EPERM`.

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

A cleanup tool that kills processes should need positive proof, from the process itself, before it
acts: its own command line or working directory shows it is ours, and its own state shows it is
abandoned. A process tree is not proof. Parent pids are reused, and a snapshot is stale by the time
you act on it, so check identity again (pid, command line, creation time) immediately before each
kill and kill only that one pid. Anything the tool can't classify is reported and left alone. A
default of "list only" lets people see what it would do before it does it.

#### In this feature

`pnpm dev:cleanup` lists by default. It stops a process only when its own command line names the
worktree and either the worktree is gone or its own port is one of that worktree's Playwright ports,
with no lane or runner there. Ports 3000 and 3001 are never targets. Ancestry only labels rows, and
only through parents created before their children. The tests include a recycled parent pid, a pid
reused between snapshot and kill, a `pnpm dev:web` server on 3001, and a home directory with spaces.

## 6. Measure under contention, or don't claim

#### In general

On a shared machine, a single timing is mostly noise. Record the load next to each sample, take
medians, compare before and after under similar load, and don't measure at all when the machine is
saturated. A number taken then measures the neighbors.

#### In this feature

The harness records free memory and the Node process count with every sample. When free RAM was
0.1 GB with seven lanes running, the capacity scheduler held all measurement, and the record says so
instead of publishing numbers (see `06-results.md`).
