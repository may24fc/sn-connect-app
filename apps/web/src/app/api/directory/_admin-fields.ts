import type { createSupabaseServerClient } from '@/lib/supabase/server';

type ServerClient = Awaited<ReturnType<typeof createSupabaseServerClient>>;

/**
 * Admin-only directory fields. `employee_directory` runs with its owner's rights so staff can see
 * colleagues, which is why it carries directory-safe columns only. The admin directory routes read
 * these from the base tables with the caller's RLS-scoped client: `employees` and
 * `profile_change_requests` allow admins (and the person themselves), nobody else.
 */
export interface EmployeeAdminFields {
  contact_number: string | null;
  date_terminated: string | null;
  termination_reason: string | null;
}

/**
 * Ids per PostgREST `in` filter. Each UUID adds 39 bytes once its comma is URL-encoded, so 45
 * keep the filter near 1.8 KB and the whole URL within a ~2 KB budget (long URLs get HTTP 414).
 */
const ID_BATCH_SIZE = 45;

function idBatches(ids: Array<string>): Array<Array<string>> {
  const unique = [...new Set(ids.filter(Boolean))];
  const batches: Array<Array<string>> = [];
  for (let start = 0; start < unique.length; start += ID_BATCH_SIZE) {
    batches.push(unique.slice(start, start + ID_BATCH_SIZE));
  }
  return batches;
}

export async function loadEmployeeAdminFields(
  supabase: ServerClient,
  employeeIds: Array<string>
): Promise<Map<string, EmployeeAdminFields>> {
  const fields = new Map<string, EmployeeAdminFields>();
  for (const batch of idBatches(employeeIds)) {
    const { data, error } = await supabase
      .from('employees')
      .select('id, phone, date_terminated, termination_reason')
      .in('id', batch);
    if (error) throw new Error('Failed to load employee admin fields');
    for (const row of data ?? []) {
      fields.set(row.id, {
        contact_number: row.phone,
        date_terminated: row.date_terminated,
        termination_reason: row.termination_reason,
      });
    }
  }
  return fields;
}

/** Pending profile change requests per employee id (ids without any map to 0 via `?? 0`). */
export async function loadPendingChangeCounts(
  supabase: ServerClient,
  employeeIds: Array<string>
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const batch of idBatches(employeeIds)) {
    const { data, error } = await supabase
      .from('profile_change_requests')
      .select('employee_id')
      .in('employee_id', batch)
      .eq('status', 'pending')
      .is('deleted_at', null);
    if (error) throw new Error('Failed to load pending change counts');
    for (const row of data ?? []) {
      if (row.employee_id) counts.set(row.employee_id, (counts.get(row.employee_id) ?? 0) + 1);
    }
  }
  return counts;
}
