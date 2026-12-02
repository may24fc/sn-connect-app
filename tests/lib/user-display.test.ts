import { describe, expect, it } from 'vitest';
import {
  buildPreferredDisplayName,
  resolveUserDisplayName,
} from '../../apps/web/src/lib/user-display';

describe('resolveUserDisplayName', () => {
  it('prefers employee names and preserves middle names', () => {
    expect(
      resolveUserDisplayName({
        employeeFirstName: 'Ceferino',
        employeeMiddleName: 'Jumao-as',
        employeeLastName: 'Velasco',
        metadataFirstName: 'Ignored',
        metadataLastName: 'Person',
      })
    ).toBe('Ceferino Jumao-as Velasco');
  });

  it('falls back to metadata names when there is no employee record', () => {
    expect(
      resolveUserDisplayName({
        metadataFirstName: 'Pat',
        metadataMiddleName: 'A.',
        metadataLastName: 'Rivera',
      })
    ).toBe('Pat A. Rivera');
  });

  it('falls back to onboarding profile names before email', () => {
    expect(
      resolveUserDisplayName({
        onboardingFirstName: 'Robin',
        onboardingMiddleName: 'M.',
        onboardingLastName: 'Santos',
        fallbackEmail: 'robin@example.com',
      })
    ).toBe('Robin M. Santos');
  });

  it('falls back to email when no name fields exist', () => {
    expect(
      resolveUserDisplayName({
        fallbackEmail: 'teammate@example.com',
        fallbackLabel: 'Team member',
      })
    ).toBe('teammate@example.com');
  });

  it('uses the fallback label when there is no usable data', () => {
    expect(resolveUserDisplayName({ fallbackLabel: 'Team member' })).toBe('Team member');
  });

  it('uses the preferred first name with the last name and drops the middle name', () => {
    expect(
      resolveUserDisplayName({
        employeePreferredName: 'LJ',
        employeeFirstName: 'Lolita',
        employeeMiddleName: 'Jane',
        employeeLastName: 'Santos',
        metadataFullName: 'Lolita Jane Santos',
      })
    ).toBe('LJ Santos');
  });

  it('prefers the synced auth-metadata preferred name over the registration full name', () => {
    expect(
      resolveUserDisplayName({
        metadataPreferredFullName: 'LJ Santos',
        metadataFullName: 'Lolita Jane Santos',
      })
    ).toBe('LJ Santos');
  });
});

describe('buildPreferredDisplayName', () => {
  it('replaces the legal first name only when a preferred name is set', () => {
    expect(buildPreferredDisplayName('LJ', 'Lolita', 'Santos')).toBe('LJ Santos');
    expect(buildPreferredDisplayName('  ', 'Lolita', 'Santos')).toBe('Lolita Santos');
    expect(buildPreferredDisplayName(null, 'Lolita', 'Santos')).toBe('Lolita Santos');
  });
});
