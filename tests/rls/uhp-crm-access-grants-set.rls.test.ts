import { randomUUID } from 'node:crypto';
import { computeScopeAccessVersion } from '@/lib/access/scope-access-people';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anonClient, serviceClient, signInAs } from './local-supabase';
import { SqlSession } from './sql-session';

/**
 * `set_uhp_access_grants` and `set_crm_access_grants` (migration 20261216210000): the atomic
 * per-person UHP module and CRM tracker saves. Local stack only. Targets are scratch users (and
 * two scratch departments) created here and removed afterwards; the sample accounts are only
 * callers and their grants are never touched.
 */
const EMPTY_VERSION = 'd41d8cd98f00b204e9800998ecf8427e';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Feature {
  name: 'uhp' | 'crm';
  rpc: 'set_uhp_access_grants' | 'set_crm_access_grants';
  table: 'uhp_access_grants' | 'crm_access_grants';
  column: 'module' | 'tracker';
  arg: 'p_modules' | 'p_trackers';
  scopes: [string, string, string];
  deniedMessage: string;
  metadataKeys: [string, string];
  trigger: string;
}

const UHP: Feature = {
  name: 'uhp',
  rpc: 'set_uhp_access_grants',
  table: 'uhp_access_grants',
  column: 'module',
  arg: 'p_modules',
  scopes: ['client_tracker', 'portal_reminders', 'volume_points'],
  deniedMessage: 'Only admins can manage UHP access',
  metadataKeys: ['added_modules', 'removed_modules'],
  trigger: 'trg_uhp_access_grants_person_lock',
};

const CRM: Feature = {
  name: 'crm',
  rpc: 'set_crm_access_grants',
  table: 'crm_access_grants',
  column: 'tracker',
  arg: 'p_trackers',
  scopes: ['meta_leads', 'google_ads_leads', 'sn_tech_inquiries'],
  deniedMessage: 'Only admins can manage CRM access',
  metadataKeys: ['added_trackers', 'removed_trackers'],
  trigger: 'trg_crm_access_grants_person_lock',
};

const service = serviceClient();
const tag = randomUUID().slice(0, 8);
const password = randomUUID();

type RpcResult = { version: string; scopes: Array<string> } | { error: string };

let admin: Awaited<ReturnType<typeof signInAs>>;
let employee: Awaited<ReturnType<typeof signInAs>>;
let associate: Awaited<ReturnType<typeof signInAs>>;
let marketingDepartment = '';
let otherDepartment = '';
let digitalMarketingDepartment = '';
let salesMarketingDepartment = '';
const createdDepartmentIds: Array<string> = [];
const createdUserIds: Array<string> = [];
const createdEmployeeIds: Array<string> = [];
const createdInternshipIds: Array<string> = [];
const sql = SqlSession.open();

function must<T>(result: { data: T | null; error: { message: string } | null }): T {
  if (result.error || result.data === null) {
    throw new Error(result.error?.message ?? 'no data');
  }
  return result.data;
}

/**
 * A scratch target. New accounts are active employees in the workforce directory; by default
 * they are placed in the scratch Marketing department, so both features accept them.
 */
async function newUser(
  options: {
    role?: 'employee' | 'associate' | 'admin';
    status?: 'active' | 'terminated' | 'inactive' | 'on_leave';
    department?: 'marketing' | 'other' | 'none' | 'digital' | 'sales';
  } = {}
) {
  const email = `rls-uhp-crm-${tag}-${randomUUID().slice(0, 6)}@example.com`;
  const { data, error } = await service.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (error || !data.user) throw error ?? new Error('createUser returned no user');
  createdUserIds.push(data.user.id);
  const department = options.department ?? 'marketing';
  must(
    await service
      .from('users')
      .update({
        role: options.role ?? 'employee',
        status: options.status ?? 'active',
        department_id: {
          marketing: marketingDepartment,
          other: otherDepartment,
          digital: digitalMarketingDepartment,
          sales: salesMarketingDepartment,
          none: null,
        }[department],
      })
      .eq('id', data.user.id)
      .select('id')
      .single()
  );
  return { id: data.user.id, email };
}

async function newDepartment(name: string): Promise<string> {
  const row = must(await service.from('departments').insert({ name }).select('id').single());
  createdDepartmentIds.push(row.id as string);
  return row.id as string;
}

/** The real "Marketing" department (seeded by migration 20260411000003), created if missing. */
async function marketingDepartmentId(): Promise<string> {
  const existing = must(
    await service.from('departments').select('id').eq('name', 'Marketing').is('deleted_at', null)
  ) as Array<{ id: string }>;
  return existing[0]?.id ?? newDepartment('Marketing');
}

/**
 * A grant that predates the current rules (e.g. a CRM grant for someone outside Marketing),
 * inserted as `postgres` with triggers skipped, as an old row in the table would be.
 */
async function seedLegacyGrant(feature: Feature, userId: string, scope: string): Promise<string> {
  const { out } = await sql.run(
    `BEGIN; SET LOCAL session_replication_role = replica; INSERT INTO public.${feature.table} (user_id, ${feature.column}) VALUES ('${userId}', '${scope}') RETURNING id; COMMIT;`
  );
  const id = out
    .split('\n')
    .map((line) => line.trim())
    .find((line) => UUID_RE.test(line));
  if (!id) throw new Error(`legacy seed returned no id: ${out}`);
  return id;
}

/** Backends running `queryLike` that wait for an advisory lock (pg_locks), not just any lock. */
async function advisoryWaiters(queryLike: string): Promise<number> {
  const { out } = await sql.run(
    `SELECT pg_stat_clear_snapshot(); SELECT count(DISTINCT l.pid) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE l.locktype = 'advisory' AND NOT l.granted AND a.query ILIKE '%${queryLike}%';`
  );
  return Number(out.split('\n').pop());
}

async function seedGrant(feature: Feature, userId: string, scope: string): Promise<string> {
  const row = must(
    await service
      .from(feature.table)
      .insert({ user_id: userId, [feature.column]: scope })
      .select('id')
      .single()
  );
  return row.id as string;
}

type StoredGrant = { id: string; scope: string; deleted_at: string | null; updated_at: string };

async function allRows(feature: Feature, userId: string): Promise<Array<StoredGrant>> {
  const rows = must(
    await service
      .from(feature.table)
      .select(`id, ${feature.column}, deleted_at, updated_at`)
      .eq('user_id', userId)
      .order('id')
  ) as Array<Record<string, string | null>>;
  return rows.map((row) => ({
    id: row.id as string,
    scope: row[feature.column] as string,
    deleted_at: row.deleted_at ?? null,
    updated_at: row.updated_at as string,
  }));
}

async function activeScopes(feature: Feature, userId: string): Promise<Array<string>> {
  return (await allRows(feature, userId))
    .filter((row) => row.deleted_at === null)
    .map((row) => row.scope)
    .sort();
}

/** The person's version token as the app computes it from the stored rows. */
async function versionOf(feature: Feature, userId: string): Promise<string> {
  return computeScopeAccessVersion(
    (await allRows(feature, userId))
      .filter((row) => row.deleted_at === null)
      .map((row) => ({ id: row.id, scope: row.scope }))
  );
}

async function callSet(
  feature: Feature,
  client: SupabaseClient,
  userId: string,
  version: string,
  scopes: unknown
): Promise<{ result: RpcResult | null; error: { code?: string; message?: string } | null }> {
  const { data, error } = await client.rpc(feature.rpc, {
    p_user_id: userId,
    p_expected_version: version,
    [feature.arg]: scopes,
  });
  return { result: (data as RpcResult | null) ?? null, error };
}

async function adminSet(
  feature: Feature,
  userId: string,
  version: string,
  scopes: unknown
): Promise<RpcResult> {
  const { result, error } = await callSet(feature, admin.client, userId, version, scopes);
  expect(error).toBeNull();
  if (!result) throw new Error('RPC returned no result');
  return result;
}

async function auditRowsFor(feature: Feature, userId: string) {
  return must(
    await service
      .from('audit_logs')
      .select('id, action, performed_by, metadata, record_id, table_name')
      .eq('table_name', feature.table)
      .eq('record_id', userId)
  );
}

/** Backends (other than the SQL session) waiting on a lock while touching the grants table. */
async function lockWaiters(table: string): Promise<number> {
  const { out } = await sql.run(
    `SELECT pg_stat_clear_snapshot(); SELECT count(*) FROM pg_stat_activity a WHERE a.pid <> pg_backend_pid() AND a.wait_event_type = 'Lock' AND (a.query ILIKE '%${table}%' OR a.query ILIKE '%set_${table}%');`
  );
  return Number(out.split('\n').pop());
}

/** Polls until `count` lock waiters appear, or (when `untilSettled`) the promise settles. */
async function waitForWaitersOrSettled(
  table: string,
  count: number,
  pending: PromiseLike<unknown>
): Promise<'waiting' | 'settled'> {
  let settled = false;
  pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );
  for (let attempt = 0; attempt < 70; attempt += 1) {
    if ((await lockWaiters(table)) >= count) return 'waiting';
    if (settled) return 'settled';
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`fewer than ${count} lock waiters appeared and nothing settled`);
}

function firstUuid(out: string, what: string): string {
  const id = out
    .split('\n')
    .map((line) => line.trim())
    .find((line) => UUID_RE.test(line));
  if (!id) throw new Error(`${what} returned no id: ${out}`);
  return id;
}

/** An HR employees row for a scratch user (as postgres; the directory reads its department). */
async function newEmployeeRow(userId: string, department: string): Promise<string> {
  const { out } = await sql.run(
    `INSERT INTO public.employees (user_id, employee_number, first_name, last_name, date_hired, employment_type, work_arrangement, department) VALUES ('${userId}', 'RLS-${tag}-${randomUUID().slice(0, 8)}', 'Sam', 'Rivera', current_date, 'regular', 'full_time', '${department}') RETURNING id;`
  );
  const id = firstUuid(out, 'employee insert');
  createdEmployeeIds.push(id);
  return id;
}

/**
 * Runs `statement` in a transaction that is always rolled back, as the database role a
 * PostgREST request would use, with that request's JWT claims. Returns "ok" or
 * "<SQLSTATE> <message>". `setup` runs first as postgres inside the same transaction.
 */
async function probeAsRequest(
  dbRole: 'anon' | 'authenticated',
  claims: Record<string, unknown>,
  statement: string,
  setup = ''
): Promise<string> {
  const { err } = await sql.run(
    `BEGIN; ${setup} SET LOCAL ROLE ${dbRole}; SELECT set_config('request.jwt.claims', '${JSON.stringify(claims)}', true); DO $probe$ BEGIN ${statement}; RAISE NOTICE 'probe=ok'; EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'probe=% %', SQLSTATE, SQLERRM; END $probe$; ROLLBACK;`
  );
  const match = err.match(/probe=(.*)$/m);
  if (!match?.[1]) throw new Error(`probe produced no result: ${err}`);
  return match[1].trim();
}

beforeAll(async () => {
  admin = await signInAs('admin');
  employee = await signInAs('employee');
  associate = await signInAs('associate');
  marketingDepartment = await marketingDepartmentId();
  otherDepartment = await newDepartment(`RLS Operations ${tag}`);
  digitalMarketingDepartment = await newDepartment(`Digital Marketing ${tag}`);
  salesMarketingDepartment = await newDepartment(`Sales and Marketing Operations ${tag}`);
});

afterAll(async () => {
  try {
    if (createdUserIds.length) {
      await service
        .from('audit_logs')
        .delete()
        .in('table_name', ['uhp_access_grants', 'crm_access_grants', 'users'])
        .in('record_id', createdUserIds);
      await service.from('uhp_access_grants').delete().in('user_id', createdUserIds);
      await service.from('crm_access_grants').delete().in('user_id', createdUserIds);
      await service.from('users').update({ department_id: null }).in('id', createdUserIds);
    }
    const hrIds = [...createdInternshipIds, ...createdEmployeeIds];
    if (hrIds.length) {
      const list = hrIds.map((id) => `'${id}'`).join(',');
      await sql.run(
        `DELETE FROM public.internships WHERE employee_id IN (${createdEmployeeIds.map((id) => `'${id}'`).join(',') || 'NULL'}); DELETE FROM public.employees WHERE id IN (${createdEmployeeIds.map((id) => `'${id}'`).join(',') || 'NULL'}); DELETE FROM public.audit_logs WHERE table_name IN ('employees', 'internships') AND record_id IN (${list});`
      );
    }
    for (const id of createdUserIds) await service.auth.admin.deleteUser(id);
    if (createdDepartmentIds.length) {
      await service.from('departments').delete().in('id', createdDepartmentIds);
    }
  } finally {
    await sql.close();
  }
});

describe.each([UHP, CRM])('$rpc', (feature) => {
  const [scopeA, scopeB, scopeC] = feature.scopes;

  describe('who may call it', () => {
    it.each([
      ['employee', () => employee],
      ['associate', () => associate],
    ])('refuses an %s with 42501 and writes nothing', async (_role, who) => {
      const target = await newUser();
      const { result, error } = await callSet(feature, who().client, target.id, EMPTY_VERSION, [
        scopeA,
      ]);
      expect(result).toBeNull();
      expect(error?.code).toBe('42501');
      expect(error?.message).toContain(feature.deniedMessage);
      expect(await allRows(feature, target.id)).toEqual([]);
      expect(await auditRowsFor(feature, target.id)).toEqual([]);
    });

    it('is not executable by anon, and is SECURITY INVOKER with a pinned search_path', async () => {
      const target = await newUser();
      const { result, error } = await callSet(feature, anonClient(), target.id, EMPTY_VERSION, [
        scopeA,
      ]);
      expect(result).toBeNull();
      expect(error?.code).toBe('42501');
      expect(error?.message).toContain('permission denied');
      expect(await allRows(feature, target.id)).toEqual([]);

      const signature = `public.${feature.rpc}(uuid,text,text[])`;
      const { out } = await sql.run(
        `SELECT has_function_privilege('anon', '${signature}', 'EXECUTE'), has_function_privilege('authenticated', '${signature}', 'EXECUTE'), p.prosecdef, array_to_string(p.proconfig, ';') FROM pg_proc p WHERE p.oid = '${signature}'::regprocedure;`
      );
      expect(out).toBe('f|t|f|search_path=public, pg_temp');
    });

    it('lets an admin save, and returns the version the app computes', async () => {
      const target = await newUser();
      const result = await adminSet(feature, target.id, EMPTY_VERSION, [scopeB, scopeA]);
      expect(result).toEqual({
        version: expect.stringMatching(/^[0-9a-f]{32}$/),
        scopes: [scopeA, scopeB].sort(),
      });
      expect(await activeScopes(feature, target.id)).toEqual([scopeA, scopeB].sort());
      expect((result as { version: string }).version).toBe(await versionOf(feature, target.id));
      // Rows record the admin who granted them.
      const granted = must(
        await service
          .from(feature.table)
          .select('granted_by')
          .eq('user_id', target.id)
          .is('deleted_at', null)
      ) as Array<{ granted_by: string | null }>;
      expect(granted.map((row) => row.granted_by)).toEqual([admin.userId, admin.userId]);
    });
  });

  describe('version check and races', () => {
    it('refuses a stale version and changes nothing', async () => {
      const target = await newUser();
      await seedGrant(feature, target.id, scopeA);
      const before = await allRows(feature, target.id);

      const stale = await adminSet(feature, target.id, 'f'.repeat(32), [scopeB]);
      expect(stale).toEqual({ error: 'stale' });
      expect(await allRows(feature, target.id)).toEqual(before);
      expect(await auditRowsFor(feature, target.id)).toEqual([]);
    });

    it('gives exactly one success and one stale for two parallel saves with the same version', async () => {
      const target = await newUser();
      const second = await signInAs('admin');

      // Hold this person's advisory lock from a third session so both calls are provably in
      // flight before either reads the version, then release them together.
      await sql.run(
        `BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('${feature.table}:${target.id}', 0));`
      );
      let released = false;
      try {
        const first = callSet(feature, admin.client, target.id, EMPTY_VERSION, [scopeA]);
        const other = callSet(feature, second.client, target.id, EMPTY_VERSION, [scopeB]);
        await sql.waitForLockWaiter(feature.rpc, Promise.race([first, other]));
        let waiting = 0;
        for (let attempt = 0; attempt < 70 && waiting < 2; attempt += 1) {
          waiting = await advisoryWaiters(feature.rpc);
          if (waiting < 2) await new Promise((resolve) => setTimeout(resolve, 100));
        }
        // Both calls are provably queued on the person's advisory lock before it is released.
        expect(waiting).toBe(2);
        await sql.run('COMMIT;');
        released = true;
        const outcomes = await Promise.all([first, other]);
        for (const outcome of outcomes) expect(outcome.error).toBeNull();
        const results = outcomes.map((o) => o.result as RpcResult);
        const successes = results.filter((r) => 'version' in r);
        const stales = results.filter((r) => 'error' in r && r.error === 'stale');
        expect(successes).toHaveLength(1);
        expect(stales).toHaveLength(1);
        expect(await activeScopes(feature, target.id)).toEqual(
          (successes[0] as { scopes: Array<string> }).scopes
        );
      } finally {
        if (!released) await sql.run('ROLLBACK;');
      }
    });

    it('a direct revoke racing an RPC save never ends with both succeeding and the grant restored', async () => {
      const target = await newUser();
      const rowA = await seedGrant(feature, target.id, scopeA);
      const rowC = await seedGrant(feature, target.id, scopeC);
      const version = await versionOf(feature, target.id);

      // Hold C's row. The save keeps A, adds B and removes C, so it takes the person lock,
      // passes its version check, then waits on C. While it waits, a direct revoke of A runs.
      // Without the person-lock trigger the revoke commits inside the save's window, and the
      // save's later insert (a new statement, a new snapshot) sees A gone and grants it again.
      await sql.run(
        `BEGIN; SELECT id FROM public.${feature.table} WHERE id = '${rowC}' FOR UPDATE;`
      );
      let released = false;
      try {
        const save = callSet(feature, admin.client, target.id, version, [scopeA, scopeB]);
        expect(await waitForWaitersOrSettled(feature.table, 1, save)).toBe('waiting');
        const revoke = admin.client
          .from(feature.table)
          .update({ deleted_at: new Date().toISOString() })
          .eq('id', rowA)
          .is('deleted_at', null)
          .select('id')
          .then((response) => response);
        // With the trigger the revoke queues on the person lock; without it, it just finishes.
        await waitForWaitersOrSettled(feature.table, 2, revoke);
        await sql.run('COMMIT;');
        released = true;

        const [saved, revoked] = await Promise.all([save, revoke]);
        const revokeSucceeded = revoked.error === null && (revoked.data ?? []).length === 1;
        const saveSucceeded =
          saved.error === null && saved.result !== null && 'version' in saved.result;
        const activeA = (await allRows(feature, target.id)).some(
          (row) => row.scope === scopeA && row.deleted_at === null
        );

        // Never: the revoke reported success, the save reported success, and A is active again.
        expect(revokeSucceeded && saveSucceeded && activeA).toBe(false);
        if (!revokeSucceeded) expect(revoked.error?.code).toBe('40P01');
        if (!saveSucceeded) {
          expect(
            saved.error?.code === '40P01' ||
              (saved.result !== null && 'error' in saved.result && saved.result.error === 'stale')
          ).toBe(true);
        }
        if (revokeSucceeded) expect(activeA).toBe(false);
      } finally {
        if (!released) await sql.run('ROLLBACK;');
      }
    });

    it('installs the person-lock trigger on the grants table', async () => {
      const { out } = await sql.run(
        `SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.${feature.table}'::regclass AND tgname = '${feature.trigger}' AND tgenabled <> 'D';`
      );
      expect(Number(out.split('\n').pop())).toBe(1);
    });
  });

  describe('writes', () => {
    it('writes no grant row and no audit row for an unchanged save', async () => {
      const target = await newUser();
      await seedGrant(feature, target.id, scopeA);
      await seedGrant(feature, target.id, scopeB);
      const before = await allRows(feature, target.id);
      const version = await versionOf(feature, target.id);

      const result = await adminSet(feature, target.id, version, [scopeB, scopeA]);
      expect(result).toEqual({ version, scopes: [scopeA, scopeB].sort() });
      expect(await allRows(feature, target.id)).toEqual(before);
      expect(await auditRowsFor(feature, target.id)).toEqual([]);
    });

    it('adds, removes and keeps in one save; removal soft-deletes and sets updated_at', async () => {
      const target = await newUser();
      const keptId = await seedGrant(feature, target.id, scopeA);
      const removedId = await seedGrant(feature, target.id, scopeC);
      const before = await allRows(feature, target.id);
      const version = await versionOf(feature, target.id);

      const result = await adminSet(feature, target.id, version, [scopeA, scopeB]);
      expect(result).toMatchObject({ scopes: [scopeA, scopeB].sort() });

      const after = await allRows(feature, target.id);
      const kept = after.find((row) => row.id === keptId);
      const removed = after.find((row) => row.id === removedId);
      // The kept row is the same row, untouched.
      expect(kept).toEqual(before.find((row) => row.id === keptId));
      expect(removed?.deleted_at).not.toBeNull();
      expect(removed?.updated_at).not.toBe(before.find((row) => row.id === removedId)?.updated_at);
      expect(await activeScopes(feature, target.id)).toEqual([scopeA, scopeB].sort());
    });

    it('removes everything with an empty set', async () => {
      const target = await newUser();
      await seedGrant(feature, target.id, scopeA);
      await seedGrant(feature, target.id, scopeB);
      const result = await adminSet(feature, target.id, await versionOf(feature, target.id), []);
      expect(result).toEqual({ version: EMPTY_VERSION, scopes: [] });
      expect(await activeScopes(feature, target.id)).toEqual([]);
    });

    it('refuses an unknown scope with unknown_scope and writes nothing', async () => {
      const target = await newUser();
      expect(await adminSet(feature, target.id, EMPTY_VERSION, [scopeA, 'not_a_scope'])).toEqual({
        error: 'unknown_scope',
      });
      expect(await allRows(feature, target.id)).toEqual([]);
    });

    it('refuses malformed sets with invalid_request', async () => {
      const target = await newUser();
      const bad: Array<unknown> = [
        [scopeA, scopeA],
        [scopeA, null],
        [[scopeA], [scopeB]],
      ];
      for (const scopes of bad) {
        expect(await adminSet(feature, target.id, EMPTY_VERSION, scopes)).toEqual({
          error: 'invalid_request',
        });
      }
      expect(await allRows(feature, target.id)).toEqual([]);
    });
  });

  describe('eligibility (checked only when adding)', () => {
    it('reports user_not_found for an unknown or soft-deleted person only when adding', async () => {
      expect(await adminSet(feature, randomUUID(), EMPTY_VERSION, [scopeA])).toEqual({
        error: 'user_not_found',
      });

      const gone = await newUser();
      await seedGrant(feature, gone.id, scopeA);
      must(
        await service
          .from('users')
          .update({ deleted_at: new Date().toISOString() })
          .eq('id', gone.id)
          .select('id')
          .single()
      );
      const version = await versionOf(feature, gone.id);
      expect(await adminSet(feature, gone.id, version, [scopeA, scopeB])).toEqual({
        error: 'user_not_found',
      });
      expect(await adminSet(feature, gone.id, version, [])).toEqual({
        version: EMPTY_VERSION,
        scopes: [],
      });
    });

    it('accepts an associate', async () => {
      const target = await newUser({ role: 'associate' });
      expect(await adminSet(feature, target.id, EMPTY_VERSION, [scopeA])).toMatchObject({
        scopes: [scopeA],
      });
    });

    it('refuses to add for an admin account (not employee or associate), but removal works', async () => {
      const target = await newUser({ role: 'admin' });
      expect(await adminSet(feature, target.id, EMPTY_VERSION, [scopeA])).toEqual({
        error: 'ineligible_user',
      });
      expect(await allRows(feature, target.id)).toEqual([]);

      await seedLegacyGrant(feature, target.id, scopeA);
      const remove = await adminSet(feature, target.id, await versionOf(feature, target.id), []);
      expect(remove).toEqual({ version: EMPTY_VERSION, scopes: [] });
    });
  });

  describe('audit', () => {
    it('writes one summary audit row by the admin with scope keys only', async () => {
      const target = await newUser();
      await seedGrant(feature, target.id, scopeC);
      const version = await versionOf(feature, target.id);

      await adminSet(feature, target.id, version, [scopeA]);

      const rows = await auditRowsFor(feature, target.id);
      expect(rows).toHaveLength(1);
      const summary = rows[0];
      expect(summary?.action).toBe(feature.rpc);
      expect(summary?.performed_by).toBe(admin.userId);
      expect(summary?.record_id).toBe(target.id);
      const metadata = summary?.metadata as Record<string, unknown>;
      expect(Object.keys(metadata).sort()).toEqual([...feature.metadataKeys].sort());
      expect(metadata[feature.metadataKeys[0]]).toEqual([scopeA]);
      expect(metadata[feature.metadataKeys[1]]).toEqual([scopeC]);
      const serialized = JSON.stringify(metadata);
      expect(serialized).not.toContain(target.email);
      expect(serialized).not.toContain('@');
      expect(UUID_RE.test(serialized)).toBe(false);
    });
  });
});

describe('set_uhp_access_grants: UHP eligibility mirrors user_has_uhp_module_access', () => {
  it.each(['terminated', 'inactive'] as const)(
    'refuses to add for a %s account, but removal works',
    async (status) => {
      const target = await newUser({ status });
      expect(await adminSet(UHP, target.id, EMPTY_VERSION, ['client_tracker'])).toEqual({
        error: 'ineligible_user',
      });
      expect(await allRows(UHP, target.id)).toEqual([]);

      await seedGrant(UHP, target.id, 'client_tracker');
      const version = await versionOf(UHP, target.id);
      // Keeping an existing grant while adding another is still an add: refused.
      expect(await adminSet(UHP, target.id, version, ['client_tracker', 'volume_points'])).toEqual({
        error: 'ineligible_user',
      });
      expect(await adminSet(UHP, target.id, version, [])).toEqual({
        version: EMPTY_VERSION,
        scopes: [],
      });
    }
  );

  it('accepts someone outside Marketing (UHP has no department rule)', async () => {
    const target = await newUser({ department: 'other' });
    expect(await adminSet(UHP, target.id, EMPTY_VERSION, ['volume_points'])).toMatchObject({
      scopes: ['volume_points'],
    });
  });
});

describe('set_crm_access_grants: Marketing department only (owner decision 2026-12-15)', () => {
  it.each(['other', 'none'] as const)(
    'refuses to add for an employee with department %s, and writes nothing',
    async (department) => {
      const target = await newUser({ department });
      expect(await adminSet(CRM, target.id, EMPTY_VERSION, ['meta_leads'])).toEqual({
        error: 'ineligible_user',
      });
      expect(await allRows(CRM, target.id)).toEqual([]);
      expect(await auditRowsFor(CRM, target.id)).toEqual([]);
    }
  );

  it('lets an admin remove a non-Marketing employee’s existing grant, and keep it untouched otherwise', async () => {
    const target = await newUser({ department: 'other' });
    const meta = await seedLegacyGrant(CRM, target.id, 'meta_leads');
    await seedLegacyGrant(CRM, target.id, 'google_ads_leads');
    const before = await allRows(CRM, target.id);

    // Keeping both is a no-op, so no eligibility check runs.
    const version = await versionOf(CRM, target.id);
    expect(await adminSet(CRM, target.id, version, ['google_ads_leads', 'meta_leads'])).toEqual({
      version,
      scopes: ['google_ads_leads', 'meta_leads'],
    });
    expect(await allRows(CRM, target.id)).toEqual(before);

    // Adding a third tracker is refused.
    expect(
      await adminSet(CRM, target.id, version, [
        'google_ads_leads',
        'meta_leads',
        'sn_tech_inquiries',
      ])
    ).toEqual({ error: 'ineligible_user' });

    // Removing one works.
    const removed = await adminSet(CRM, target.id, version, ['google_ads_leads']);
    expect(removed).toMatchObject({ scopes: ['google_ads_leads'] });
    expect(
      (await allRows(CRM, target.id)).find((row) => row.id === meta)?.deleted_at
    ).not.toBeNull();
  });

  it.each(['digital', 'sales'] as const)(
    'accepts an employee whose department name contains "marketing" (%s)',
    async (department) => {
      const target = await newUser({ department });
      expect(await adminSet(CRM, target.id, EMPTY_VERSION, ['meta_leads'])).toMatchObject({
        scopes: ['meta_leads'],
      });
    }
  );

  it.each(['terminated', 'inactive'] as const)(
    'refuses to add for a %s Marketing employee',
    async (status) => {
      const target = await newUser({ status });
      expect(await adminSet(CRM, target.id, EMPTY_VERSION, ['meta_leads'])).toEqual({
        error: 'ineligible_user',
      });
      expect(await allRows(CRM, target.id)).toEqual([]);
    }
  );

  it('accepts an on-leave Marketing employee (terminated and inactive are refused)', async () => {
    const target = await newUser({ status: 'on_leave' });
    expect(await adminSet(CRM, target.id, EMPTY_VERSION, ['sn_tech_inquiries'])).toMatchObject({
      scopes: ['sn_tech_inquiries'],
    });
  });
});

describe('crm_department_is_marketing: the one CRM department rule (owner decision 2026-12-16: contains "marketing")', () => {
  it.each([
    ['Marketing', true],
    [' marketing ', true],
    ['MARKETING', true],
    ['Digital Marketing', true],
    ['Sales and Marketing Operations', true],
    ['Finance', false],
    ['Operations', false],
    ['', false],
    ['   ', false],
  ])('%j -> %s', async (name, expected) => {
    const { out } = await sql.run(
      `SELECT public.crm_department_is_marketing('${name.replaceAll("'", "''")}');`
    );
    expect(out).toBe(expected ? 't' : 'f');
  });

  it('treats NULL as not Marketing, and is not executable by app roles', async () => {
    const { out } = await sql.run(
      "SELECT public.crm_department_is_marketing(NULL), has_function_privilege('authenticated', 'public.crm_department_is_marketing(text)', 'EXECUTE'), has_function_privilege('anon', 'public.crm_department_is_marketing(text)', 'EXECUTE');"
    );
    expect(out).toBe('f|f|f');
  });
});

describe('crm_access_grants: eligibility is enforced at the write boundary (every writer)', () => {
  it('refuses a direct PostgREST insert by an admin for someone outside Marketing (UA422)', async () => {
    const target = await newUser({ department: 'other' });
    const { error } = await admin.client
      .from('crm_access_grants')
      .insert({ user_id: target.id, tracker: 'meta_leads' });
    expect(error?.code).toBe('UA422');
    expect(await allRows(CRM, target.id)).toEqual([]);
  });

  it('refuses a service-role insert (the legacy POST path) for someone outside Marketing', async () => {
    const target = await newUser({ department: 'none' });
    const { error } = await service
      .from('crm_access_grants')
      .insert({ user_id: target.id, tracker: 'meta_leads' });
    expect(error?.code).toBe('UA422');
    expect(await allRows(CRM, target.id)).toEqual([]);
  });

  it('refuses an insert for a soft-deleted or unknown account (UA404)', async () => {
    const target = await newUser();
    must(
      await service
        .from('users')
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', target.id)
        .select('id')
        .single()
    );
    const { error } = await admin.client
      .from('crm_access_grants')
      .insert({ user_id: target.id, tracker: 'meta_leads' });
    expect(error?.code).toBe('UA404');
  });

  it('allows a direct insert for an active Marketing employee', async () => {
    const target = await newUser();
    const { error } = await admin.client
      .from('crm_access_grants')
      .insert({ user_id: target.id, tracker: 'meta_leads' });
    expect(error).toBeNull();
    expect(await activeScopes(CRM, target.id)).toEqual(['meta_leads']);
  });

  it('keeps soft-deletes and hard deletes of an ineligible person’s legacy grant working', async () => {
    const target = await newUser({ department: 'other' });
    const softId = await seedLegacyGrant(CRM, target.id, 'meta_leads');
    const hardId = await seedLegacyGrant(CRM, target.id, 'google_ads_leads');

    const soft = await admin.client
      .from('crm_access_grants')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', softId)
      .select('id');
    expect(soft.error).toBeNull();
    expect(soft.data).toHaveLength(1);

    const hard = await admin.client
      .from('crm_access_grants')
      .delete()
      .eq('id', hardId)
      .select('id');
    expect(hard.error).toBeNull();
    expect(hard.data).toHaveLength(1);
    expect(await activeScopes(CRM, target.id)).toEqual([]);
  });

  it('a department transfer committing during a grant is seen: the grant is refused', async () => {
    const target = await newUser();
    // An uncommitted transfer out of Marketing. Without the FOR SHARE read, the save would
    // read the old committed department, pass, and leave a non-Marketing person with access.
    await sql.run(
      `BEGIN; UPDATE public.users SET department_id = '${otherDepartment}' WHERE id = '${target.id}';`
    );
    let released = false;
    try {
      const save = callSet(CRM, admin.client, target.id, EMPTY_VERSION, ['meta_leads']);
      expect(await waitForWaitersOrSettled('crm_access_grants', 1, save)).toBe('waiting');
      await sql.run('COMMIT;');
      released = true;
      const { result, error } = await save;
      expect(error).toBeNull();
      expect(result).toEqual({ error: 'ineligible_user' });
      expect(await allRows(CRM, target.id)).toEqual([]);
    } finally {
      if (!released) await sql.run('ROLLBACK;');
    }
  });

  it('a department transfer waits for an in-flight grant to commit', async () => {
    const target = await newUser();
    // A grant in progress (as postgres, so the trigger runs and takes its row locks).
    await sql.run(
      `BEGIN; INSERT INTO public.crm_access_grants (user_id, tracker) VALUES ('${target.id}', 'meta_leads');`
    );
    let released = false;
    try {
      const transfer = service
        .from('users')
        .update({ department_id: otherDepartment })
        .eq('id', target.id)
        .select('id')
        .then((response) => response);
      let waiting = 0;
      for (let attempt = 0; attempt < 70 && waiting < 1; attempt += 1) {
        const { out } = await sql.run(
          `SELECT pg_stat_clear_snapshot(); SELECT count(*) FROM pg_stat_activity a WHERE a.pid <> pg_backend_pid() AND a.wait_event_type = 'Lock' AND a.query ILIKE '%users%';`
        );
        waiting = Number(out.split('\n').pop());
        if (waiting < 1) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(waiting).toBe(1);
      await sql.run('COMMIT;');
      released = true;
      expect((await transfer).error).toBeNull();
      // The grant committed while the person was in Marketing; the transfer came after it.
      expect(await activeScopes(CRM, target.id)).toEqual(['meta_leads']);
    } finally {
      if (!released) await sql.run('ROLLBACK;');
    }
  });

  it('a new internship for the person waits for an in-flight grant to commit', async () => {
    const target = await newUser();
    const employeeId = await newEmployeeRow(target.id, 'Marketing');
    // The grant's trigger holds the employees row FOR UPDATE, which conflicts with the
    // FOR KEY SHARE lock the internships foreign-key check needs.
    await sql.run(
      `BEGIN; INSERT INTO public.crm_access_grants (user_id, tracker) VALUES ('${target.id}', 'meta_leads');`
    );
    let released = false;
    try {
      const internship = service
        .from('internships')
        .insert({
          employee_id: employeeId,
          start_date: '2026-12-01',
          end_date: '2027-03-01',
          department: 'Finance',
        })
        .select('id')
        .single()
        .then((response) => response);
      expect(await waitForWaitersOrSettled('internships', 1, internship)).toBe('waiting');
      await sql.run('COMMIT;');
      released = true;
      const inserted = await internship;
      expect(inserted.error).toBeNull();
      createdInternshipIds.push((inserted.data as { id: string }).id);
      expect(await activeScopes(CRM, target.id)).toEqual(['meta_leads']);
    } finally {
      if (!released) await sql.run('ROLLBACK;');
    }
  });

  it('an internship committing while a grant waits is read under lock and decides it', async () => {
    // No account department and an excluded employee department: not in Marketing until
    // the Marketing internship commits (the directory then shows "Marketing").
    const target = await newUser({ department: 'none' });
    const employeeId = await newEmployeeRow(target.id, 'Unassigned');
    expect(await callSet(CRM, admin.client, target.id, EMPTY_VERSION, ['meta_leads'])).toEqual({
      result: { error: 'ineligible_user' },
      error: null,
    });

    const { out } = await sql.run(
      `BEGIN; INSERT INTO public.internships (employee_id, start_date, end_date, department) VALUES ('${employeeId}', '2026-12-01', '2027-03-01', 'Marketing') RETURNING id;`
    );
    createdInternshipIds.push(firstUuid(out, 'internship insert'));
    let released = false;
    try {
      const save = callSet(CRM, admin.client, target.id, EMPTY_VERSION, ['meta_leads']);
      expect(await waitForWaitersOrSettled('crm_access_grants', 1, save)).toBe('waiting');
      await sql.run('COMMIT;');
      released = true;
      const { result, error } = await save;
      expect(error).toBeNull();
      expect(result).toMatchObject({ scopes: ['meta_leads'] });
    } finally {
      if (!released) await sql.run('ROLLBACK;');
    }
  });
});

describe.each([UHP, CRM])('$table: only admins and server roles may write', (feature) => {
  const [scopeA] = feature.scopes;
  const insert = (userId: string) =>
    `INSERT INTO public.${feature.table} (user_id, ${feature.column}) VALUES ('${userId}', '${scopeA}')`;

  it('anon (PostgREST) gets the same refusal for an existing account and a random id', async () => {
    const existing = await newUser();
    const anon = anonClient();
    const results = [];
    for (const userId of [existing.id, randomUUID()]) {
      const { error } = await anon
        .from(feature.table)
        .insert({ user_id: userId, [feature.column]: scopeA });
      results.push({ code: error?.code, message: error?.message });
    }
    expect(results[0]?.code).toBe('42501');
    expect(results[1]).toEqual(results[0]);
    expect(await allRows(feature, existing.id)).toEqual([]);
  });

  it('has no INSERT, UPDATE, DELETE or TRUNCATE for anon, nor TRUNCATE for authenticated', async () => {
    const { out } = await sql.run(
      `SELECT has_table_privilege('anon', 'public.${feature.table}', 'INSERT,UPDATE,DELETE,TRUNCATE'), has_table_privilege('authenticated', 'public.${feature.table}', 'TRUNCATE');`
    );
    expect(out.split('\n').pop()).toBe('f|f');
  });

  it('the trigger refuses an anonymous writer before reading anything, whatever the target', async () => {
    const existing = await newUser();
    // Even with INSERT granted back to anon (inside a rolled-back transaction), and for a
    // signed-in request with no user id, the error is identical for both targets.
    const grantBack = `GRANT INSERT ON public.${feature.table} TO anon;`;
    for (const [dbRole, claims, setup] of [
      ['anon', { role: 'anon' }, grantBack],
      ['authenticated', { role: 'authenticated' }, ''],
    ] as const) {
      const forExisting = await probeAsRequest(dbRole, claims, insert(existing.id), setup);
      const forRandom = await probeAsRequest(dbRole, claims, insert(randomUUID()), setup);
      expect(forExisting).toBe(`42501 permission denied for table ${feature.table}`);
      expect(forRandom).toBe(forExisting);
    }
  });

  it('a service-role JWT and an admin still write', async () => {
    const target = await newUser();
    const viaService = await service
      .from(feature.table)
      .insert({ user_id: target.id, [feature.column]: scopeA })
      .select('id')
      .single();
    expect(viaService.error).toBeNull();
    const revoke = await admin.client
      .from(feature.table)
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', (viaService.data as { id: string }).id)
      .select('id');
    expect(revoke.error).toBeNull();
    expect(revoke.data).toHaveLength(1);
    const viaAdmin = await admin.client
      .from(feature.table)
      .insert({ user_id: target.id, [feature.column]: scopeA });
    expect(viaAdmin.error).toBeNull();
    expect(await activeScopes(feature, target.id)).toEqual([scopeA]);
  });
});

describe('crm_access_grants_require_eligible: refuses an anonymous writer on its own', () => {
  it('gives 42501 for an existing account and a random id (never UA404 vs UA422)', async () => {
    const existing = await newUser({ department: 'other' });
    // Only the eligibility trigger, on a rolled-back temp table with the same columns: no
    // lock on the shared crm_access_grants table, and person_lock cannot answer first.
    const setup =
      'CREATE TEMP TABLE crm_probe (user_id uuid, tracker text, deleted_at timestamptz) ON COMMIT DROP; CREATE TRIGGER crm_probe_eligible BEFORE INSERT ON crm_probe FOR EACH ROW EXECUTE FUNCTION public.crm_access_grants_require_eligible(); GRANT INSERT ON crm_probe TO authenticated;';
    const insert = (userId: string) =>
      `INSERT INTO pg_temp.crm_probe (user_id, tracker) VALUES ('${userId}', 'meta_leads')`;
    const forExisting = await probeAsRequest(
      'authenticated',
      { role: 'authenticated' },
      insert(existing.id),
      setup
    );
    const forRandom = await probeAsRequest(
      'authenticated',
      { role: 'authenticated' },
      insert(randomUUID()),
      setup
    );
    expect(forExisting).toBe('42501 permission denied for table crm_probe');
    expect(forRandom).toBe(forExisting);
  });
});

describe.each([UHP, CRM])('$table: rows are immutable apart from soft-deletion', (feature) => {
  const [scopeA, scopeB] = feature.scopes;

  it('refuses to reactivate a soft-deleted grant, move it to another person, or change its scope', async () => {
    const target = await newUser();
    const other = await newUser();
    const deletedId = await seedGrant(feature, target.id, scopeA);
    must(
      await service
        .from(feature.table)
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', deletedId)
        .select('id')
        .single()
    );
    const activeId = await seedGrant(feature, target.id, scopeB);

    const attempts = [
      admin.client.from(feature.table).update({ deleted_at: null }).eq('id', deletedId),
      admin.client.from(feature.table).update({ user_id: other.id }).eq('id', activeId),
      admin.client
        .from(feature.table)
        .update({ [feature.column]: scopeA })
        .eq('id', activeId),
    ];
    for (const attempt of attempts) {
      const { error } = await attempt;
      expect(error?.code).toBe('55000');
    }
    expect(await activeScopes(feature, target.id)).toEqual([scopeB]);
    expect(await allRows(feature, other.id)).toEqual([]);
  });

  it('allows only a revoke: any other column change, or touching a revoked row, is 55000', async () => {
    const target = await newUser();
    const other = await newUser();
    const activeId = await seedGrant(feature, target.id, scopeA);
    const revokedId = await seedGrant(feature, target.id, scopeB);
    must(
      await service
        .from(feature.table)
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', revokedId)
        .select('id')
        .single()
    );
    const before = await allRows(feature, target.id);

    const changes: Array<[string, Record<string, unknown>]> = [
      [activeId, { granted_by: other.id }],
      [activeId, { created_at: '2020-01-01T00:00:00Z' }],
      [activeId, { id: randomUUID() }],
      [activeId, { updated_at: new Date().toISOString() }],
      [revokedId, { deleted_at: new Date(Date.now() + 60_000).toISOString() }],
      [revokedId, { updated_at: new Date().toISOString() }],
    ];
    // The service role is trusted, so only the row rule can refuse these.
    for (const [id, values] of changes) {
      const { error } = await service.from(feature.table).update(values).eq('id', id);
      expect({ values, code: error?.code }).toEqual({ values, code: '55000' });
    }
    expect(await allRows(feature, target.id)).toEqual(before);

    const revoke = await service
      .from(feature.table)
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', activeId)
      .select('id');
    expect(revoke.error).toBeNull();
    expect(await activeScopes(feature, target.id)).toEqual([]);
    expect(await allRows(feature, other.id)).toEqual([]);
  });

  /** Every row of the person with its issuer, as stored. */
  async function rowsWithIssuer(userId: string) {
    return must(
      await service
        .from(feature.table)
        .select(`id, ${feature.column}, deleted_at, granted_by`)
        .eq('user_id', userId)
        .order('id')
    ) as Array<Record<string, string | null>>;
  }

  async function seedIssuedGrant(userId: string, scope: string, issuer: string): Promise<string> {
    const row = must(
      await service
        .from(feature.table)
        .insert({ user_id: userId, [feature.column]: scope, granted_by: issuer })
        .select('id')
        .single()
    );
    return row.id as string;
  }

  it('lets the issuer’s account be hard-deleted: granted_by becomes NULL, access unchanged', async () => {
    const target = await newUser();
    const issuer = await newUser();
    const revokedId = await seedIssuedGrant(target.id, scopeA, issuer.id);
    must(
      await service
        .from(feature.table)
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', revokedId)
        .select('id')
        .single()
    );
    await seedIssuedGrant(target.id, scopeB, issuer.id);
    const before = await rowsWithIssuer(target.id);
    expect(before.map((row) => row.granted_by)).toEqual([issuer.id, issuer.id]);

    // The FK (ON DELETE SET NULL) updates both rows inside the auth server's delete.
    const { error } = await service.auth.admin.deleteUser(issuer.id);
    expect(error).toBeNull();
    createdUserIds.splice(createdUserIds.indexOf(issuer.id), 1);

    const after = await rowsWithIssuer(target.id);
    expect(after).toEqual(before.map((row) => ({ ...row, granted_by: null })));
    expect(await activeScopes(feature, target.id)).toEqual([scopeB]);
  });

  it('still refuses changing granted_by to another account, or from NULL (55000)', async () => {
    const target = await newUser();
    const issuer = await newUser();
    const other = await newUser();
    const issuedId = await seedIssuedGrant(target.id, scopeA, issuer.id);
    const unissuedId = await seedGrant(feature, target.id, scopeB);
    const before = await rowsWithIssuer(target.id);

    for (const [id, values] of [
      [issuedId, { granted_by: other.id }],
      [unissuedId, { granted_by: other.id }],
      // Nulling granted_by together with any other change is not the FK action.
      [issuedId, { granted_by: null, deleted_at: new Date().toISOString() }],
    ] as const) {
      const { error } = await service.from(feature.table).update(values).eq('id', id);
      expect({ values, code: error?.code }).toEqual({ values, code: '55000' });
    }
    expect(await rowsWithIssuer(target.id)).toEqual(before);
  });

  it('a re-grant is a new row, so the earlier version token never becomes valid again', async () => {
    const target = await newUser();
    const first = await adminSet(feature, target.id, EMPTY_VERSION, [scopeA]);
    const firstVersion = (first as { version: string }).version;
    // Revoke directly, then grant the same scope again through the RPC.
    const [row] = await allRows(feature, target.id);
    must(
      await admin.client
        .from(feature.table)
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', row?.id ?? '')
        .select('id')
        .single()
    );
    const again = await adminSet(feature, target.id, EMPTY_VERSION, [scopeA]);
    const againVersion = (again as { version: string }).version;
    expect(againVersion).not.toBe(firstVersion);
    expect(await adminSet(feature, target.id, firstVersion, [])).toEqual({ error: 'stale' });
  });

  it('a signed-in non-admin write is refused by RLS without waiting on the person lock', async () => {
    const target = await newUser();
    await sql.run(
      `BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('${feature.table}:${target.id}', 0));`
    );
    try {
      const attempt = employee.client
        .from(feature.table)
        .insert({ user_id: target.id, [feature.column]: scopeA })
        .then((response) => response);
      const outcome = await Promise.race([
        attempt,
        new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 3000)),
      ]);
      expect(outcome).not.toBe('blocked');
      expect((outcome as { error: { code?: string } | null }).error?.code).toBe('42501');
    } finally {
      await sql.run('ROLLBACK;');
    }
    expect(await allRows(feature, target.id)).toEqual([]);
  });

  it('a direct soft-delete of the same row racing a save that removes it: one wins, nothing half-applied', async () => {
    const target = await newUser();
    const rowA = await seedGrant(feature, target.id, scopeA);
    const version = await versionOf(feature, target.id);

    // Queue the save on the person lock first, then the direct soft-delete of the same row
    // (which locks the row, then waits on the person lock in its trigger).
    await sql.run(
      `BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('${feature.table}:${target.id}', 0));`
    );
    let released = false;
    try {
      const save = callSet(feature, admin.client, target.id, version, []);
      expect(await waitForWaitersOrSettled(feature.table, 1, save)).toBe('waiting');
      const revoke = admin.client
        .from(feature.table)
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', rowA)
        .is('deleted_at', null)
        .select('id')
        .then((response) => response);
      expect(await waitForWaitersOrSettled(feature.table, 2, revoke)).toBe('waiting');
      await sql.run('COMMIT;');
      released = true;

      const [saved, revoked] = await Promise.all([save, revoke]);
      const saveOk = saved.error === null && saved.result !== null && 'version' in saved.result;
      const revokeOk = revoked.error === null;
      // At least one writer succeeded; a loser failed loudly as a deadlock or a stale save
      // (the route maps both to 409), never as anything else.
      expect(saveOk || revokeOk).toBe(true);
      if (!saveOk) {
        expect(
          saved.error?.code === '40P01' ||
            (saved.result !== null && 'error' in saved.result && saved.result.error === 'stale')
        ).toBe(true);
      }
      if (!revokeOk) expect(revoked.error?.code).toBe('40P01');
      // Either way the grant is gone, and there is at most one summary audit row.
      expect(await activeScopes(feature, target.id)).toEqual([]);
      expect((await auditRowsFor(feature, target.id)).length).toBeLessThanOrEqual(1);
    } finally {
      if (!released) await sql.run('ROLLBACK;');
    }
  });
});
