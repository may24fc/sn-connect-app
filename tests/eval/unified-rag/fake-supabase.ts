import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * A minimal in-memory stand-in for the Supabase query builder: just the calls the RAG library
 * makes (select with count, eq, is, in, order, limit, maybeSingle, rpc). Tests and the CI eval use
 * it; it is not a general emulator.
 */

type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;
export type RpcHandler = (args: Record<string, unknown>) => { data: unknown; error: unknown };

export interface FakeSupabaseOptions {
  tables: Record<string, Array<Row>>;
  rpcs?: Record<string, RpcHandler>;
  /** Tables whose reads fail (error path tests). */
  failingTables?: ReadonlyArray<string>;
}

export interface FakeSupabase {
  client: SupabaseClient;
  calls: Array<{ kind: 'from' | 'rpc'; name: string; args?: Record<string, unknown> }>;
}

function project(row: Row, columns: string): Row {
  if (columns.trim() === '*') return { ...row };
  const out: Row = {};
  for (const column of columns
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean)) {
    out[column] = row[column];
  }
  return out;
}

class Query implements PromiseLike<{ data: unknown; error: unknown; count: number | null }> {
  private filters: Array<Filter> = [];
  private columns = '*';
  private wantCount = false;
  private sort: { column: string; ascending: boolean } | null = null;
  private max: number | null = null;

  constructor(
    private readonly rows: Array<Row>,
    private fail: boolean
  ) {}

  select(columns = '*', options?: { count?: string }): this {
    this.columns = columns;
    this.wantCount = options?.count === 'exact';
    return this;
  }
  eq(column: string, value: unknown): this {
    this.filters.push((row) => row[column] === value);
    return this;
  }
  is(column: string, value: unknown): this {
    this.filters.push((row) => (row[column] ?? null) === value);
    return this;
  }
  in(column: string, values: ReadonlyArray<unknown>): this {
    this.filters.push((row) => values.includes(row[column]));
    return this;
  }
  order(column: string, options?: { ascending?: boolean }): this {
    this.sort = { column, ascending: options?.ascending ?? true };
    return this;
  }
  limit(count: number): this {
    this.max = count;
    return this;
  }

  /** An aborted signal fails the query the way PostgREST does (an error result, code 20). */
  abortSignal(signal: AbortSignal): this {
    if (signal.aborted) this.fail = true;
    return this;
  }

  private run(): { data: Array<Row>; count: number } {
    let matched = this.rows.filter((row) => this.filters.every((filter) => filter(row)));
    if (this.sort) {
      const { column, ascending } = this.sort;
      matched = [...matched].sort((a, b) => {
        const left = String(a[column] ?? '');
        const right = String(b[column] ?? '');
        const numeric =
          typeof a[column] === 'number' && typeof b[column] === 'number'
            ? (a[column] as number) - (b[column] as number)
            : left.localeCompare(right);
        return ascending ? numeric : -numeric;
      });
    }
    const count = matched.length;
    if (this.max !== null) matched = matched.slice(0, this.max);
    return { data: matched.map((row) => project(row, this.columns)), count };
  }

  maybeSingle(): Promise<{ data: Row | null; error: unknown }> {
    if (this.fail) return Promise.resolve({ data: null, error: { code: 'XX000' } });
    const { data } = this.run();
    return Promise.resolve({ data: data[0] ?? null, error: null });
  }

  // biome-ignore lint/suspicious/noThenProperty: mimics the thenable PostgREST query builder
  then<R1 = { data: unknown; error: unknown; count: number | null }, R2 = never>(
    onfulfilled?:
      | ((value: { data: unknown; error: unknown; count: number | null }) => R1 | PromiseLike<R1>)
      | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null
  ): PromiseLike<R1 | R2> {
    const result = this.fail
      ? { data: null, error: { code: 'XX000' }, count: null }
      : (() => {
          const { data, count } = this.run();
          return { data, error: null, count: this.wantCount ? count : null };
        })();
    return Promise.resolve(result).then(onfulfilled, onrejected);
  }
}

export function fakeSupabase(options: FakeSupabaseOptions): FakeSupabase {
  const calls: FakeSupabase['calls'] = [];
  const client = {
    from(table: string) {
      calls.push({ kind: 'from', name: table });
      return new Query(
        options.tables[table] ?? [],
        options.failingTables?.includes(table) ?? false
      );
    },
    rpc(name: string, args: Record<string, unknown> = {}) {
      calls.push({ kind: 'rpc', name, args });
      const handler = options.rpcs?.[name];
      const result = handler
        ? handler(args)
        : { data: null, error: { code: 'PGRST202', message: 'not found' } };
      const promise = Promise.resolve(result);
      return Object.assign(promise, {
        abortSignal(signal: AbortSignal) {
          return signal.aborted
            ? Promise.resolve({ data: null, error: { code: '20', message: 'aborted' } })
            : promise;
        },
      });
    },
  };
  return { client: client as unknown as SupabaseClient, calls };
}

function sameInstant(a: unknown, b: unknown): boolean {
  const left = typeof a === 'string' ? Date.parse(a) : Number.NaN;
  const right = typeof b === 'string' ? Date.parse(b) : Number.NaN;
  return Number.isFinite(left) && left === right;
}

/**
 * A stand-in for `bsb_source_snapshot_is_eligible(id, revision, version)`: true only when the
 * row is approved, not revoked, at exactly that revision and version, and `verdict` (the rest of
 * the SQL rule) is true. `'error'` makes every call fail.
 */
export function snapshotRpc(
  rows: ReadonlyArray<Row>,
  verdict: boolean | 'error' | ((row: Row) => boolean) = true
): RpcHandler {
  return (args) => {
    if (verdict === 'error') return { data: null, error: { code: 'XX000' } };
    const row = rows.find((r) => r.id === args.p_source_id);
    const pinned = Boolean(
      row &&
        row.decision === 'approved' &&
        (row.revoked_at ?? null) === null &&
        Number(row.content_revision) === Number(args.p_revision) &&
        sameInstant(row.source_modified_at, args.p_version)
    );
    const rest = typeof verdict === 'function' ? Boolean(row && verdict(row)) : verdict;
    return { data: pinned && rest, error: null };
  };
}

/**
 * A stand-in for `bsb_sources_snapshot_eligible(p_snapshots)`: true only when the set is 1 to 50
 * entries and every entry passes the single-note rule (`snapshotRpc`), judged in one call.
 */
export function snapshotSetRpc(
  rows: ReadonlyArray<Row>,
  verdict: boolean | 'error' | ((row: Row) => boolean) = true
): RpcHandler {
  const one = snapshotRpc(rows, verdict);
  return (args) => {
    if (verdict === 'error') return { data: null, error: { code: 'XX000' } };
    const set = args.p_snapshots;
    if (!Array.isArray(set) || set.length === 0 || set.length > 50) {
      return { data: false, error: null };
    }
    const every = set.every((entry: { id?: unknown; revision?: unknown; version?: unknown }) => {
      const result = one({
        p_source_id: entry.id,
        p_revision: entry.revision,
        p_version: entry.version,
      });
      return result.data === true;
    });
    return { data: every, error: null };
  };
}
