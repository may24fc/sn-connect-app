import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { computeMarketingAccessVersion } from '@/app/api/marketing/access-grants/_people';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anonClient, serviceClient, signInAs } from './local-supabase';
import { SqlSession } from './sql-session';

/**
 * `set_marketing_access_grants(p_user_id, p_expected_version, p_grants)`: the atomic per-person
 * marketing access save (migration 20261215100000). Local stack only. Fixtures are scratch
 * platforms and users created here and removed afterwards; the shared sample platforms and sample
 * accounts' grants are never touched (the sample admin is only the caller).
 *
 * SET_GRANTS_RPC lets a mutant copy of the function be exercised to prove a test goes red
 * (see the verifier report); it defaults to the real function.
 */
const RPC = process.env.SET_GRANTS_RPC ?? 'set_marketing_access_grants';
const EMPTY_VERSION = 'd41d8cd98f00b204e9800998ecf8427e';
const SUMMARY_ACTION = 'set_marketing_access_grants';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const service = serviceClient();
const tag = randomUUID().slice(0, 8);
const password = randomUUID();

type Grant = { platform_id: string; can_submit: boolean; can_view_overview: boolean };
type RpcResult = { version: string; grants: Array<Grant> } | { error: string };

let admin: Awaited<ReturnType<typeof signInAs>>;
let employee: Awaited<ReturnType<typeof signInAs>>;
let associate: Awaited<ReturnType<typeof signInAs>>;
let platformA = '';
let platformB = '';
let platformC = '';
let platformGone = '';
const createdUserIds: Array<string> = [];
const campaignIds: Array<string> = [];
const sql = SqlSession.open();

function must<T>(result: { data: T | null; error: { message: string } | null }): T {
  if (result.error || result.data === null) {
    throw new Error(result.error?.message ?? 'no data');
  }
  return result.data;
}

async function newUser(options: { email?: string } = {}) {
  const email = options.email ?? `rls-access-${tag}-${randomUUID().slice(0, 6)}@example.com`;
  const { data, error } = await service.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (error || !data.user) throw error ?? new Error('createUser returned no user');
  createdUserIds.push(data.user.id);
  return { id: data.user.id, email };
}

async function newPlatform(suffix: string, deleted = false) {
  const row = must(
    await service
      .from('marketing_platforms')
      .insert({
        name: `RLS Access ${tag} ${suffix}`,
        code: `rls-access-${tag}-${suffix}`.toLowerCase(),
        deleted_at: deleted ? new Date().toISOString() : null,
      })
      .select('id')
      .single()
  );
  return row.id as string;
}

async function seedGrant(
  userId: string,
  platformId: string | null,
  canSubmit: boolean,
  canViewOverview: boolean,
  extra: Record<string, unknown> = {}
) {
  const row = must(
    await service
      .from('marketing_access_grants')
      .insert({
        user_id: userId,
        platform_id: platformId,
        can_submit: canSubmit,
        can_view_overview: canViewOverview,
        ...extra,
      })
      .select('id')
      .single()
  );
  return row.id as string;
}

type StoredGrant = {
  id: string;
  platform_id: string | null;
  can_submit: boolean;
  can_view_overview: boolean;
  deleted_at: string | null;
  updated_at: string;
};

async function allRows(userId: string): Promise<Array<StoredGrant>> {
  return must(
    await service
      .from('marketing_access_grants')
      .select('id, platform_id, can_submit, can_view_overview, deleted_at, updated_at')
      .eq('user_id', userId)
      .order('id')
  ) as Array<StoredGrant>;
}

/** The person's version token, from the rows exactly as the RPC defines the domain. */
async function versionOf(userId: string): Promise<string> {
  const rows = (await allRows(userId)).filter((row) => row.deleted_at === null && row.platform_id);
  const platformIds = [...new Set(rows.map((row) => row.platform_id as string))];
  const platforms = platformIds.length
    ? must(await service.from('marketing_platforms').select('id, deleted_at').in('id', platformIds))
    : [];
  const live = new Set(platforms.filter((p) => p.deleted_at === null).map((p) => p.id as string));
  return computeMarketingAccessVersion(
    rows
      .filter((row) => live.has(row.platform_id as string))
      .map((row) => ({
        id: row.id,
        platformId: row.platform_id as string,
        canSubmit: row.can_submit,
        canViewOverview: row.can_view_overview,
      }))
  );
}

async function callSet(
  client: SupabaseClient,
  userId: string,
  version: string,
  grants: unknown
): Promise<{ result: RpcResult | null; error: { code?: string; message?: string } | null }> {
  const { data, error } = await client.rpc(RPC, {
    p_user_id: userId,
    p_expected_version: version,
    p_grants: grants,
  });
  return { result: (data as RpcResult | null) ?? null, error };
}

/** Calls as the sample admin and requires a business result (no database error). */
async function adminSet(userId: string, version: string, grants: unknown): Promise<RpcResult> {
  const { result, error } = await callSet(admin.client, userId, version, grants);
  expect(error).toBeNull();
  if (!result) throw new Error('RPC returned no result');
  return result;
}

function grant(platformId: string, canSubmit: boolean, canViewOverview: boolean): Grant {
  return { platform_id: platformId, can_submit: canSubmit, can_view_overview: canViewOverview };
}

async function auditRowsFor(userId: string, grantIds: Array<string> = []) {
  const ids = [userId, ...grantIds];
  return must(
    await service
      .from('audit_logs')
      .select('id, action, performed_by, metadata, record_id, table_name')
      .eq('table_name', 'marketing_access_grants')
      .in('record_id', ids)
  );
}

beforeAll(async () => {
  admin = await signInAs('admin');
  employee = await signInAs('employee');
  associate = await signInAs('associate');
  platformA = await newPlatform('a');
  platformB = await newPlatform('b');
  platformC = await newPlatform('c');
  platformGone = await newPlatform('gone', true);
});

afterAll(async () => {
  try {
    if (campaignIds.length) {
      await service.from('marketing_entries').delete().in('campaign_id', campaignIds);
      await service.from('marketing_campaigns').delete().in('id', campaignIds);
    }
    if (createdUserIds.length) {
      const grants = await service
        .from('marketing_access_grants')
        .select('id')
        .in('user_id', createdUserIds);
      const grantIds = (grants.data ?? []).map((row) => row.id as string);
      await service
        .from('audit_logs')
        .delete()
        .eq('table_name', 'marketing_access_grants')
        .in('record_id', [...createdUserIds, ...grantIds]);
      await service.from('marketing_access_grants').delete().in('user_id', createdUserIds);
    }
    await service
      .from('marketing_platforms')
      .delete()
      .in(
        'id',
        [platformA, platformB, platformC, platformGone].filter((id) => id !== '')
      );
    for (const id of createdUserIds) await service.auth.admin.deleteUser(id);
  } finally {
    await sql.close();
  }
});

describe('set_marketing_access_grants: who may call it', () => {
  it.each([
    ['employee', () => employee],
    ['associate', () => associate],
  ])('refuses an %s with 42501 and writes nothing', async (_role, who) => {
    const target = await newUser();
    const { result, error } = await callSet(who().client, target.id, EMPTY_VERSION, [
      grant(platformA, true, true),
    ]);
    expect(result).toBeNull();
    expect(error?.code).toBe('42501');
    expect(error?.message).toContain('Only admins can manage marketing access');
    expect(await allRows(target.id)).toEqual([]);
    expect(await auditRowsFor(target.id)).toEqual([]);
  });

  it('is not executable by anon', async () => {
    const target = await newUser();
    const { result, error } = await callSet(anonClient(), target.id, EMPTY_VERSION, [
      grant(platformA, true, true),
    ]);
    expect(result).toBeNull();
    expect(error?.code).toBe('42501');
    expect(error?.message).toContain('permission denied');
    expect(await allRows(target.id)).toEqual([]);

    // The grant itself: neither PUBLIC (via anon's inheritance) nor anon can execute it.
    const { out } = await sql.run(
      `SELECT has_function_privilege('anon', 'public.set_marketing_access_grants(uuid,text,jsonb)', 'EXECUTE'), has_function_privilege('authenticated', 'public.set_marketing_access_grants(uuid,text,jsonb)', 'EXECUTE');`
    );
    expect(out).toBe('f|t');
  });

  it('lets an admin save', async () => {
    const target = await newUser();
    const result = await adminSet(target.id, EMPTY_VERSION, [
      grant(platformA, true, false),
      grant(platformB, false, true),
    ]);
    expect(result).toMatchObject({ version: expect.stringMatching(/^[0-9a-f]{32}$/) });
    const rows = (await allRows(target.id)).filter((row) => row.deleted_at === null);
    expect(rows.map((r) => [r.platform_id, r.can_submit, r.can_view_overview]).sort()).toEqual(
      [
        [platformA, true, false],
        [platformB, false, true],
      ].sort()
    );
    // The RPC's returned version is the one the app computes from the stored rows.
    expect((result as { version: string }).version).toBe(await versionOf(target.id));
  });
});

describe('set_marketing_access_grants: version check and races', () => {
  it('refuses a stale version and changes nothing', async () => {
    const target = await newUser();
    await seedGrant(target.id, platformA, true, true);
    const before = await allRows(target.id);
    const grantIds = before.map((r) => r.id);
    const auditBefore = (await auditRowsFor(target.id, grantIds)).length;

    const stale = await adminSet(target.id, 'f'.repeat(32), [
      grant(platformA, false, true),
      grant(platformB, true, true),
    ]);
    expect(stale).toEqual({ error: 'stale' });
    expect(await allRows(target.id)).toEqual(before);
    expect((await auditRowsFor(target.id, grantIds)).length).toBe(auditBefore);
  });

  it('gives exactly one success and one stale for two parallel saves with the same version', async () => {
    const target = await newUser();
    const version = await versionOf(target.id);
    expect(version).toBe(EMPTY_VERSION);
    const second = await signInAs('admin');

    // Hold this person's advisory lock from a third session so both calls are provably in flight
    // (blocked on it) before either can read the version, then release them together.
    await sql.run(
      `BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('marketing_access_grants:${target.id}', 0));`
    );
    let released = false;
    try {
      const first = callSet(admin.client, target.id, version, [grant(platformA, true, true)]);
      const other = callSet(second.client, target.id, version, [grant(platformB, true, true)]);
      await sql.waitForLockWaiter(RPC, Promise.race([first, other]));
      for (let attempt = 0; attempt < 70; attempt += 1) {
        const { out } = await sql.run(
          `SELECT pg_stat_clear_snapshot(); SELECT count(*) FROM pg_stat_activity a WHERE a.pid <> pg_backend_pid() AND a.query ILIKE '%${RPC}%' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid));`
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

      // Only the winner's platform exists.
      const rows = (await allRows(target.id)).filter((r) => r.deleted_at === null);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.platform_id).toBe(
        (successes[0] as { grants: Array<Grant> }).grants[0]?.platform_id
      );
    } finally {
      if (!released) await sql.run('ROLLBACK;');
    }
  });
});

describe('marketing_access_grants: direct writes serialise with the RPC (person lock trigger)', () => {
  /** Backends (other than the SQL session) waiting on a lock while touching the grants table. */
  async function lockWaiters(): Promise<number> {
    const { out } = await sql.run(
      "SELECT pg_stat_clear_snapshot(); SELECT count(*) FROM pg_stat_activity a WHERE a.pid <> pg_backend_pid() AND a.wait_event_type = 'Lock' AND a.query ILIKE '%marketing_access_grants%';"
    );
    return Number(out.split('\n').pop());
  }

  async function waitForLockWaiters(count: number, pending: Array<PromiseLike<unknown>>) {
    let settled = false;
    for (const promise of pending) {
      promise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
    }
    for (let attempt = 0; attempt < 70; attempt += 1) {
      if ((await lockWaiters()) >= count) return;
      if (settled) throw new Error('a racing request finished before it was seen waiting');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`fewer than ${count} lock waiters appeared`);
  }

  it('a direct revoke racing an RPC save never ends with both succeeding and the grant restored', async () => {
    const target = await newUser();
    const rowA = await seedGrant(target.id, platformA, true, true);
    const version = await versionOf(target.id);

    // Hold platform A's row so both writers queue on it in a known order: the direct
    // revoke first, then the RPC, which by then has taken the person lock and passed
    // its version check. Releasing the row lets the revoke commit inside the RPC's
    // window unless the person-lock trigger makes it wait for the RPC.
    await sql.run(
      `BEGIN; SELECT id FROM public.marketing_access_grants WHERE id = '${rowA}' FOR UPDATE;`
    );
    let released = false;
    try {
      const revoke = admin.client
        .from('marketing_access_grants')
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', rowA)
        .is('deleted_at', null)
        .select('id')
        .then((response) => response);
      await waitForLockWaiters(1, [revoke]);
      // Keep A (with a flag change, so the RPC writes A's row) and add B.
      const save = callSet(admin.client, target.id, version, [
        grant(platformA, true, false),
        grant(platformB, true, true),
      ]);
      await waitForLockWaiters(2, [revoke, save]);
      await sql.run('COMMIT;');
      released = true;

      const [revoked, saved] = await Promise.all([revoke, save]);
      const revokeSucceeded = revoked.error === null && (revoked.data ?? []).length === 1;
      const saveSucceeded =
        saved.error === null && saved.result !== null && 'version' in saved.result;
      const activeA = (await allRows(target.id)).some(
        (row) => row.platform_id === platformA && row.deleted_at === null
      );

      // Never: the revoke reported success, the save reported success, and A is active again.
      expect(revokeSucceeded && saveSucceeded && activeA).toBe(false);
      // A failed side failed loudly: a deadlock abort (40P01) or a stale result, nothing else.
      if (!revokeSucceeded) expect(revoked.error?.code).toBe('40P01');
      if (!saveSucceeded) {
        expect(
          saved.error?.code === '40P01' ||
            (saved.result !== null && 'error' in saved.result && saved.result.error === 'stale')
        ).toBe(true);
      }
      // A successful revoke is effective.
      if (revokeSucceeded) expect(activeA).toBe(false);
    } finally {
      if (!released) await sql.run('ROLLBACK;');
    }
  });

  it('installs the person-lock trigger on the grants table', async () => {
    const { out } = await sql.run(
      "SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.marketing_access_grants'::regclass AND tgname = 'trg_marketing_access_grants_person_lock' AND tgenabled <> 'D';"
    );
    expect(Number(out.split('\n').pop())).toBe(1);
  });
});

describe('set_marketing_access_grants: no-op and legacy rows', () => {
  it('writes no grant row and no audit row for an unchanged save', async () => {
    const target = await newUser();
    const aId = await seedGrant(target.id, platformA, true, false);
    const bId = await seedGrant(target.id, platformB, false, true);
    const before = await allRows(target.id);
    const auditBefore = (await auditRowsFor(target.id, [aId, bId])).length;
    const version = await versionOf(target.id);

    const result = await adminSet(target.id, version, [
      grant(platformA, true, false),
      grant(platformB, false, true),
    ]);
    expect(result).toMatchObject({ version });
    // Same rows, byte for byte: no insert, no soft-delete, no flag change, no updated_at bump.
    expect(await allRows(target.id)).toEqual(before);
    expect((await auditRowsFor(target.id, [aId, bId])).length).toBe(auditBefore);
  });

  it('preserves a legacy both-off row on an untouched save, even while another row changes', async () => {
    const target = await newUser();
    const legacyId = await seedGrant(target.id, platformA, false, false);
    const keptId = await seedGrant(target.id, platformB, true, true);
    const version = await versionOf(target.id);

    const untouched = await adminSet(target.id, version, [
      grant(platformA, false, false),
      grant(platformB, true, true),
    ]);
    expect(untouched).toMatchObject({ version });

    const changed = await adminSet(target.id, version, [
      grant(platformA, false, false),
      grant(platformB, true, false),
    ]);
    expect(changed).toMatchObject({ version: expect.any(String) });
    const rows = await allRows(target.id);
    const legacy = rows.find((r) => r.id === legacyId);
    expect(legacy).toMatchObject({
      platform_id: platformA,
      can_submit: false,
      can_view_overview: false,
      deleted_at: null,
    });
    expect(rows.find((r) => r.id === keptId)).toMatchObject({
      can_submit: true,
      can_view_overview: false,
      deleted_at: null,
    });
  });

  it('refuses a NEW both-off platform with empty_permissions and writes nothing', async () => {
    const target = await newUser();
    const before = await allRows(target.id);
    const result = await adminSet(target.id, await versionOf(target.id), [
      grant(platformA, false, false),
    ]);
    expect(result).toEqual({ error: 'empty_permissions' });
    expect(await allRows(target.id)).toEqual(before);
  });

  it('refuses CHANGING a platform to both-off with empty_permissions and writes nothing', async () => {
    const target = await newUser();
    await seedGrant(target.id, platformA, true, false);
    const before = await allRows(target.id);
    const result = await adminSet(target.id, await versionOf(target.id), [
      grant(platformA, false, false),
    ]);
    expect(result).toEqual({ error: 'empty_permissions' });
    expect(await allRows(target.id)).toEqual(before);
  });
});

describe('set_marketing_access_grants: the domain', () => {
  it('never reads or changes rows on a soft-deleted platform or with a NULL platform', async () => {
    const target = await newUser();
    const goneId = await seedGrant(target.id, platformGone, true, true);
    const nullId = await seedGrant(target.id, null, true, true);
    const liveId = await seedGrant(target.id, platformA, true, true);
    const outside = (await allRows(target.id)).filter((r) => r.id !== liveId);

    // Out-of-domain rows are not part of the version: the version is just the live row's.
    const version = await versionOf(target.id);
    const result = await adminSet(target.id, version, []);
    expect(result).toEqual({ version: EMPTY_VERSION, grants: [] });

    const after = await allRows(target.id);
    expect(after.filter((r) => r.id !== liveId)).toEqual(outside);
    expect(after.find((r) => r.id === goneId)?.deleted_at).toBeNull();
    expect(after.find((r) => r.id === nullId)?.deleted_at).toBeNull();
    expect(after.find((r) => r.id === liveId)?.deleted_at).not.toBeNull();
  });

  it('refuses a soft-deleted platform in the request with unknown_scope', async () => {
    const target = await newUser();
    const result = await adminSet(target.id, EMPTY_VERSION, [grant(platformGone, true, true)]);
    expect(result).toEqual({ error: 'unknown_scope' });
    expect(await allRows(target.id)).toEqual([]);
  });

  it('refuses malformed bodies with invalid_request', async () => {
    const target = await newUser();
    const bad: Array<unknown> = [
      [grant(platformA, true, true), grant(platformA, false, true)],
      [{ platform_id: 'not-a-uuid', can_submit: true, can_view_overview: true }],
      [{ platform_id: platformA, can_submit: 'yes', can_view_overview: true }],
      { platform_id: platformA },
      'not an array',
      [42],
      [{ platform_id: platformA, can_submit: true, can_view_overview: true, can_import: true }],
    ];
    for (const grants of bad) {
      expect(await adminSet(target.id, EMPTY_VERSION, grants)).toEqual({
        error: 'invalid_request',
      });
    }
    expect(await allRows(target.id)).toEqual([]);
  });

  it('reports user_not_found only when the save adds a platform (soft-deleted users included)', async () => {
    const missing = await adminSet(randomUUID(), EMPTY_VERSION, [grant(platformA, true, true)]);
    expect(missing).toEqual({ error: 'user_not_found' });

    const gone = await newUser();
    const keptId = await seedGrant(gone.id, platformA, true, true);
    must(
      await service
        .from('users')
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', gone.id)
        .select('id')
        .single()
    );
    const version = await versionOf(gone.id);
    const add = await adminSet(gone.id, version, [
      grant(platformA, true, true),
      grant(platformB, true, true),
    ]);
    // SECURITY INVOKER: admin RLS on public.users hides soft-deleted accounts, so the RPC sees
    // "no such user" and its ineligible_user branch is unreachable. Still a refusal, not a write.
    expect(add).toEqual({ error: 'user_not_found' });
    // Removing access from the same person still works.
    const remove = await adminSet(gone.id, version, []);
    expect(remove).toEqual({ version: EMPTY_VERSION, grants: [] });
    expect((await allRows(gone.id)).find((r) => r.id === keptId)?.deleted_at).not.toBeNull();
  });
});

describe('set_marketing_access_grants: audit', () => {
  it('writes one summary audit row by the admin with ids and booleans only', async () => {
    const target = await newUser();
    const removedId = await seedGrant(target.id, platformC, true, true);
    const updatedId = await seedGrant(target.id, platformB, true, true);
    const version = await versionOf(target.id);
    const before = await auditRowsFor(target.id, [removedId, updatedId]);

    await adminSet(target.id, version, [
      grant(platformA, true, false),
      grant(platformB, true, false),
    ]);

    const rows = await auditRowsFor(target.id);
    const summaries = rows.filter(
      (row) => row.action === SUMMARY_ACTION && !before.some((b) => b.id === row.id)
    );
    expect(summaries).toHaveLength(1);
    const summary = summaries[0];
    expect(summary?.performed_by).toBe(admin.userId);
    expect(summary?.record_id).toBe(target.id);

    const metadata = summary?.metadata as Record<string, unknown>;
    expect(Object.keys(metadata).sort()).toEqual([
      'added_platform_ids',
      'duplicates_removed',
      'removed_platform_ids',
      'updated',
    ]);
    expect(metadata.added_platform_ids).toEqual([platformA]);
    expect(metadata.removed_platform_ids).toEqual([platformC]);
    expect(metadata.duplicates_removed).toBe(0);
    expect(metadata.updated).toEqual([
      { platform_id: platformB, can_submit: true, can_view_overview: false },
    ]);

    // Ids and booleans only: every leaf is a uuid, a boolean or an integer. No names or emails.
    const leaves: Array<unknown> = [];
    const walk = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') Object.values(value).forEach(walk);
      else leaves.push(value);
    };
    walk(metadata);
    for (const leaf of leaves) {
      const ok =
        typeof leaf === 'boolean' ||
        Number.isInteger(leaf) ||
        (typeof leaf === 'string' && UUID_RE.test(leaf));
      expect(ok, `unexpected metadata leaf ${JSON.stringify(leaf)}`).toBe(true);
    }
    const serialized = JSON.stringify(metadata);
    expect(serialized).not.toContain(target.email);
    expect(serialized).not.toContain('@');
  });
});

describe('set_marketing_access_grants: the entry-insert policy follows the saved can_submit', () => {
  it('lets the person submit entries only on platforms saved with can_submit', async () => {
    const target = await newUser();
    const campaignFor = async (platformId: string) => {
      const row = must(
        await service
          .from('marketing_campaigns')
          .insert({
            platform_id: platformId,
            name: `RLS Access ${tag} campaign`,
            campaign_month: '2026-12-01',
          })
          .select('id')
          .single()
      );
      campaignIds.push(row.id as string);
      return row.id as string;
    };
    const campaignA = await campaignFor(platformA);
    const campaignB = await campaignFor(platformB);

    const person = anonClient();
    const signedIn = await person.auth.signInWithPassword({ email: target.email, password });
    expect(signedIn.error).toBeNull();

    const submit = (platformId: string, campaignId: string) =>
      person.from('marketing_entries').insert({
        campaign_id: campaignId,
        platform_id: platformId,
        submitted_by: target.id,
        entry_date: '2026-12-10',
        amount: 12.5,
      });
    const expectDenied = (error: { code?: string; message?: string } | null) => {
      expect(error?.code).toBe('42501');
      expect(error?.message).toContain('row-level security');
    };

    // Before any grant: refused on both.
    expectDenied((await submit(platformA, campaignA)).error);

    // A: submit only. B: overview only.
    const saved = await adminSet(target.id, EMPTY_VERSION, [
      grant(platformA, true, false),
      grant(platformB, false, true),
    ]);
    expect((await submit(platformA, campaignA)).error).toBeNull();
    expectDenied((await submit(platformB, campaignB)).error);

    // Swap the flags through the RPC: the policy follows.
    await adminSet(target.id, (saved as { version: string }).version, [
      grant(platformA, false, true),
      grant(platformB, true, false),
    ]);
    expectDenied((await submit(platformA, campaignA)).error);
    expect((await submit(platformB, campaignB)).error).toBeNull();
  });
});

describe('marketing_access_grants dedupe (migration 20261215100000, step 1)', () => {
  /**
   * The unique index added by the same migration forbids seeding duplicates, so this runs the
   * migration's own dedupe DO block (extracted from the file, not copied) inside a transaction
   * on a postgres session that first drops the index, seeds duplicates, and always rolls back.
   * That keeps the test tied to the shipped SQL and leaves the database untouched; the only
   * side effect is a brief table lock while the transaction is open.
   */
  const migration = fs.readFileSync(
    path.join(
      process.cwd(),
      'supabase',
      'migrations',
      '20261215100000_marketing_access_grants_set_rpc.sql'
    ),
    'utf8'
  );
  const dedupeBlock = migration.match(/DO \$\$[\s\S]*?\n\$\$;/)?.[0] ?? '';

  it('extracts the dedupe block from the migration', () => {
    expect(dedupeBlock).toContain('marketing_access_grants dedupe');
    expect(dedupeBlock).toContain('bool_or(g.can_submit)');
  });

  it('keeps the newest row with OR-ed flags, soft-deletes the rest, leaves other rows alone', async () => {
    const target = await newUser();
    const ids = {
      oldest: randomUUID(),
      middle: randomUUID(),
      newest: randomUUID(),
      single: randomUUID(),
      nullA: randomUUID(),
      nullB: randomUUID(),
      alreadyDeleted: randomUUID(),
    };
    const row = (
      id: string,
      platform: string | null,
      submit: boolean,
      overview: boolean,
      createdAt: string,
      deleted = false
    ) =>
      `INSERT INTO public.marketing_access_grants (id, user_id, platform_id, can_submit, can_view_overview, created_at, deleted_at) VALUES ('${id}', '${target.id}', ${platform ? `'${platform}'` : 'NULL'}, ${submit}, ${overview}, '${createdAt}', ${deleted ? "'2026-01-01'" : 'NULL'});`;

    await sql.run("BEGIN; SET LOCAL lock_timeout = '10s';");
    try {
      await sql.run('DROP INDEX public.uq_marketing_access_grants_active_user_platform;');
      await sql.run(
        [
          // Three active rows for (user, A): flags 10, 01, 00. The newest is the both-off one.
          row(ids.oldest, platformA, true, false, '2026-01-01T00:00:00Z'),
          row(ids.middle, platformA, false, true, '2026-02-01T00:00:00Z'),
          row(ids.newest, platformA, false, false, '2026-03-01T00:00:00Z'),
          // A lone row, and a both-off lone row, must not change.
          row(ids.single, platformB, true, false, '2026-01-01T00:00:00Z'),
          // NULL-platform duplicates grant nothing and are left alone.
          row(ids.nullA, null, true, true, '2026-01-01T00:00:00Z'),
          row(ids.nullB, null, true, true, '2026-02-01T00:00:00Z'),
          // A row that is already soft-deleted is never a candidate.
          row(ids.alreadyDeleted, platformA, true, true, '2026-04-01T00:00:00Z', true),
        ].join('\n')
      );
      const { out } = await sql.run(`${dedupeBlock}
SELECT id, can_submit::int::text || can_view_overview::int::text, (deleted_at IS NOT NULL)::int
FROM public.marketing_access_grants WHERE user_id = '${target.id}' ORDER BY id;`);
      const state = new Map(
        out
          .split('\n')
          .filter((line) => UUID_RE.test(line.split('|')[0] ?? ''))
          .map((line) => {
            const [id, flags, deleted] = line.split('|');
            return [id as string, { flags, deleted: deleted === '1' }] as const;
          })
      );
      expect(state.get(ids.newest)).toEqual({ flags: '11', deleted: false });
      expect(state.get(ids.oldest)?.deleted).toBe(true);
      expect(state.get(ids.middle)?.deleted).toBe(true);
      expect(state.get(ids.single)).toEqual({ flags: '10', deleted: false });
      expect(state.get(ids.nullA)).toEqual({ flags: '11', deleted: false });
      expect(state.get(ids.nullB)).toEqual({ flags: '11', deleted: false });
      expect(state.get(ids.alreadyDeleted)?.deleted).toBe(true);
      expect(state.size).toBe(7);
    } finally {
      await sql.run('ROLLBACK;');
    }

    // Rolled back: the index is back and the seed rows never persisted.
    const { out } = await sql.run(
      `SELECT count(*) FROM pg_indexes WHERE indexname = 'uq_marketing_access_grants_active_user_platform';`
    );
    expect(out).toBe('1');
    expect(await allRows(target.id)).toEqual([]);
  });

  it('the unique index blocks a second active row per (user, platform) but not NULL platforms', async () => {
    const target = await newUser();
    await seedGrant(target.id, platformA, true, true);
    const duplicate = await service.from('marketing_access_grants').insert({
      user_id: target.id,
      platform_id: platformA,
      can_submit: true,
      can_view_overview: true,
    });
    expect(duplicate.error?.code).toBe('23505');
    // After a soft delete the pair is free again, and NULL-platform rows are not constrained.
    await seedGrant(target.id, null, true, true);
    await seedGrant(target.id, null, true, true);
  });
});
