import { createHash } from 'node:crypto';
import {
  type AccessDraft,
  EMPTY_ACCESS_VERSION,
  diffAccess,
  isDraftDirty,
  legacyEmptyScopes,
  matchesPersonFilter,
  orderedScopeIds,
  saveBlockReason,
  scopeSummary,
  selectAllState,
  setAllScopes,
  setScopeFlag,
  toEffectiveDraft,
  toggleScope,
} from '@/components/access/access-manager-model';
import { describe, expect, it } from 'vitest';

const FLAGS = ['canSubmit', 'canViewOverview'];
const META = { id: 'meta', label: 'Meta Ads' };
const GOOGLE = { id: 'google', label: 'Google Ads' };
const TIKTOK = { id: 'tiktok', label: 'TikTok Ads' };
const SCOPES = [META, GOOGLE, TIKTOK];
const SCOPE_IDS = SCOPES.map((scope) => scope.id);
const NOUN = { singular: 'platform', plural: 'platforms' };

const flags = (canSubmit: boolean, canViewOverview: boolean) => ({ canSubmit, canViewOverview });

function reason(loaded: AccessDraft, draft: AccessDraft, isNewPerson = false) {
  return saveBlockReason({
    loaded,
    draft,
    flagKeys: FLAGS,
    scopes: SCOPES,
    noun: NOUN,
    isNewPerson,
  });
}

describe('EMPTY_ACCESS_VERSION', () => {
  it('is md5 of the empty string, the version of a person with no grants', () => {
    expect(EMPTY_ACCESS_VERSION).toBe(createHash('md5').update('').digest('hex'));
    expect(EMPTY_ACCESS_VERSION).toBe('d41d8cd98f00b204e9800998ecf8427e');
  });
});

describe('toEffectiveDraft', () => {
  it('ORs the flags of duplicate entries for one scope', () => {
    const draft = toEffectiveDraft(
      [
        { scopeId: 'meta', flags: flags(true, false) },
        { scopeId: 'meta', flags: flags(false, true) },
        { scopeId: 'meta', flags: flags(false, false) },
      ],
      SCOPE_IDS,
      FLAGS
    );
    expect(draft).toEqual({ meta: flags(true, true) });
  });

  it('keeps a mixed-flags scope as loaded and omits scopes that were not granted', () => {
    const draft = toEffectiveDraft(
      [{ scopeId: 'meta', flags: flags(true, false) }],
      SCOPE_IDS,
      FLAGS
    );
    expect(draft).toEqual({ meta: flags(true, false) });
    expect(draft).not.toHaveProperty('google');
  });

  it('leaves out grants on inactive scopes, so they are never shown or sent', () => {
    const draft = toEffectiveDraft(
      [
        { scopeId: 'retired', flags: flags(true, true) },
        { scopeId: 'meta', flags: flags(true, true) },
      ],
      SCOPE_IDS,
      FLAGS
    );
    expect(Object.keys(draft)).toEqual(['meta']);
  });

  it('treats a grant with missing flags as every flag off', () => {
    expect(toEffectiveDraft([{ scopeId: 'meta' }], SCOPE_IDS, FLAGS)).toEqual({
      meta: flags(false, false),
    });
  });
});

describe('toggleScope', () => {
  const loaded: AccessDraft = { meta: flags(true, false), google: flags(false, true) };

  it('re-ticking a loaded scope restores its LOADED flags, never widening them', () => {
    const unticked = toggleScope(loaded, 'meta', false, loaded, FLAGS);
    expect(unticked).not.toHaveProperty('meta');
    const reticked = toggleScope(unticked, 'meta', true, loaded, FLAGS);
    expect(reticked.meta).toEqual(flags(true, false));
    expect(isDraftDirty(loaded, reticked, FLAGS)).toBe(false);
  });

  it('re-ticking a loaded both-off scope restores both-off, not both-on', () => {
    const legacy: AccessDraft = { meta: flags(false, false) };
    const reticked = toggleScope(
      toggleScope(legacy, 'meta', false, legacy, FLAGS),
      'meta',
      true,
      legacy,
      FLAGS
    );
    expect(reticked.meta).toEqual(flags(false, false));
  });

  it('a never-loaded scope defaults to every flag on', () => {
    const next = toggleScope(loaded, 'tiktok', true, loaded, FLAGS);
    expect(next.tiktok).toEqual(flags(true, true));
  });

  it('keeps the edited flags of a still-ticked scope when ticked again', () => {
    const edited = setScopeFlag(loaded, 'meta', 'canViewOverview', true);
    expect(toggleScope(edited, 'meta', true, loaded, FLAGS)).toBe(edited);
  });

  it('does not mutate its input and returns the same object for a no-op untick', () => {
    const snapshot = structuredClone(loaded);
    toggleScope(loaded, 'meta', false, loaded, FLAGS);
    expect(loaded).toEqual(snapshot);
    expect(toggleScope(loaded, 'tiktok', false, loaded, FLAGS)).toBe(loaded);
  });
});

describe('setAllScopes and selectAllState', () => {
  const loaded: AccessDraft = { meta: flags(true, false) };

  it('Select all ticks every scope, keeping an existing scope flags and defaulting the rest', () => {
    const all = setAllScopes(loaded, SCOPE_IDS, true, loaded, FLAGS);
    expect(all).toEqual({
      meta: flags(true, false),
      google: flags(true, true),
      tiktok: flags(true, true),
    });
  });

  it('Select all restores a loaded scope that was unticked to its loaded flags', () => {
    const all = setAllScopes({}, SCOPE_IDS, true, loaded, FLAGS);
    expect(all.meta).toEqual(flags(true, false));
  });

  it('clearing all gives an empty draft', () => {
    expect(setAllScopes({ meta: flags(true, true) }, SCOPE_IDS, false, loaded, FLAGS)).toEqual({});
  });

  it('reports unchecked, indeterminate and checked', () => {
    expect(selectAllState({}, SCOPE_IDS)).toBe(false);
    expect(selectAllState({ meta: flags(true, true) }, SCOPE_IDS)).toBe('indeterminate');
    expect(selectAllState(setAllScopes({}, SCOPE_IDS, true, {}, FLAGS), SCOPE_IDS)).toBe(true);
  });
});

describe('diffAccess and isDraftDirty', () => {
  const loaded: AccessDraft = { meta: flags(true, true), google: flags(true, false) };

  it('is clean when the draft equals what was loaded, whatever the key order', () => {
    const same: AccessDraft = { google: flags(true, false), meta: flags(true, true) };
    expect(diffAccess(loaded, same, FLAGS)).toEqual({ added: [], removed: [], changed: [] });
    expect(isDraftDirty(loaded, same, FLAGS)).toBe(false);
  });

  it('reports added, removed and changed scopes separately', () => {
    const draft: AccessDraft = { meta: flags(true, false), tiktok: flags(true, true) };
    expect(diffAccess(loaded, draft, FLAGS)).toEqual({
      added: ['tiktok'],
      removed: ['google'],
      changed: ['meta'],
    });
    expect(isDraftDirty(loaded, draft, FLAGS)).toBe(true);
  });

  it.each([
    ['an added scope', { ...loaded, tiktok: flags(true, true) }],
    ['a removed scope', { meta: flags(true, true) }],
    ['one flipped flag', { ...loaded, google: flags(true, true) }],
    ['everything removed', {}],
  ])('is dirty for %s', (_label, draft) => {
    expect(isDraftDirty(loaded, draft, FLAGS)).toBe(true);
  });

  it('an untick followed by a retick is not dirty (it cannot widen or narrow)', () => {
    const roundTrip = toggleScope(
      toggleScope(loaded, 'google', false, loaded, FLAGS),
      'google',
      true,
      loaded,
      FLAGS
    );
    expect(isDraftDirty(loaded, roundTrip, FLAGS)).toBe(false);
  });
});

describe('legacy both-off scopes and the save block', () => {
  const legacy: AccessDraft = { meta: flags(false, false), google: flags(true, true) };

  it('an untouched legacy both-off scope is flagged "No permissions" and does not block the save', () => {
    expect(legacyEmptyScopes(legacy, legacy, FLAGS)).toEqual(['meta']);
    expect(reason(legacy, legacy)).toBeNull();
    // Editing something else keeps it a no-op for the legacy scope.
    const edited = setScopeFlag(legacy, 'google', 'canSubmit', false);
    expect(reason(legacy, edited)).toBeNull();
    expect(legacyEmptyScopes(legacy, edited, FLAGS)).toEqual(['meta']);
  });

  it('a NEW scope with every flag off is blocked with the scope name', () => {
    const draft = setScopeFlag(
      toggleScope({}, 'meta', true, {}, FLAGS),
      'meta',
      'canSubmit',
      false
    );
    const both = setScopeFlag(draft, 'meta', 'canViewOverview', false);
    expect(reason({}, both)).toBe('Turn on at least one permission for Meta Ads, or untick it');
  });

  it('an EDITED scope turned both-off is blocked, even when it was loaded', () => {
    const loaded: AccessDraft = { meta: flags(true, false) };
    const draft = setScopeFlag(loaded, 'meta', 'canSubmit', false);
    expect(reason(loaded, draft)).toBe(
      'Turn on at least one permission for Meta Ads, or untick it'
    );
    expect(legacyEmptyScopes(loaded, draft, FLAGS)).toEqual([]);
  });

  it('a legacy scope given a permission and then turned back off is blocked only once it differs', () => {
    // Loaded both-off, edited to on, then off again: equals loaded, so a no-op again.
    const on = setScopeFlag(legacy, 'meta', 'canSubmit', true);
    expect(reason(legacy, on)).toBeNull();
    const backOff = setScopeFlag(on, 'meta', 'canSubmit', false);
    expect(reason(legacy, backOff)).toBeNull();
  });

  it('names the first offending scope in scope-list order', () => {
    const draft: AccessDraft = {
      meta: flags(true, true),
      google: flags(false, false),
      tiktok: flags(false, false),
    };
    expect(reason({ meta: flags(true, true) }, draft)).toContain('Google Ads');
  });

  it('flagless features never see a both-off block', () => {
    expect(
      saveBlockReason({
        loaded: {},
        draft: { access: {} },
        flagKeys: [],
        scopes: [{ id: 'access', label: 'Access' }],
        noun: NOUN,
        isNewPerson: false,
      })
    ).toBeNull();
  });
});

describe('saving an empty set', () => {
  it('a new person with nothing picked is blocked with "Pick at least one platform"', () => {
    expect(reason({}, {}, true)).toBe('Pick at least one platform');
  });

  it('an existing person who unticks everything is valid: it becomes a "remove all"', () => {
    const loaded: AccessDraft = { meta: flags(true, true), google: flags(true, false) };
    const cleared = setAllScopes(loaded, SCOPE_IDS, false, loaded, FLAGS);
    expect(cleared).toEqual({});
    expect(reason(loaded, cleared)).toBeNull();
    expect(isDraftDirty(loaded, cleared, FLAGS)).toBe(true);
    expect(diffAccess(loaded, cleared, FLAGS).removed.sort()).toEqual(['google', 'meta']);
    expect(orderedScopeIds(cleared, SCOPES)).toEqual([]);
  });
});

describe('orderedScopeIds, scopeSummary and matchesPersonFilter', () => {
  it('orders the payload by the scope list, not by tick order', () => {
    const draft: AccessDraft = { tiktok: flags(true, true), meta: flags(true, true) };
    expect(orderedScopeIds(draft, SCOPES)).toEqual(['meta', 'tiktok']);
  });

  it('summarises by name up to two, then by count', () => {
    expect(scopeSummary({}, SCOPES, NOUN)).toBe('No platforms');
    expect(scopeSummary({ meta: flags(true, true) }, SCOPES, NOUN)).toBe('Meta Ads');
    expect(scopeSummary({ meta: flags(true, true), google: flags(true, true) }, SCOPES, NOUN)).toBe(
      'Meta Ads, Google Ads'
    );
    expect(
      scopeSummary(
        { meta: flags(true, true), google: flags(true, true), tiktok: flags(true, true) },
        SCOPES,
        NOUN
      )
    ).toBe('3 of 3 platforms');
  });

  it('filters across name, email, position and department, ignoring case and blanks', () => {
    const alex = {
      fullName: 'Alex Rivera',
      email: 'alex.rivera@example.com',
      position: 'Paid Media Lead',
      departmentName: 'Marketing',
    };
    expect(matchesPersonFilter(alex, '')).toBe(true);
    expect(matchesPersonFilter(alex, '   ')).toBe(true);
    expect(matchesPersonFilter(alex, 'ALEX')).toBe(true);
    expect(matchesPersonFilter(alex, 'rivera@')).toBe(true);
    expect(matchesPersonFilter(alex, 'paid media')).toBe(true);
    expect(matchesPersonFilter(alex, 'marketing')).toBe(true);
    expect(matchesPersonFilter(alex, 'finance')).toBe(false);
    expect(matchesPersonFilter({ fullName: 'Sam Lee', email: null, position: null }, 'x')).toBe(
      false
    );
  });
});
