import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { anonClient, serviceClient, signInAs } from './local-supabase';
import { SqlSession } from './sql-session';

// The admin directory routes run with the signed-in caller's RLS-scoped client.
const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/server', async () => {
  const { serviceClient: makeService } = await import('./local-supabase');
  return {
    createSupabaseServerClient: async () => state.client,
    createSupabaseAdminClient: () => makeService(),
  };
});

import { GET as getDirectoryEntry } from '../../apps/web/src/app/api/directory/[userId]/route';
import { GET as listDirectory } from '../../apps/web/src/app/api/directory/route';

/**
 * `public.employee_directory` runs with its owner's rights (it must: staff pages show colleagues'
 * names and photos, which base-table RLS hides from non-admins). So the view itself is the
 * boundary: anon gets nothing, and it projects only directory-safe columns. Payment, contact,
 * emergency and other personal fields stay on `employees`, where RLS limits them to self and
 * admins. Values below are fictional markers written to the seeded sample accounts and cleared
 * afterwards.
 */

const PAYMENT_MARKER = 'fictional payment marker';
const OWN_PAYMENT_MARKER = 'fictional own payment marker';

/** Columns the directory used to project and must no longer expose to any authenticated user. */
const REMOVED_DIRECTORY_COLUMNS = [
  'payment_account_name',
  'payment_account_number',
  'payment_email',
  'payment_phone_number',
  'payment_address',
  'payment_city',
  'payment_province',
  'payment_zipcode',
  'contact_number',
  'birthday',
  'nationality',
  'education',
  'address',
  'city',
  'province',
  'postal_code',
  'linkedin_profile_url',
  'emergency_contact_name',
  'emergency_contact_number',
  'emergency_contact_relationship',
  'personal_email',
  'date_terminated',
  'completed_hours',
  'required_hours',
  'school',
  'program',
  'pending_changes_count',
];

/** Other owner-rights views that anon could read; none has an app consumer. */
const HARDENED_VIEWS = [
  'individual_performance_summary',
  'marketing_monthly_platform_totals',
  'marketing_platform_totals',
  'root_reports',
];

const PAYMENT_COLUMNS = ['payment_account_name', 'payment_account_number'] as const;

const service = serviceClient();
let employee: Awaited<ReturnType<typeof signInAs>>;
let associate: Awaited<ReturnType<typeof signInAs>>;
let admin: Awaited<ReturnType<typeof signInAs>>;
let sql: SqlSession;

async function setPaymentFields(userId: string, value: string | null) {
  const { error } = await service
    .from('employees')
    .update({ payment_account_name: value, payment_account_number: value })
    .eq('user_id', userId)
    .is('deleted_at', null);
  if (error) throw error;
}

beforeAll(async () => {
  [employee, associate, admin] = await Promise.all([
    signInAs('employee'),
    signInAs('associate'),
    signInAs('admin'),
  ]);
  // The seeded sample accounts carry no payment details, so restoring means clearing them.
  await setPaymentFields(associate.userId, PAYMENT_MARKER);
  await setPaymentFields(employee.userId, OWN_PAYMENT_MARKER);
  sql = SqlSession.open();
});

afterAll(async () => {
  await setPaymentFields(associate.userId, null);
  await setPaymentFields(employee.userId, null);
  await sql?.close();
});

describe('public.employee_directory', () => {
  it('denies anonymous clients outright', async () => {
    const { data, error } = await anonClient()
      .from('employee_directory')
      .select('user_id')
      .limit(1);
    expect(data).toBeNull();
    expect(error?.code).toBe('42501');
  });

  it('leaves SELECT as the only effective privilege, and none for anon or PUBLIC', async () => {
    // has_table_privilege reports effective rights (including those inherited from PUBLIC),
    // which information_schema.role_table_grants does not show for PUBLIC.
    const { out } = await sql.run(
      `SELECT string_agg(r.role || ':' || p.privilege, ',' ORDER BY r.role, p.privilege)
         FROM unnest(ARRAY['public', 'anon', 'authenticated', 'service_role']) AS r(role)
        CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p(privilege)
        WHERE has_table_privilege(r.role, 'public.employee_directory', p.privilege);`
    );
    expect(out).toBe('authenticated:SELECT,service_role:SELECT');
  });

  it('still lists colleagues for an employee, without any personal or payment column', async () => {
    const { data, error } = await employee.client.from('employee_directory').select('*');
    expect(error).toBeNull();
    const rows = (data ?? []) as Array<Record<string, unknown>>;
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.some((row) => row.user_id === associate.userId)).toBe(true);

    const exposedColumns = REMOVED_DIRECTORY_COLUMNS.filter((column) =>
      rows.some((row) => column in row)
    );
    expect(exposedColumns).toEqual([]);
    expect(JSON.stringify(rows).includes(PAYMENT_MARKER)).toBe(false);
  });

  it('rejects an explicit request for a payment column', async () => {
    const { data, error } = await employee.client
      .from('employee_directory')
      .select('user_id, payment_account_number')
      .eq('user_id', associate.userId);
    expect(data).toBeNull();
    expect(error).not.toBeNull();
  });

  it('keeps the full directory readable for admins', async () => {
    const { data, error } = await admin.client.from('employee_directory').select('user_id');
    expect(error).toBeNull();
    expect((data ?? []).length).toBeGreaterThan(2);
  });
});

describe('payment details on public.employees', () => {
  it("hides another person's payment fields from an employee", async () => {
    const { data, error } = await employee.client
      .from('employees')
      .select(PAYMENT_COLUMNS.join(', '))
      .eq('user_id', associate.userId);
    expect(error).toBeNull();
    expect(data ?? []).toEqual([]);
  });

  it("hides an employee's payment fields from an associate", async () => {
    const { data, error } = await associate.client
      .from('employees')
      .select(PAYMENT_COLUMNS.join(', '))
      .eq('user_id', employee.userId);
    expect(error).toBeNull();
    expect(data ?? []).toEqual([]);
  });

  it('lets an employee read their own payment fields', async () => {
    const { data, error } = await employee.client
      .from('employees')
      .select('payment_account_number')
      .eq('user_id', employee.userId)
      .single();
    expect(error).toBeNull();
    expect(data?.payment_account_number === OWN_PAYMENT_MARKER).toBe(true);
  });

  it("lets an admin read another person's payment fields", async () => {
    const { data, error } = await admin.client
      .from('employees')
      .select('payment_account_number')
      .eq('user_id', associate.userId)
      .single();
    expect(error).toBeNull();
    expect(data?.payment_account_number === PAYMENT_MARKER).toBe(true);
  });
});

describe('other owner-rights views', () => {
  it('leaves anon and PUBLIC no effective privilege on any hardened view', async () => {
    const { out } = await sql.run(
      `SELECT count(*)
         FROM unnest(ARRAY[${HARDENED_VIEWS.map((view) => `'public.${view}'`).join(', ')}]) AS v(name)
        CROSS JOIN unnest(ARRAY['public', 'anon']) AS r(role)
        CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p(privilege)
        WHERE has_table_privilege(r.role, v.name, p.privilege);`
    );
    expect(out).toBe('0');
  });

  it.each(HARDENED_VIEWS)('denies anonymous clients on %s', async (view) => {
    const { data, error } = await anonClient().from(view).select('*').limit(1);
    expect(data).toBeNull();
    expect(error?.code).toBe('42501');
  });

  it('runs every hardened view with the caller’s rights', async () => {
    const { out } = await sql.run(
      `SELECT string_agg(c.relname, ',' ORDER BY c.relname)
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname IN (${HARDENED_VIEWS.map((view) => `'${view}'`).join(', ')})
          AND 'security_invoker=true' = ANY (coalesce(c.reloptions, '{}'));`
    );
    expect(out).toBe(HARDENED_VIEWS.join(','));
  });
});

describe('admin directory routes on the real stack', () => {
  it('gives an admin the payment details on the detail route', async () => {
    state.client = admin.client;
    const response = await getDirectoryEntry(
      new NextRequest(`http://localhost/api/directory/${associate.userId}`),
      { params: Promise.resolve({ userId: associate.userId }) }
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Record<string, unknown> };
    expect(body.data.payment_account_number === PAYMENT_MARKER).toBe(true);
    expect(body.data.pending_changes_count).toBe(0);
  });

  it('keeps the admin list route working with HR fields from the base tables', async () => {
    state.client = admin.client;
    const response = await listDirectory(
      new NextRequest(
        `http://localhost/api/directory?user_ids=${associate.userId},${employee.userId}`
      )
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Array<Record<string, unknown>> };
    expect(body.data.map((row) => row.user_id).sort()).toEqual(
      [associate.userId, employee.userId].sort()
    );
    for (const row of body.data) {
      expect(row).toHaveProperty('contact_number');
      expect(row).toHaveProperty('pending_changes_count');
      expect('payment_account_number' in row).toBe(false);
    }
  });

  it('refuses the detail route to a non-admin', async () => {
    state.client = employee.client;
    const response = await getDirectoryEntry(
      new NextRequest(`http://localhost/api/directory/${associate.userId}`),
      { params: Promise.resolve({ userId: associate.userId }) }
    );
    expect(response.status).toBe(403);
  });
});

/**
 * The view's caller gate: browser roles see rows only as a non-deleted workforce user. Server
 * roles are not gated: service_role directly, and SECURITY DEFINER functions, where current_user
 * is the function owner. Fixture accounts are created here and deleted afterwards; SQL fixtures
 * live in transactions that are always rolled back (the local stack is shared).
 */
describe('employee_directory caller gate', () => {
  const password = `rls-${randomUUID()}`;
  const createdUserIds: Array<string> = [];
  let reviewerClient: Awaited<ReturnType<typeof signInAs>>['client'];
  let reviewerId: string;
  let deletedWorkerClient: Awaited<ReturnType<typeof signInAs>>['client'];

  async function createAccount(label: string) {
    const email = `rls-directory-${label}-${randomUUID().slice(0, 8)}@example.com`;
    const { data, error } = await service.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    if (error || !data.user) throw error ?? new Error('createUser returned no user');
    createdUserIds.push(data.user.id);
    return { id: data.user.id, email };
  }

  async function signIn(email: string) {
    const client = anonClient();
    const { error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw error;
    return client;
  }

  async function directoryCount(client: typeof reviewerClient) {
    const { count, error } = await client
      .from('employee_directory')
      .select('user_id', { count: 'exact', head: true });
    expect(error).toBeNull();
    return count ?? 0;
  }

  async function postgresDirectoryCount() {
    const { out } = await sql.run('SELECT count(*) FROM public.employee_directory;');
    return Number(out);
  }

  /** Runs statements in a transaction that is always rolled back; returns the last output line. */
  async function inRolledBackTransaction(statements: string) {
    try {
      const { out } = await sql.run(`BEGIN;\n${statements}\nROLLBACK;`);
      return out.split('\n').pop() ?? '';
    } catch (error) {
      await sql.run('ROLLBACK;');
      throw error;
    }
  }

  beforeAll(async () => {
    const reviewer = await createAccount('reviewer');
    reviewerId = reviewer.id;
    const { error: reviewerError } = await service
      .from('users')
      .update({
        role: 'reviewer',
        account_kind: 'reviewer',
        sponsor_user_id: admin.userId,
        account_purpose: 'RLS directory gate test',
        access_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      })
      .eq('id', reviewer.id);
    if (reviewerError) throw reviewerError;
    reviewerClient = await signIn(reviewer.email);

    const deletedWorker = await createAccount('deleted');
    deletedWorkerClient = await signIn(deletedWorker.email);
    const { error: deletedError } = await service
      .from('users')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', deletedWorker.id);
    if (deletedError) throw deletedError;
  });

  afterAll(async () => {
    for (const id of createdUserIds) await service.auth.admin.deleteUser(id);
  });

  it('shows a workforce employee the whole directory', async () => {
    const total = await postgresDirectoryCount();
    expect(total).toBeGreaterThan(2);
    expect(await directoryCount(employee.client)).toBe(total);
  });

  it('shows a reviewer account nothing', async () => {
    expect(await directoryCount(reviewerClient)).toBe(0);
  });

  it('shows a soft-deleted workforce account nothing', async () => {
    expect(await directoryCount(deletedWorkerClient)).toBe(0);
  });

  it('shows service_role the whole directory', async () => {
    expect(await directoryCount(service)).toBe(await postgresDirectoryCount());
  });

  it('sees the caller in an owner-rights view and the owner in a SECURITY DEFINER function', async () => {
    const claims = JSON.stringify({ sub: reviewerId, role: 'authenticated' });
    const out = await inRolledBackTransaction(`
      CREATE VIEW public.zz_directory_gate_probe_view AS SELECT current_user::text AS who;
      GRANT SELECT ON public.zz_directory_gate_probe_view TO authenticated;
      CREATE FUNCTION public.zz_directory_gate_probe_fn() RETURNS text
        LANGUAGE sql SECURITY DEFINER SET search_path = public
        AS $$ SELECT current_user::text || ':' || (SELECT count(*) FROM public.employee_directory)::text $$;
      GRANT EXECUTE ON FUNCTION public.zz_directory_gate_probe_fn() TO authenticated;
      SET LOCAL ROLE authenticated;
      SELECT set_config('request.jwt.claims', '${claims}', true);
      SELECT (SELECT who FROM public.zz_directory_gate_probe_view)
        || '|' || (SELECT count(*) FROM public.employee_directory)::text
        || '|' || public.zz_directory_gate_probe_fn();`);
    const [viewUser, directRows, definer] = out.split('|');
    expect(viewUser).toBe('authenticated');
    expect(directRows).toBe('0');
    const [definerUser, definerRows] = definer.split(':');
    expect(definerUser).toBe('postgres');
    expect(Number(definerRows)).toBeGreaterThan(0);
  });

  it.each([
    ['service_role', () => JSON.stringify({ role: 'service_role' }), 'service_role'],
    [
      'an admin',
      () => JSON.stringify({ sub: admin.userId, role: 'authenticated' }),
      'authenticated',
    ],
  ])(
    'still resolves directory names in both intern digests for %s',
    async (_label, claims, role) => {
      const internshipId = randomUUID();
      const logDate = '2026-12-01';
      const out = await inRolledBackTransaction(`
      INSERT INTO public.internships (id, employee_id, start_date, end_date, department, status, supervisor_id)
        SELECT '${internshipId}', e.id, DATE '2026-11-01', DATE '2027-02-01', 'Operations', 'active', '${admin.userId}'
        FROM public.employees e WHERE e.user_id = '${associate.userId}' AND e.deleted_at IS NULL;
      INSERT INTO public.intern_daily_logs (internship_id, log_date, hours_worked, tasks_completed, status)
        VALUES ('${internshipId}', DATE '${logDate}', 8, 'fictional fixture task', 'submitted');
      INSERT INTO public.projects (name, lead_user_id, start_date, target_end_date, status)
        VALUES ('fictional fixture project', '${associate.userId}', DATE '2026-11-01', DATE '2027-02-01', 'active');
      SET LOCAL ROLE ${role};
      SELECT set_config('request.jwt.claims', '${claims()}', true);
      SELECT
        (SELECT count(*) FROM public.get_intern_eod_digest_source(DATE '${logDate}') d
          WHERE d.internship_id = '${internshipId}' AND d.intern_user_id = '${associate.userId}'
            AND d.intern_name <> 'Unnamed Associate' AND d.supervisor_user_id = '${admin.userId}'
            AND d.supervisor_name IS NOT NULL)::text
        || '|' ||
        (SELECT count(*) FROM public.get_intern_weekly_projects_digest(NULL) w
          WHERE w.internship_id = '${internshipId}' AND w.intern_name <> 'Unnamed Associate')::text;`);
      const [eodRows, weeklyRows] = out.split('|').map(Number);
      expect(eodRows).toBe(1);
      expect(weeklyRows).toBeGreaterThan(0);
    }
  );
});
