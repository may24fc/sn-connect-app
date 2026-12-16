import { randomUUID } from 'node:crypto';
import { computeScopeAccessVersion } from '@/lib/access/scope-access-people';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anonClient, serviceClient, signInAs } from './local-supabase';
import { SqlSession } from './sql-session';

/**
 * `set_uhp_access_grants` and `set_crm_access_grants` (migration 20261216100000): the atomic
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
const createdUserIds: Array<string> = [];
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
    department?: 'marketing' | 'other' | 'none';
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
        department_id:
          department === 'marketing'
            ? marketingDepartment
            : department === 'other'
              ? otherDepartment
              : null,
      })
      .eq('id', data.user.id)
      .select('id')
      .single()
  );
  return { id: data.user.id, email };
}

async function newDepartment(name: string): Promise<string> {
  const row = must(await service.from('departments').insert({ name }).select('id').single());
  return row.id as string;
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

beforeAll(async () => {
  admin = await signInAs('admin');
  employee = await signInAs('employee');
  associate = await signInAs('associate');
  marketingDepartment = await newDepartment(`RLS Marketing ${tag}`);
  otherDepartment = await newDepartment(`RLS Operations ${tag}`);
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
    for (const id of createdUserIds) await service.auth.admin.deleteUser(id);
    await service
      .from('departments')
      .delete()
      .in(
        'id',
        [marketingDepartment, otherDepartment].filter((id) => id !== '')
      );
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
        for (let attempt = 0; attempt < 70; attempt += 1) {
          const { out } = await sql.run(
            `SELECT pg_stat_clear_snapshot(); SELECT count(*) FROM pg_stat_activity a WHERE a.pid <> pg_backend_pid() AND a.query ILIKE '%${feature.rpc}%' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid));`
          );
          if (Number(out.split('\n').pop()) >= 2) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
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

      await seedGrant(feature, target.id, scopeA);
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
    const meta = await seedGrant(CRM, target.id, 'meta_leads');
    await seedGrant(CRM, target.id, 'google_ads_leads');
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

  it('accepts an on-leave Marketing employee (CRM checks role and department, not status)', async () => {
    const target = await newUser({ status: 'on_leave' });
    expect(await adminSet(CRM, target.id, EMPTY_VERSION, ['sn_tech_inquiries'])).toMatchObject({
      scopes: ['sn_tech_inquiries'],
    });
  });
});
