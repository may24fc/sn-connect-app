/**
 * Who may be given Revenue Forecast access: employees and associates whose department is
 * Marketing or Finance. Department names are free data (they live in the database, not in
 * code), so the rule is a case-insensitive substring match: "Digital Marketing" and
 * "Marketing & Sales" qualify. The grant route enforces it on the server and the access
 * picker applies the same function, so the two cannot drift.
 */
export function isMarketingOrFinanceDepartment(value: string | null | undefined): boolean {
  if (typeof value !== 'string') {
    return false;
  }

  const normalized = value.trim().toLowerCase();
  return normalized.includes('marketing') || normalized.includes('finance');
}
