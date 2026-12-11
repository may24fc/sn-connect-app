import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * A second, real Postgres session for race tests: it can hold a transaction (and its row locks)
 * open while another request runs through the API. It drives `psql` inside the LOCAL Supabase
 * database container, so it can only ever reach the local stack. Runs as `postgres`, which
 * bypasses RLS: use it to arrange races and inspect privileges, never to assert RLS behaviour.
 */
export class SqlSession {
  private stdout = '';
  private stderr = '';
  private counter = 0;

  private constructor(private readonly proc: ChildProcessWithoutNullStreams) {
    proc.stdout.on('data', (chunk: Buffer) => {
      this.stdout += chunk.toString('utf8');
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString('utf8');
    });
  }

  static open(): SqlSession {
    const config = fs.readFileSync(path.join(process.cwd(), 'supabase', 'config.toml'), 'utf8');
    const projectId = config.match(/^project_id\s*=\s*"([^"]+)"/m)?.[1];
    if (!projectId) throw new Error('supabase/config.toml has no project_id');
    const proc = spawn(
      'docker',
      ['exec', '-i', `supabase_db_${projectId}`, 'psql', '-U', 'postgres', '-X', '-q', '-t', '-A'],
      { stdio: 'pipe' }
    );
    return new SqlSession(proc);
  }

  /** Runs SQL and resolves with its output once every statement has finished. */
  async run(sql: string, timeoutMs = 90_000): Promise<{ out: string; err: string }> {
    this.counter += 1;
    const marker = `__done_${this.counter}__`;
    const outStart = this.stdout.length;
    const errStart = this.stderr.length;
    this.proc.stdin.write(`${sql}\n\\echo ${marker}\n`);
    const deadline = Date.now() + timeoutMs;
    while (!this.stdout.includes(marker, outStart)) {
      if (Date.now() > deadline) throw new Error(`psql timed out: ${sql.slice(0, 80)}`);
      if (this.proc.exitCode !== null) throw new Error(`psql exited: ${this.stderr.slice(-400)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const out = this.stdout.slice(outStart, this.stdout.indexOf(marker, outStart)).trim();
    const err = this.stderr.slice(errStart).trim();
    // A failed statement aborts the held transaction silently, so the race would never happen.
    if (/\bERROR:/.test(err)) throw new Error(`psql error: ${err.slice(0, 400)}`);
    return { out, err };
  }

  /**
   * Waits until the racing request is provably blocked by THIS session: some backend running a
   * query like `queryLike` has this session's pid in pg_blocking_pids(). Matching query text
   * alone could accept an unrelated waiter.
   *
   * Timeouts are bounded together: API requests are cancelled by the role's statement timeout
   * (8 s locally), so the poll gives up after `timeoutMs` (default 7 s, below that limit) and
   * polls every 100 ms. Pass the racing request as `pending`: if it settles first (finished
   * without waiting, or cancelled by the timeout before it was observed), this fails loudly with
   * what it returned, so a waiter can never time out unobserved and let the test pass.
   */
  async waitForLockWaiter(
    queryLike: string,
    pending?: PromiseLike<unknown>,
    timeoutMs = 7_000
  ): Promise<void> {
    const pattern = queryLike.replaceAll("'", "''");
    let settled: { value: unknown } | null = null;
    pending?.then(
      (value) => {
        settled = { value };
      },
      (error: unknown) => {
        settled = { value: error };
      }
    );
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      // pg_stat_activity is snapshotted once per transaction, and this session usually holds one.
      const { out } = await this.run(
        `SELECT pg_stat_clear_snapshot(); SELECT count(*) FROM pg_stat_activity a WHERE a.pid <> pg_backend_pid() AND a.query ILIKE '%${pattern}%' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid));`
      );
      if (Number(out.split('\n').pop()) > 0) return;
      if (settled) {
        throw new Error(
          `the racing request settled before it was seen blocked by this session: ${JSON.stringify((settled as { value: unknown }).value).slice(0, 400)}`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const { out } = await this.run(
      "SELECT pg_stat_clear_snapshot(); SELECT string_agg(coalesce(wait_event_type, '-') || '/' || coalesce(wait_event, '-') || ' ' || state || ' blocked_by=' || pg_blocking_pids(pid)::text || ' ' || left(regexp_replace(query, '\\s+', ' ', 'g'), 120), E'\\n') FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle';"
    );
    throw new Error(
      `no backend running a query like ${queryLike} was blocked by this session; active:\n${out}`
    );
  }

  async close(): Promise<void> {
    this.proc.stdin.end('\\q\n');
    await new Promise((resolve) => {
      if (this.proc.exitCode !== null) resolve(undefined);
      else this.proc.once('exit', resolve);
    });
  }
}
