import { describe, expect, it } from 'vitest';
import { isBsbRowUsable } from '@/lib/ai/rag/bsb-live';
import { NOTES, noteRow } from '../eval/unified-rag/fixtures';
import { serviceClient } from './local-supabase';
import { SqlSession } from './sql-session';

/**
 * PR3 eligibility parity: the same rows through the SQL rule (`bsb_okf_eligibility`, the body of
 * `bsb_source_is_eligible()`) and the TypeScript gate (`isBsbRowUsable` = the retrieval filters +
 * `isPublishable`). Leaves no data: the SQL rule is a pure function of its arguments, and the stored-row
 * check inserts its own rows in a transaction that is always rolled back.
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

/**
 * Stored rows (#13, round 2): the wrapper `bsb_source_is_eligible(id)` is checked over the test's
 * own rows, inserted in a transaction that is always rolled back, so the check covers the same
 * cases on any machine (including a fresh `supabase start`) and leaves nothing behind. Dates are
 * far from now so the SQL clock and the TypeScript clock can't disagree.
 */
const runId = crypto.randomUUID().slice(0, 8);
const FUTURE = '2099-01-01T00:00:00+00:00';
const PAST = '2001-01-01T00:00:00+00:00';
const storedBase = {
  title: 'Parity fixture note',
  source_modified_at: '2026-12-01T00:00:00+00:00',
  source_owner_email: 'owner@example.test',
  classification: 'internal',
  retention_rule: 'never',
  retention_until: null,
  processor: 'openai',
  acl_checked_at: '2026-01-01T00:00:00+00:00',
  decided_at: '2026-01-01T00:00:00+00:00',
  decision: 'approved',
  approval_origin: 'auto',
  import_source: 'auto',
  expires_at: null,
  revoked_at: null,
  okf: base.okf,
};

interface StoredFixture {
  name: string;
  row: Record<string, unknown>;
  expected: { sql: boolean; ts: boolean };
}

function stored(
  name: string,
  overrides: Record<string, unknown>,
  expected: boolean | { sql: boolean; ts: boolean }
): StoredFixture {
  const slug = name.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  return {
    name,
    row: { ...storedBase, drive_file_id: `parity-${runId}-${slug}`, ...overrides },
    expected: typeof expected === 'boolean' ? { sql: expected, ts: expected } : expected,
  };
}

const STORED_FIXTURES: Array<StoredFixture> = [
  stored('eligible baseline', {}, true),
  stored('draft', { decision: 'draft' }, false),
  stored('revoked decision', { decision: 'revoked', revoked_at: PAST }, false),
  stored('approved with a revocation time', { revoked_at: PAST }, false),
  stored('blank owner', { source_owner_email: '   ' }, false),
  stored('blank classification', { classification: '' }, false),
  stored('draft on another processor', { decision: 'draft', processor: 'vertex-ai' }, false),
  stored('draft with no ACL check', { decision: 'draft', acl_checked_at: null }, false),
  stored('draft with pending retention', { decision: 'draft', retention_rule: 'pending' }, false),
  stored('retention until the future', { retention_rule: 'until', retention_until: FUTURE }, true),
  stored('retention until the past', { retention_rule: 'until', retention_until: PAST }, false),
  stored('expires in the future', { expires_at: FUTURE }, true),
  stored('expired', { expires_at: PAST }, false),
  stored('owner is a no-break space', { source_owner_email: '\u00a0' }, { sql: true, ts: false }),
  stored('invalid OKF payload', { okf: { version: 'not-okf' } }, { sql: true, ts: false }),
];

const STORED_COLUMNS = Object.keys(STORED_FIXTURES[0]?.row ?? {});

/** Inserts the fixtures, reads each through the wrapper as `service_role`, then rolls back. */
async function storedRowVerdicts(
  fixtures: ReadonlyArray<StoredFixture>
): Promise<Array<{ row: Record<string, unknown>; eligible: boolean }>> {
  const json = JSON.stringify(fixtures.map((f) => f.row));
  if (json.includes('$parity$')) throw new Error('fixture text collides with the quote tag');
  const columns = STORED_COLUMNS.join(', ');
  const fileIds = fixtures.map((f) => `'${String(f.row.drive_file_id)}'`).join(', ');
  const session = SqlSession.open();
  try {
    await session.run('BEGIN;');
    await session.run(
      `INSERT INTO public.bsb_okf_sources (${columns}) SELECT ${columns} FROM json_populate_recordset(NULL::public.bsb_okf_sources, $parity$${json}$parity$);`
    );
    await session.run('SET LOCAL ROLE service_role;');
    const { out } = await session.run(
      `SELECT coalesce(jsonb_agg(jsonb_build_object('row', to_jsonb(s), 'eligible', public.bsb_source_is_eligible(s.id))), '[]'::jsonb) FROM public.bsb_okf_sources s WHERE s.drive_file_id IN (${fileIds});`
    );
    return JSON.parse(out.split('\n').pop() ?? '[]') as Array<{
      row: Record<string, unknown>;
      eligible: boolean;
    }>;
  } finally {
    try {
      await session.run('ROLLBACK;');
    } finally {
      await session.close();
    }
  }
}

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
    const results = await storedRowVerdicts(STORED_FIXTURES);
    // Sanity: the fixtures were inserted and read back (an empty loop would prove nothing).
    expect(results.length).toBe(STORED_FIXTURES.length);
    for (const fixture of STORED_FIXTURES) {
      const result = results.find((r) => r.row.drive_file_id === fixture.row.drive_file_id);
      if (!result) throw new Error(`fixture ${fixture.name} was not read back`);
      const ts = isBsbRowUsable(result.row, new Date());
      expect({ name: fixture.name, sql: result.eligible, ts }).toEqual({
        name: fixture.name,
        ...fixture.expected,
      });
      // The safe direction only: TypeScript never accepts what SQL rejects.
      if (ts) expect(result.eligible).toBe(true);
    }
  }, 60_000);
});
