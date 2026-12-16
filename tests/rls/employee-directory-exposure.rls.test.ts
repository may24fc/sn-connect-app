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

  it('grants authenticated users SELECT only, and nothing to anon or PUBLIC', async () => {
    const { out } = await sql.run(
      `SELECT string_agg(grantee || ':' || privilege_type, ',' ORDER BY grantee, privilege_type)
         FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND table_name = 'employee_directory'
          AND grantee IN ('anon', 'authenticated', 'PUBLIC');`
    );
    expect(out).toBe('authenticated:SELECT');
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
