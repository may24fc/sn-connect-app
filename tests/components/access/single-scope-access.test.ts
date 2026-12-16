import {
  AccessConflictError,
  SINGLE_SCOPE_ID,
  inlineSubject,
  isDraftDirty,
  saveBlockReason,
  toEffectiveDraft,
} from '@/components/access/access-manager-model';
import {
  type SingleScopeGrantRecord,
  refreshGrantsQuery,
  saveSingleScopeAccess,
  toSingleScopeAccessData,
} from '@/components/access/single-scope-access';
import { ApiError } from '@/lib/api-error';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

const ALEX: SingleScopeGrantRecord = {
  userId: '11111111-1111-4111-8111-111111111111',
  fullName: 'Alex Rivera',
  email: 'alex.rivera@example.com',
  role: 'employee',
  position: 'Analyst',
  department: 'Marketing',
  avatarUrl: null,
};
const JORDAN: SingleScopeGrantRecord = {
  userId: '22222222-2222-4222-8222-222222222222',
  fullName: 'Jordan Blake',
  email: 'jordan.blake@example.com',
  role: 'associate',
  position: null,
  department: 'Finance',
};

describe('inlineSubject', () => {
  it('lowercases the title-style subject by default', () => {
    expect(inlineSubject('Ad spend access')).toBe('ad spend access');
  });

  it('keeps acronyms and proper nouns when the adapter passes its own wording', () => {
    expect(inlineSubject('ATS access', 'ATS access')).toBe('ATS access');
    expect(inlineSubject('AI Spending access', 'AI Spending access')).toBe('AI Spending access');
  });
});

describe('toSingleScopeAccessData', () => {
  it('lists people sorted by name, each holding the one implicit scope and no scope list', () => {
    const data = toSingleScopeAccessData([JORDAN, ALEX]);
    expect(data.scopes).toBeUndefined();
    expect(data.people.map((person) => person.fullName)).toEqual(['Alex Rivera', 'Jordan Blake']);
    expect(data.people[0]?.grants).toEqual([{ scopeId: SINGLE_SCOPE_ID }]);
    expect(data.people[0]?.version).toBeNull();
  });

  it('falls back to the email, then a generic name, and null avatar', () => {
    const data = toSingleScopeAccessData([
      { ...ALEX, fullName: null },
      { ...JORDAN, fullName: null, email: null },
    ]);
    expect(data.people.map((person) => person.fullName)).toEqual([
      'alex.rivera@example.com',
      'Unknown user',
    ]);
    expect(data.people.every((person) => person.avatarUrl === null)).toBe(true);
  });

  it('shows the position by default and the department for Revenue Forecast', () => {
    expect(toSingleScopeAccessData([ALEX]).people[0]?.position).toBe('Analyst');
    expect(toSingleScopeAccessData([ALEX], { showDepartment: true }).people[0]?.position).toBe(
      'Marketing'
    );
    expect(
      toSingleScopeAccessData([{ ...ALEX, department: null }], { showDepartment: true }).people[0]
        ?.position
    ).toBe('Analyst');
  });
});

describe('single-scope row rules', () => {
  const scopes = [{ id: SINGLE_SCOPE_ID, label: 'ATS access' }];
  const noun = { singular: 'permission', plural: 'permissions' };
  const loaded = toEffectiveDraft([{ scopeId: SINGLE_SCOPE_ID }], [SINGLE_SCOPE_ID], []);

  it('treats a listed member as clean: no Save, nothing to send', () => {
    expect(loaded).toEqual({ [SINGLE_SCOPE_ID]: {} });
    expect(isDraftDirty(loaded, loaded, [])).toBe(false);
  });

  it('lets a new person be granted straight away ("Grant access")', () => {
    const draft = { [SINGLE_SCOPE_ID]: {} };
    expect(
      saveBlockReason({ loaded: {}, draft, flagKeys: [], scopes, noun, isNewPerson: true })
    ).toBe(null);
  });

  it('treats an empty draft for a listed member as a removal, which is dirty', () => {
    expect(isDraftDirty(loaded, {}, [])).toBe(true);
  });
});

describe('saveSingleScopeAccess', () => {
  const actions = () => ({
    grant: vi.fn().mockResolvedValue(undefined),
    revoke: vi.fn().mockResolvedValue(undefined),
    reload: vi.fn().mockResolvedValue(true),
  });

  it('grants (POST) when the draft holds the scope', async () => {
    const a = actions();
    await saveSingleScopeAccess({ userId: ALEX.userId, draft: { [SINGLE_SCOPE_ID]: {} } }, a);
    expect(a.grant).toHaveBeenCalledWith(ALEX.userId);
    expect(a.revoke).not.toHaveBeenCalled();
  });

  it('revokes (DELETE) when the draft is empty', async () => {
    const a = actions();
    await saveSingleScopeAccess({ userId: ALEX.userId, draft: {} }, a);
    expect(a.revoke).toHaveBeenCalledWith(ALEX.userId);
    expect(a.grant).not.toHaveBeenCalled();
  });

  it('turns a 409 into the conflict notice and reports whether the refetch worked', async () => {
    const a = actions();
    a.grant.mockRejectedValue(new ApiError('ATS access is already granted for this user', 409));
    const refreshed = await saveSingleScopeAccess(
      { userId: ALEX.userId, draft: { [SINGLE_SCOPE_ID]: {} } },
      a
    ).catch((error: unknown) => error);
    expect(refreshed).toBeInstanceOf(AccessConflictError);
    expect((refreshed as AccessConflictError).refreshed).toBe(true);

    const b = actions();
    b.grant.mockRejectedValue(new ApiError('already granted', 409));
    b.reload.mockResolvedValue(false);
    const stale = await saveSingleScopeAccess(
      { userId: ALEX.userId, draft: { [SINGLE_SCOPE_ID]: {} } },
      b
    ).catch((error: unknown) => error);
    expect((stale as AccessConflictError).refreshed).toBe(false);
  });

  it('rethrows other errors untouched (the mutation already refetched), e.g. the 500 on revoking a missing grant', async () => {
    const a = actions();
    const failure = new ApiError('Failed to revoke ATS access grant', 500);
    a.revoke.mockRejectedValue(failure);
    await expect(saveSingleScopeAccess({ userId: ALEX.userId, draft: {} }, a)).rejects.toBe(
      failure
    );
    expect(a.reload).not.toHaveBeenCalled();
  });
});

describe('refreshGrantsQuery', () => {
  it('resolves true only when its own fetch succeeds', async () => {
    const client = new QueryClient();
    expect(await refreshGrantsQuery(client, ['grants'], async () => ({ data: [] }))).toBe(true);
    expect(
      await refreshGrantsQuery(client, ['grants'], async () => {
        throw new Error('offline');
      })
    ).toBe(false);
  });
});
