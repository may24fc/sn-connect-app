export function normalizeDisplayText(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function buildDisplayName(...parts: Array<string | null | undefined>): string {
  return parts
    .map((part) => normalizeDisplayText(part))
    .filter(Boolean)
    .join(' ');
}

export const PREFERRED_NAME_MAX_LENGTH = 60;

/**
 * Name for casual references: the preferred first name (e.g. "LJ") replaces the legal first
 * name and the middle name is omitted. Legal documents must keep using first/last name directly.
 */
export function buildPreferredDisplayName(
  preferredName: string | null | undefined,
  firstName: string | null | undefined,
  lastName: string | null | undefined
): string {
  return buildDisplayName(normalizeDisplayText(preferredName) || firstName, lastName);
}

/** Preferred first name when set, else the legal first name. */
export function resolvePreferredFirstName(
  preferredName: string | null | undefined,
  firstName: string | null | undefined
): string | null {
  return normalizeDisplayText(preferredName) || normalizeDisplayText(firstName) || null;
}

interface ResolveUserDisplayNameOptions {
  employeePreferredName?: string | null;
  employeeFirstName?: string | null;
  employeeMiddleName?: string | null;
  employeeLastName?: string | null;
  /** `user_metadata.preferred_full_name`, kept in sync when a preferred name is saved. */
  metadataPreferredFullName?: string | null;
  metadataFullName?: string | null;
  metadataName?: string | null;
  metadataFirstName?: string | null;
  metadataMiddleName?: string | null;
  metadataLastName?: string | null;
  onboardingFirstName?: string | null;
  onboardingMiddleName?: string | null;
  onboardingLastName?: string | null;
  fallbackEmail?: string | null;
  fallbackLabel?: string;
}

export function resolveUserDisplayName(options: ResolveUserDisplayNameOptions): string {
  const fallbackLabel = normalizeDisplayText(options.fallbackLabel) || 'User';
  const preferredName = normalizeDisplayText(options.employeePreferredName);

  return (
    (preferredName
      ? buildDisplayName(
          preferredName,
          options.employeeLastName || options.onboardingLastName || options.metadataLastName
        )
      : '') ||
    normalizeDisplayText(options.metadataPreferredFullName) ||
    normalizeDisplayText(options.metadataFullName) ||
    normalizeDisplayText(options.metadataName) ||
    buildDisplayName(
      options.employeeFirstName,
      options.employeeMiddleName,
      options.employeeLastName
    ) ||
    buildDisplayName(
      options.metadataFirstName,
      options.metadataMiddleName,
      options.metadataLastName
    ) ||
    buildDisplayName(
      options.onboardingFirstName,
      options.onboardingMiddleName,
      options.onboardingLastName
    ) ||
    normalizeDisplayText(options.fallbackEmail) ||
    fallbackLabel
  );
}

export function getDisplayNameInitials(name: string | null | undefined, fallback = 'U'): string {
  const normalizedName = normalizeDisplayText(name);

  if (!normalizedName) {
    return fallback;
  }

  const initials = normalizedName
    .split(/\s+/)
    .map((part) => part[0] ?? '')
    .join('')
    .toUpperCase()
    .slice(0, 2);

  return initials || fallback;
}
