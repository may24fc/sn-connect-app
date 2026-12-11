import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anonClient, serviceClient } from './local-supabase';
import { SqlSession } from './sql-session';

/**
 * PR3 review round 2 (B2): `bsb_source_snapshot_is_eligible(id, revision, version)` binds the DB
 * verdict to one exact snapshot in one statement. Fixture rows are inserted in a transaction
 * that is always rolled back, so the test needs no seed and leaves nothing behind. The calls run
 * as `service_role` inside that transaction (the role the app uses).
 */

const runId = crypto.randomUUID().slice(0, 8);
const FN = 'public.bsb_source_snapshot_is_eligible(uuid, bigint, timestamptz)';

const base = {
  title: 'Snapshot fixture note',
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
    sourceText: 'A fictional fixture note for the snapshot check.',
    facts: [],
  },
};

const fixtures: Record<string, Record<string, unknown>> = {
  eligible: {},
  revoked: { revoked_at: '2026-06-01T00:00:00+00:00' },
  expired: { expires_at: '2001-01-01T00:00:00+00:00' },
  unapproved: { decision: 'draft' },
};

let session: SqlSession;
const rows = new Map<string, { id: string; revision: number; version: string }>();

function rowFor(key: string) {
  const row = rows.get(key);
  if (!row) throw new Error(`fixture ${key} missing`);
  return row;
}

async function check(id: string, revision: number, version: string): Promise<boolean> {
  const { out } = await session.run(
    `SELECT public.bsb_source_snapshot_is_eligible('${id}'::uuid, ${revision}::bigint, '${version}'::timestamptz);`
  );
  return out.split('\n').pop() === 't';
}

beforeAll(async () => {
  session = SqlSession.open();
  await session.run('BEGIN;');
  const json = JSON.stringify(
    Object.entries(fixtures).map(([key, extra]) => ({
      ...base,
      drive_file_id: `snapshot-${runId}-${key}`,
      ...extra,
    }))
  );
  const columns = [...Object.keys(base), 'drive_file_id'].join(', ');
  await session.run(
    `INSERT INTO public.bsb_okf_sources (${columns}) SELECT ${columns} FROM json_populate_recordset(NULL::public.bsb_okf_sources, $snap$${json}$snap$);`
  );
  const { out } = await session.run(
    `SELECT jsonb_agg(jsonb_build_object('file', drive_file_id, 'id', id, 'revision', content_revision, 'version', source_modified_at)) FROM public.bsb_okf_sources WHERE drive_file_id LIKE 'snapshot-${runId}-%';`
  );
  const read = JSON.parse(out.split('\n').pop() ?? '[]') as Array<{
    file: string;
    id: string;
    revision: number;
    version: string;
  }>;
  for (const row of read) rows.set(row.file.replace(`snapshot-${runId}-`, ''), row);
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

describe('bsb_source_snapshot_is_eligible (PR3 B2)', () => {
  it('is true for the exact eligible snapshot', async () => {
    const row = rowFor('eligible');
    expect(await check(row.id, row.revision, row.version)).toBe(true);
  });

  it('is false for a stale revision or a stale version', async () => {
    const row = rowFor('eligible');
    expect(await check(row.id, row.revision + 1, row.version)).toBe(false);
    expect(await check(row.id, row.revision, '2026-11-30T00:00:00+00:00')).toBe(false);
  });

  it.each(['revoked', 'expired', 'unapproved'])('is false for a %s note', async (key) => {
    const row = rowFor(key);
    expect(await check(row.id, row.revision, row.version)).toBe(false);
  });

  it('is false for an unknown id', async () => {
    const row = rowFor('eligible');
    expect(await check(crypto.randomUUID(), row.revision, row.version)).toBe(false);
  });
});

describe('bsb_source_snapshot_is_eligible grants and definition', () => {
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
      p_source_id: crypto.randomUUID(),
      p_revision: 1,
      p_version: '2026-12-01T00:00:00+00:00',
    };
    const anon = await anonClient().rpc('bsb_source_snapshot_is_eligible', args);
    expect(anon.error).not.toBeNull();
    const service = await serviceClient().rpc('bsb_source_snapshot_is_eligible', args);
    expect(service.error).toBeNull();
    expect(service.data).toBe(false);
  });
});
