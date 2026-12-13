// @vitest-environment node
import {
  MAX_CONTACT_SCAN_CHARS,
  extractApplicantContactInfoFromResumeText,
  findFirstEmail,
} from '@/lib/ats/resume-contact';
import { describe, expect, it } from 'vitest';

describe('findFirstEmail', () => {
  it('finds the first address with the same shape as before', () => {
    expect(findFirstEmail('Contact: Casey.Moss+cv@harbour-street.co.test, or x@y.org')).toBe(
      'Casey.Moss+cv@harbour-street.co.test'
    );
    expect(findFirstEmail('mail me at jo_vale@aurora-cafe.test.')).toBe('jo_vale@aurora-cafe.test');
  });

  it('needs a dotted domain and a local part', () => {
    expect(findFirstEmail('@aurora-cafe.test')).toBeNull();
    expect(findFirstEmail('jo@localhost and later jo@aurora-cafe.test')).toBe(
      'jo@aurora-cafe.test'
    );
    expect(findFirstEmail('jo@aurora..cafe')).toBeNull();
  });

  it('skips candidates over the local-part and domain length limits', () => {
    expect(findFirstEmail(`${'a'.repeat(65)}@aurora-cafe.test`)).toBeNull();
    expect(findFirstEmail(`jo@${'b'.repeat(251)}.test`)).toBeNull(); // 256 characters
    expect(findFirstEmail(`jo@${'b'.repeat(250)}.test`)).toBe(`jo@${'b'.repeat(250)}.test`);
    expect(findFirstEmail(`${'a'.repeat(64)}@aurora-cafe.test`)).toBe(
      `${'a'.repeat(64)}@aurora-cafe.test`
    );
  });
});

describe('extractApplicantContactInfoFromResumeText', () => {
  it('reads the name and email from the top of the text', () => {
    expect(
      extractApplicantContactInfoFromResumeText(
        'Jordan Vale\nShift lead\njordan.vale@aurora-cafe.test\n'
      )
    ).toEqual({ full_name: 'Jordan Vale', email: 'jordan.vale@aurora-cafe.test' });
  });

  it('ignores example and placeholder addresses', () => {
    expect(extractApplicantContactInfoFromResumeText('x\nreal@example.com').email).toBeUndefined();
  });

  it(`reads only the first ${MAX_CONTACT_SCAN_CHARS} characters`, () => {
    const text = `${' '.repeat(MAX_CONTACT_SCAN_CHARS)}late@aurora-cafe.test`;
    expect(extractApplicantContactInfoFromResumeText(text).email).toBeUndefined();
  });

  it.each([
    // The cutoff falls inside the domain, inside the top-level label, and right after the @.
    ['jordan.vale@aur', 'ora-cafe.test'],
    ['jordan.vale@aurora-cafe.te', 'st'],
    ['jordan.vale@', 'aurora-cafe.test'],
  ])('never saves an address cut by the scan limit (%s|%s)', (before, after) => {
    const text = `${' '.repeat(MAX_CONTACT_SCAN_CHARS - before.length)}${before}${after} more`;
    expect(text.indexOf('@')).toBeLessThan(MAX_CONTACT_SCAN_CHARS);
    expect(extractApplicantContactInfoFromResumeText(text).email).toBe(
      'jordan.vale@aurora-cafe.test'
    );
  });

  it('does not pick up an address whose @ is past the scan limit', () => {
    const text = `${' '.repeat(MAX_CONTACT_SCAN_CHARS - 6)}jordan@aurora-cafe.test`;
    expect(extractApplicantContactInfoFromResumeText(text).email).toBeUndefined();
  });

  it.each([
    ['one run with no @', 'a'.repeat(2_000_000)],
    [
      'a long local run, @, then a long domain without a dot',
      `${'a'.repeat(1_000_000)}@${'a'.repeat(999_999)}`,
    ],
    ['many short candidates without a dotted domain', 'ab@cd '.repeat(333_333)],
  ])('stays linear on 2,000,000 characters: %s', (_label, text) => {
    const startedAt = performance.now();
    extractApplicantContactInfoFromResumeText(text);
    expect(performance.now() - startedAt).toBeLessThan(100);
  });
});
