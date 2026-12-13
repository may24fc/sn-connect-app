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

/** Splits a select list on top-level commas (embedded `rel(cols)` lists stay whole). */
function selectList(columns: string): Array<string> {
  const parts: Array<string> = [];
  let depth = 0;
  let current = '';
  for (const char of columns) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** An embedded many-to-one resource: `rel(cols)` or `rel!inner(cols)` over a nested row. */
const EMBEDDED = /^([a-z_]+)(!inner)?\((.*)\)$/s;

function project(row: Row, columns: string): Row {
  if (columns.trim() === '*') return { ...row };
  const out: Row = {};
  for (const column of selectList(columns)) {
    const embedded = EMBEDDED.exec(column);
    if (embedded?.[1]) {
      const nested = row[embedded[1]];
      out[embedded[1]] =
        nested && typeof nested === 'object' ? project(nested as Row, embedded[3] ?? '*') : null;
    } else out[column] = row[column];
  }
  return out;
}

/** A column, or `rel.column` on an embedded resource. */
function valueOf(row: Row, column: string): unknown {
  const [relation, field] = column.split('.');
  if (field === undefined) return row[column];
  const nested = row[relation ?? ''];
  return nested && typeof nested === 'object' ? (nested as Row)[field] : undefined;
}

/** `!inner` resources in a select list: rows without one are not returned. */
function innerRelations(columns: string): Array<string> {
  return selectList(columns).flatMap((column) => {
    const embedded = EMBEDDED.exec(column);
    return embedded?.[1] && embedded[2] ? [embedded[1]] : [];
  });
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
    this.filters.push((row) => valueOf(row, column) === value);
    return this;
  }
  is(column: string, value: unknown): this {
    this.filters.push((row) => (valueOf(row, column) ?? null) === value);
    return this;
  }
  in(column: string, values: ReadonlyArray<unknown>): this {
    this.filters.push((row) => values.includes(valueOf(row, column)));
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
    const inner = innerRelations(this.columns);
    let matched = this.rows.filter(
      (row) =>
        inner.every((relation) => row[relation] !== null && row[relation] !== undefined) &&
        this.filters.every((filter) => filter(row))
    );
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

// ---------------------------------------------------------------------------
// Multi-turn: an in-memory turn store (unified_ai_turns + answers + turn_state)
// ---------------------------------------------------------------------------

export interface StoredTurnRow {
  id: string;
  thread_id: string;
  user_id: string;
  question: string;
  status: string;
  answer_version: number;
  uses_bsb: boolean;
  context_used: string;
  created_at: string;
  answer: string;
  citations: Array<Record<string, unknown>>;
  bsb_refs: Array<{ sourceId: string; version: string; revision: number }>;
  knowledge_access: 'all' | 'admin';
  intent: string | null;
  turn_state: unknown;
}

export interface TurnStoreOptions {
  /**
   * The read's redaction rule for one meeting-note ref (`read_unified_turn_answers`): false when
   * the note is no longer eligible at exactly that snapshot (revoked, changed, gone).
   */
  noteIsCurrent: (ref: { sourceId: string; version: string; revision: number }) => boolean;
  /** Validates a state as the database does (the PR1 validator); the store refuses otherwise. */
  stateIsValid: (state: unknown) => boolean;
  /** Users who hold an admin role now (the read's policy clauses). */
  isAdmin: (userId: string) => boolean;
}

export interface TurnStore {
  turns: Array<StoredTurnRow>;
  /**
   * Service-role client: `persist_unified_turn_v2`, `persist_unified_turn`,
   * `read_unified_turn_state` and its §13 `_v2`, and the id-only latest-turn read of `unified_ai_turns`.
   */
  admin: FakeSupabase;
  /** The caller's RLS view of `unified_ai_turns` (meeting-note turns hidden from non-admins). */
  rlsFor: (userId: string) => FakeSupabase;
  /** Makes `persist_unified_turn_v2` answer PGRST202, as before the PR1 migration was deployed. */
  undeployV2: (undeployed: boolean) => void;
  /** Makes `read_unified_turn_state_v2` answer PGRST202, as before the PR4 migration (§13). */
  undeployReadV2: (undeployed: boolean) => void;
}

const STORE_UUID_PREFIX = '0e1a3c51-7e57-4e57-9e57-';

/**
 * A stand-in for the PR1 functions over one in-memory thread store. It mirrors the rules the
 * TypeScript depends on: the state validator and "every meeting note in the state is in
 * `p_bsb_refs`" (a refusal is an error result, as the RPC raises), the read's ownership and
 * policy clauses, redaction masking the state, and answer text only for complete, knowledge-only
 * v2 answers of an answer-like shape. Turn ids ascend with time, so the fake query builder's
 * `order('id', desc)` is newest first.
 */
export function turnStore(options: TurnStoreOptions): TurnStore {
  const turns: Array<StoredTurnRow> = [];
  let v2Deployed = true;
  let readV2Deployed = true;

  const insert = (
    args: Record<string, unknown>,
    state: unknown
  ): { data: unknown; error: unknown } => {
    const refs = (args.p_bsb_refs as StoredTurnRow['bsb_refs']) ?? [];
    if (state !== null && state !== undefined) {
      if (!options.stateIsValid(state)) {
        return { data: null, error: { code: '22023', message: 'invalid turn state' } };
      }
      const named = [
        ...((state as { options?: Array<{ kind: string; sourceId: string }> }).options ?? []),
        ...((state as { subject?: Array<{ kind: string; sourceId: string }> }).subject ?? []),
      ];
      const recorded = new Set(refs.map((ref) => ref.sourceId.toLowerCase()));
      if (named.some((ref) => ref.kind === 'bsb' && !recorded.has(ref.sourceId))) {
        return { data: null, error: { code: '22023', message: 'state note not in refs' } };
      }
      const origin = (state as { origin?: string }).origin;
      if (origin && !turns.some((t) => t.id === origin && t.thread_id === args.p_thread_id)) {
        return { data: null, error: { code: '22023', message: 'invalid origin turn' } };
      }
    }
    const n = turns.length + 1;
    turns.push({
      id: `${STORE_UUID_PREFIX}${String(n).padStart(12, '0')}`,
      thread_id: String(args.p_thread_id),
      user_id: String(args.p_user_id),
      question: String(args.p_question),
      status: String(args.p_status),
      answer_version: 2,
      uses_bsb: refs.length > 0,
      context_used: String(args.p_context_used),
      created_at: new Date(Date.UTC(2026, 11, 12, 0, 0, n)).toISOString(),
      answer: String(args.p_answer ?? ''),
      citations: (args.p_citations as Array<Record<string, unknown>>) ?? [],
      bsb_refs: refs,
      knowledge_access: args.p_knowledge_access === 'all' ? 'all' : 'admin',
      intent: typeof args.p_intent === 'string' ? args.p_intent : null,
      turn_state: args.p_status === 'complete' ? (state ?? null) : null,
    });
    return { data: [{ stored: true, purge_reason: null, replayed: false }], error: null };
  };

  const admin = fakeSupabase({
    // Service role sees every turn (the latest-turn id read); the same array, so it stays current.
    tables: { unified_ai_turns: turns as unknown as Array<Row> },
    rpcs: {
      persist_unified_turn_v2: (args) =>
        v2Deployed
          ? insert(args, args.p_turn_state)
          : { data: null, error: { code: 'PGRST202', message: 'not found' } },
      persist_unified_turn: (args) => insert(args, null),
      read_unified_turn_state: (args) => {
        const ids = (args.p_turn_ids as Array<string>) ?? [];
        const userId = String(args.p_user_id);
        const admin = options.isAdmin(userId);
        const data = turns
          .filter((turn) => ids.includes(turn.id) && turn.user_id === userId)
          .filter((turn) => !turn.uses_bsb || admin)
          .map((turn) => {
            const redacted = turn.bsb_refs.some((ref) => !options.noteIsCurrent(ref));
            const state = redacted ? null : turn.turn_state;
            const shape = (state as { shape?: string } | null)?.shape;
            const replayable =
              !redacted &&
              turn.status === 'complete' &&
              turn.answer_version === 2 &&
              !turn.uses_bsb &&
              turn.context_used === 'knowledge' &&
              (shape === 'answer' || shape === 'summary' || shape === 'compare');
            return {
              turn_id: turn.id,
              redacted,
              citations: redacted ? [] : turn.citations,
              bsb_refs: turn.bsb_refs,
              knowledge_access: turn.knowledge_access,
              turn_state: state,
              answer: replayable ? turn.answer : null,
            };
          });
        return { data, error: null };
      },
      // Plan §13 (`20261213000001`): v1's columns, and the answer of a meeting-note or mixed turn
      // too (an eligible admin only, with its refs); never a reflection turn.
      read_unified_turn_state_v2: (args) => {
        if (!readV2Deployed) return { data: null, error: { code: 'PGRST202', message: 'nf' } };
        const ids = (args.p_turn_ids as Array<string>) ?? [];
        const userId = String(args.p_user_id);
        const admin = options.isAdmin(userId);
        const data = turns
          .filter((turn) => ids.includes(turn.id) && turn.user_id === userId)
          .filter((turn) => !turn.uses_bsb || admin)
          .map((turn) => {
            const redacted = turn.bsb_refs.some((ref) => !options.noteIsCurrent(ref));
            const state = redacted ? null : turn.turn_state;
            const shape = (state as { shape?: string } | null)?.shape;
            const replayable =
              !redacted &&
              turn.status === 'complete' &&
              turn.answer_version === 2 &&
              ['knowledge', 'bsb', 'combined'].includes(turn.context_used) &&
              (!turn.uses_bsb || (admin && turn.bsb_refs.length > 0)) &&
              (shape === 'answer' || shape === 'summary' || shape === 'compare');
            return {
              turn_id: turn.id,
              redacted,
              citations: redacted ? [] : turn.citations,
              bsb_refs: redacted ? [] : turn.bsb_refs,
              knowledge_access: turn.knowledge_access,
              turn_state: state,
              answer: replayable ? turn.answer : null,
            };
          });
        return { data, error: null };
      },
    },
  });

  const rlsFor = (userId: string) =>
    fakeSupabase({
      tables: {
        // D15: meeting-note turns are visible to a current admin only.
        unified_ai_turns: turns.filter(
          (turn) => turn.user_id === userId && (!turn.uses_bsb || options.isAdmin(userId))
        ) as unknown as Array<Row>,
      },
    });

  return {
    turns,
    admin,
    rlsFor,
    undeployV2: (undeployed) => {
      v2Deployed = !undeployed;
    },
    undeployReadV2: (undeployed) => {
      readV2Deployed = !undeployed;
    },
  };
}
