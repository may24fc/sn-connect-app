import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anonClient, serviceClient } from './local-supabase';
import { SqlSession } from './sql-session';

/**
 * PR3 re-check (B2): `bsb_sources_snapshot_eligible(p_snapshots)` judges every note in a model
 * request in one statement, so no verdict can belong to an earlier moment than another. Fixture
 * rows are inserted in a transaction that is always rolled back (no seed, nothing left behind);
 * the calls run as `service_role` inside it.
 */

const runId = crypto.randomUUID().slice(0, 8);
const FN = 'public.bsb_sources_snapshot_eligible(jsonb)';

const base = {
  title: 'Snapshot set fixture note',
  source_modified_at: '2026-12-01T00:00:00+00:00',
  source_owner_email: 'owner@example.test',
  classification: 'internal',
  retention_rule: 'never',
  processor: 'openai',
  acl_checked_at: '2026-01-01T00:00:00+00:00',
  decided_at: '2026-01-01T00:00:00+00:00',
  decision: 'approved',
  approval_origin: 'auto',
  import_source: 'auto',
  expires_at: null as string | null,
  revoked_at: null as string | null,
  okf: {
    version: '0.2',
    sourceText: 'A fictional fixture note for the snapshot set check.',
    facts: [],
  },
};

const fixtures: Record<string, Record<string, unknown>> = {
  first: {},
  second: { source_modified_at: '2026-12-02T00:00:00+00:00' },
  revoked: { revoked_at: '2026-06-01T00:00:00+00:00' },
  expired: { expires_at: '2001-01-01T00:00:00+00:00' },
  unapproved: { decision: 'draft' },
};

type Snapshot = { id: string; revision: number; version: string };

let session: SqlSession;
const rows = new Map<string, Snapshot>();

function rowFor(key: string): Snapshot {
  const row = rows.get(key);
  if (!row) throw new Error(`fixture ${key} missing`);
  return row;
}

async function checkSet(snapshots: unknown): Promise<boolean> {
  const { out } = await session.run(
    `SELECT public.bsb_sources_snapshot_eligible($set$${JSON.stringify(snapshots)}$set$::jsonb);`
  );
  return out.split('\n').pop() === 't';
}

async function checkOne(row: Snapshot): Promise<boolean> {
  const { out } = await session.run(
    `SELECT public.bsb_source_snapshot_is_eligible('${row.id}'::uuid, ${row.revision}::bigint, '${row.version}'::timestamptz);`
  );
  return out.split('\n').pop() === 't';
}

beforeAll(async () => {
  session = SqlSession.open();
  await session.run('BEGIN;');
  const json = JSON.stringify(
    Object.entries(fixtures).map(([key, extra]) => ({
      ...base,
      drive_file_id: `snapset-${runId}-${key}`,
      ...extra,
    }))
  );
  const columns = [...Object.keys(base), 'drive_file_id'].join(', ');
  await session.run(
    `INSERT INTO public.bsb_okf_sources (${columns}) SELECT ${columns} FROM json_populate_recordset(NULL::public.bsb_okf_sources, $snap$${json}$snap$);`
  );
  const { out } = await session.run(
    `SELECT jsonb_agg(jsonb_build_object('file', drive_file_id, 'id', id, 'revision', content_revision, 'version', source_modified_at)) FROM public.bsb_okf_sources WHERE drive_file_id LIKE 'snapset-${runId}-%';`
  );
  const read = JSON.parse(out.split('\n').pop() ?? '[]') as Array<Snapshot & { file: string }>;
  for (const { file, ...row } of read) rows.set(file.replace(`snapset-${runId}-`, ''), row);
  // Sanity: every fixture was inserted and read back.
  expect(rows.size).toBe(Object.keys(fixtures).length);
  await session.run('SET LOCAL ROLE service_role;');
}, 60_000);

afterAll(async () => {
  try {
    await session.run('ROLLBACK;');
  } finally {
    await session.close();
  }
});

describe('bsb_sources_snapshot_eligible (PR3 re-check B2)', () => {
  it('is true when every snapshot in the set is eligible', async () => {
    expect(await checkSet([rowFor('first'), rowFor('second')])).toBe(true);
    expect(await checkSet([rowFor('first')])).toBe(true);
  });

  it.each(['revoked', 'expired', 'unapproved'])(
    'is false when one note in the set is %s',
    async (key) => {
      expect(await checkSet([rowFor('first'), rowFor(key), rowFor('second')])).toBe(false);
    }
  );

  it('is false when one snapshot in the set is stale (revision or version)', async () => {
    const first = rowFor('first');
    expect(await checkSet([first, { ...rowFor('second'), revision: 99 }])).toBe(false);
    expect(await checkSet([{ ...first, version: '2026-11-30T00:00:00+00:00' }])).toBe(false);
  });

  it('is false for an unknown id in the set', async () => {
    const first = rowFor('first');
    expect(await checkSet([first, { ...first, id: crypto.randomUUID() }])).toBe(false);
  });

  it('is false for an empty set, a non-array and more than 50 entries', async () => {
    expect(await checkSet([])).toBe(false);
    expect(await checkSet(rowFor('first'))).toBe(false);
    expect(await checkSet(Array.from({ length: 51 }, () => rowFor('first')))).toBe(false);
  });

  it('counts an identical duplicate once, and is false for conflicting duplicates', async () => {
    const first = rowFor('first');
    expect(await checkSet([first, first, rowFor('second')])).toBe(true);
    expect(await checkSet([first, { ...first, revision: first.revision + 1 }])).toBe(false);
  });

  it('raises an error for a malformed entry (callers treat it as not eligible)', async () => {
    await session.run('SAVEPOINT malformed;');
    await expect(checkSet([{ id: 'not-a-uuid', revision: 1, version: 'x' }])).rejects.toThrow(
      /psql error/
    );
    await session.run('ROLLBACK TO SAVEPOINT malformed;');
  });

  it('gives the single-note verdict for a one-note set (same rule)', async () => {
    for (const key of Object.keys(fixtures)) {
      const row = rowFor(key);
      expect({ key, set: await checkSet([row]) }).toEqual({ key, set: await checkOne(row) });
    }
  });
});

describe('bsb_sources_snapshot_eligible grants and definition', () => {
  it('can be executed by service_role only', async () => {
    for (const [role, allowed] of [
      ['public', false],
      ['anon', false],
      ['authenticated', false],
      ['service_role', true],
    ] as const) {
      const { out } = await session.run(
        `SELECT has_function_privilege('${role}', '${FN}', 'EXECUTE');`
      );
      expect({ role, allowed: out.split('\n').pop() === 't' }).toEqual({ role, allowed });
    }
  });

  it('is SECURITY DEFINER with a pinned search_path', async () => {
    const { out } = await session.run(
      `SELECT prosecdef::text || ' ' || coalesce(array_to_string(proconfig, ','), '') FROM pg_proc WHERE oid = '${FN}'::regprocedure;`
    );
    expect(out.split('\n').pop()).toBe('true search_path=public, pg_temp');
  });

  it('is refused through the API for the anon key, and allowed for the service role', async () => {
    const args = {
      p_snapshots: [{ id: crypto.randomUUID(), revision: 1, version: '2026-12-01T00:00:00+00:00' }],
    };
    const anon = await anonClient().rpc('bsb_sources_snapshot_eligible', args);
    expect(anon.error).not.toBeNull();
    const service = await serviceClient().rpc('bsb_sources_snapshot_eligible', args);
    expect(service.error).toBeNull();
    expect(service.data).toBe(false);
  });
});
