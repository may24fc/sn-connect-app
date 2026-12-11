import { describe, expect, it } from 'vitest';
import { isBsbRowUsable } from '@/lib/ai/rag/bsb-live';
import { isOkfV02 } from '@/lib/bsb/okf';
import { NOTES, noteRow } from '../eval/unified-rag/fixtures';
import { serviceClient } from './local-supabase';

/**
 * PR3 eligibility parity: the same rows through the SQL rule (`bsb_okf_eligibility`, the body of
 * `bsb_source_is_eligible()`) and the TypeScript gate (`isBsbRowUsable` = the retrieval filters +
 * `isPublishable`). Read-only: the SQL rule is a pure function of its arguments, and the second
 * suite only reads existing local rows.
 *
 * Documented differences (20261211000002, section 3), all in the safe direction (SQL may accept
 * what TypeScript rejects, never the reverse; the TypeScript gate is the authority for any text
 * read): OKF validity is not checked in SQL, and JavaScript `trim()` treats some Unicode spaces
 * as blank where Postgres `\S` does not.
 */

const AT = '2026-12-11T00:00:00.000Z';
const at = new Date(AT);
const note = NOTES[0];
if (!note) throw new Error('fixture missing');
const base = noteRow(note);

interface ParityCase {
  name: string;
  row: Record<string, unknown>;
  /**
   * The pinned verdict (#13): a boolean when SQL and TypeScript must both give it, or a pair for
   * the documented divergence. Agreement alone isn't enough: both rules wrong the same way would
   * pass.
   */
  expected: boolean | { sql: boolean; ts: boolean };
}

const cases: Array<ParityCase> = [
  { name: 'eligible baseline', row: base, expected: true },
  { name: 'other tenant', row: { ...base, tenant_key: 'other-tenant' }, expected: false },
  { name: 'pending decision', row: { ...base, decision: 'pending' }, expected: false },
  { name: 'rejected decision', row: { ...base, decision: 'rejected' }, expected: false },
  { name: 'revoked', row: { ...base, revoked_at: '2026-06-10T00:00:00.000Z' }, expected: false },
  { name: 'blank owner', row: { ...base, source_owner_email: '   ' }, expected: false },
  { name: 'missing owner', row: { ...base, source_owner_email: null }, expected: false },
  { name: 'blank classification', row: { ...base, classification: '' }, expected: false },
  { name: 'missing classification', row: { ...base, classification: null }, expected: false },
  { name: 'other processor', row: { ...base, processor: 'anthropic' }, expected: false },
  { name: 'no ACL check', row: { ...base, acl_checked_at: null }, expected: false },
  {
    name: 'retention until the future',
    row: { ...base, retention_rule: 'until', retention_until: '2027-01-01T00:00:00.000Z' },
    expected: true,
  },
  {
    name: 'retention until the past',
    row: { ...base, retention_rule: 'until', retention_until: '2026-12-01T00:00:00.000Z' },
    expected: false,
  },
  {
    name: 'retention until exactly now',
    row: { ...base, retention_rule: 'until', retention_until: AT },
    expected: false,
  },
  {
    name: 'retention until with no date',
    row: { ...base, retention_rule: 'until', retention_until: null },
    expected: false,
  },
  { name: 'unknown retention rule', row: { ...base, retention_rule: 'forever' }, expected: false },
  {
    name: 'expires in the future',
    row: { ...base, expires_at: '2027-06-01T00:00:00.000Z' },
    expected: true,
  },
  { name: 'expired', row: { ...base, expires_at: '2026-12-10T23:59:59.000Z' }, expected: false },
  { name: 'expires exactly now', row: { ...base, expires_at: AT }, expected: false },
  {
    name: 'owner is a no-break space (documented divergence)',
    row: { ...base, source_owner_email: ' ' },
    expected: { sql: true, ts: false },
  },
];

async function sqlRule(row: Record<string, unknown>, pAt: string): Promise<boolean> {
  const { data, error } = await serviceClient().rpc('bsb_okf_eligibility', {
    p_tenant_key: row.tenant_key,
    p_decision: row.decision,
    p_revoked_at: row.revoked_at,
    p_source_owner_email: row.source_owner_email,
    p_classification: row.classification,
    p_processor: row.processor,
    p_acl_checked_at: row.acl_checked_at,
    p_retention_rule: row.retention_rule,
    p_retention_until: row.retention_until,
    p_expires_at: row.expires_at,
    p_at: pAt,
  });
  if (error) throw new Error(`bsb_okf_eligibility failed: ${error.code}`);
  return data === true;
}

describe('BSB eligibility parity: SQL rule vs TypeScript gate', () => {
  it.each(cases.map((c) => [c.name, c] as const))('%s', async (_name, testCase) => {
    const sql = await sqlRule(testCase.row, AT);
    const ts = isBsbRowUsable(testCase.row, at);
    const expected =
      typeof testCase.expected === 'boolean'
        ? { sql: testCase.expected, ts: testCase.expected }
        : testCase.expected;
    expect({ sql, ts }).toEqual(expected);
  });

  it('covers both outcomes', async () => {
    const results = await Promise.all(cases.map((c) => sqlRule(c.row, AT)));
    expect(results.filter(Boolean).length).toBeGreaterThanOrEqual(3);
    expect(results.filter((r) => !r).length).toBeGreaterThanOrEqual(10);
  });

  it('never has TypeScript accept a stored note that bsb_source_is_eligible() rejects', async () => {
    const admin = serviceClient();
    const { data, error } = await admin.from('bsb_okf_sources').select('*').limit(100);
    expect(error).toBeNull();
    const rows = (data ?? []) as Array<Record<string, unknown>>;
    // #13: an empty table proves nothing. Seed local notes first (read-only here): the BSB sync
    // or the PR1 index suite's fixtures.
    expect(rows.length, 'bsb_okf_sources has no local rows to compare').toBeGreaterThan(0);
    for (const row of rows) {
      const { data: eligible, error: rpcError } = await admin.rpc('bsb_source_is_eligible', {
        p_source_id: row.id,
      });
      expect(rpcError).toBeNull();
      const ts = isBsbRowUsable(row, new Date());
      if (ts) expect(eligible).toBe(true);
      // SQL may accept a row TypeScript rejects only for an invalid OKF payload or a Unicode
      // space in a required field.
      if (eligible === true && !ts) {
        const owner = String(row.source_owner_email ?? '');
        const classification = String(row.classification ?? '');
        const unicodeBlank = !owner.trim() || !classification.trim();
        expect(!isOkfV02(row.okf) || unicodeBlank).toBe(true);
      }
    }
  });
});
