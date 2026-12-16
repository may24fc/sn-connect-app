/**
 * Department rules for access grants. Department names are free data (they live in the
 * database, not in code), so each rule is a case-insensitive substring match on the
 * directory's department name.
 */

/** A missing department (SQL NULL) becomes '', which contains no keyword. */
function normalizedDepartment(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

/**
 * Who may be given Revenue Forecast access: employees and associates whose department is
 * Marketing or Finance ("Digital Marketing" and "Marketing & Sales" qualify). The grant
 * route enforces it on the server and the access picker applies the same function, so the
 * two cannot drift.
 */
export function isMarketingOrFinanceDepartment(value: string | null | undefined): boolean {
  const normalized = normalizedDepartment(value);
  return normalized.includes('marketing') || normalized.includes('finance');
}

/**
 * The CRM access department rule, mirroring SQL `public.crm_department_is_marketing(text)`
 * (migration 20261216210000; owner decision 2026-12-16): the trimmed name contains
 * "marketing", case-insensitive; NULL is false. Only the access picker uses it, to
 * pre-filter candidates; the `crm_access_grants_require_eligible` trigger is the authority.
 */
export function isCrmMarketingDepartment(value: string | null | undefined): boolean {
  return normalizedDepartment(value).includes('marketing');
}
