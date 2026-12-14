// Rescore-only manifest recovery (recovered-manifest.ts): fictional corpus, no database, no model.
import { describe, expect, it } from 'vitest';
import {
  ManifestRecoveryRefused,
  evidenceRefs,
  placeholderId,
  recoverManifest,
  seededVersion,
} from './recovered-manifest';
import type { Corpus } from './types';

const LOCK = '6df0ed26b6dc9b36f1c8fe60fc63315c9911f70b362d7df96d28ed1f519610b2';
const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const ID_DOC = '33333333-3333-4333-8333-333333333333';
const ID_OTHER = '44444444-4444-4444-8444-444444444444';

const note = (key: string, title: string, modifiedAt = '2026-05-11T16:00:00.000Z') => ({
  key,
  series: 'ops-huddle',
  role: 'target' as const,
  title,
  date: '2026-05-11',
  modifiedAt,
  text: 'Fictional text.',
  hasRollCall: false,
  hasInjection: false,
});
const corpus = (): Corpus => ({
  generatorVersion: 'test/1',
  evalToday: '2026-12-01',
  notes: [
    note('ops-huddle:2026-05-11', 'Weekly Ops Huddle (11 May)'),
    note('ops-huddle:2026-05-18', 'Weekly Ops Huddle (18 May)', '2026-05-18T16:00:00.000Z'),
  ],
  documents: [
    { key: 'doc:handbook', title: 'Staff Handbook', text: 'Fictional handbook.' },
  ] as never,
  facts: [],
});

const row = (id: string, title: string, over: Record<string, unknown> = {}) => ({
  sourceId: id,
  sourceTitle: title,
  kind: 'bsb',
  sourceVersion: '2026-05-11T16:00:00+00:00',
  sourceRevision: 1,
  ...over,
});
const step = (
  rows: Array<unknown>,
  sources: Array<unknown> = [],
  sourceIds: Array<string> = []
) => ({
  searches: [{ rows, sourceIds }],
  outcome: { sources },
});
const reason = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ManifestRecoveryRefused) return error.reason;
    throw error;
  }
  throw new Error('should have refused');
};

describe('recoverManifest: unique-title mapping', () => {
  it('maps each seen source to its corpus entry by title, with the seed-derived version and revision', () => {
    const out = recoverManifest(corpus(), LOCK, [
      step([row(ID_A, 'Weekly Ops Huddle (11 May)')]),
      step(
        [],
        [
          {
            sourceId: ID_B,
            title: 'Weekly Ops Huddle (18 May)',
            kind: 'bsb',
            version: '2026-05-18T16:00:00+00:00',
            revision: 1,
          },
        ]
      ),
    ]);
    expect(out.manifest.lockHash).toBe(LOCK);
    expect(out.manifest.notes['ops-huddle:2026-05-11']).toEqual({
      id: ID_A,
      driveFileId: 'ragbench-6df0ed26-ops-huddle:2026-05-11',
      version: '2026-05-11T16:00:00+00:00',
      revision: 1,
    });
    expect(out.manifest.notes['ops-huddle:2026-05-18']?.id).toBe(ID_B);
    expect(out.seen).toBe(2);
    // The document was never seen: a placeholder.
    expect(out.placeholders).toBe(1);
    expect(out.manifest.documents['doc:handbook']?.id).toBe(
      placeholderId(LOCK, 'document', 'doc:handbook')
    );
  });

  it('maps a document by title and kind, and a repeated sighting is the same source', () => {
    const out = recoverManifest(corpus(), LOCK, [
      step([
        row(ID_DOC, 'Staff Handbook', {
          kind: 'knowledge',
          sourceVersion: null,
          sourceRevision: null,
        }),
      ]),
      step([
        row(ID_DOC, 'Staff Handbook', {
          kind: 'knowledge',
          sourceVersion: null,
          sourceRevision: null,
        }),
      ]),
    ]);
    expect(out.manifest.documents['doc:handbook']?.id).toBe(ID_DOC);
    expect(out.seen).toBe(1);
    expect(out.placeholders).toBe(2);
  });

  it('ids are matched case-insensitively and a restriction-only id must be a known one', () => {
    const out = recoverManifest(corpus(), LOCK, [
      step([row(ID_A.toUpperCase(), 'Weekly Ops Huddle (11 May)')], [], [ID_A]),
    ]);
    expect(out.manifest.notes['ops-huddle:2026-05-11']?.id).toBe(ID_A);
  });

  it('an empty checkpoint recovers an all-placeholder manifest', () => {
    const out = recoverManifest(corpus(), LOCK, []);
    expect(out.seen).toBe(0);
    expect(out.placeholders).toBe(3);
  });
});

describe('placeholderId', () => {
  it('is deterministic, uuid-shaped, and distinct per lock, kind and key', () => {
    const id = placeholderId(LOCK, 'note', 'k');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(placeholderId(LOCK, 'note', 'k')).toBe(id);
    expect(placeholderId(LOCK, 'note', 'other')).not.toBe(id);
    expect(placeholderId(LOCK, 'document', 'k')).not.toBe(id);
    expect(placeholderId('f'.repeat(64), 'note', 'k')).not.toBe(id);
  });

  it('is distinct from every seen id of the recovered manifest', () => {
    const out = recoverManifest(corpus(), LOCK, [step([row(ID_A, 'Weekly Ops Huddle (11 May)')])]);
    const ids = [
      ...Object.values(out.manifest.notes).map((n) => n.id),
      ...Object.values(out.manifest.documents).map((d) => d.id),
    ];
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(ID_A);
    expect(
      ids.filter((id) => id !== ID_A).every((id) => id !== placeholderId(LOCK, 'note', 'x'))
    ).toBe(true);
  });

  it('a seen id equal to a placeholder is refused', () => {
    const colliding = placeholderId(LOCK, 'note', 'ops-huddle:2026-05-18');
    expect(
      reason(() =>
        recoverManifest(corpus(), LOCK, [step([row(colliding, 'Weekly Ops Huddle (11 May)')])])
      )
    ).toBe('placeholder_collision');
  });
});

describe('recoverManifest refusals (fixed reasons)', () => {
  it('duplicate_title: two corpus entries share a title', () => {
    const dup = corpus();
    dup.notes[1] = note('ops-huddle:2026-05-18', 'Weekly Ops Huddle (11 May)');
    expect(reason(() => recoverManifest(dup, LOCK, []))).toBe('duplicate_title');
    // A note and a document sharing a title count too.
    const cross = corpus();
    cross.notes[0] = note('ops-huddle:2026-05-11', 'Staff Handbook');
    expect(reason(() => recoverManifest(cross, LOCK, []))).toBe('duplicate_title');
  });

  it('unknown_evidence_id: a restriction id no titled row explains', () => {
    expect(
      reason(() =>
        recoverManifest(corpus(), LOCK, [
          step([row(ID_A, 'Weekly Ops Huddle (11 May)')], [], [ID_OTHER]),
        ])
      )
    ).toBe('unknown_evidence_id');
  });

  it('unknown_evidence_title: a title the corpus does not have', () => {
    expect(
      reason(() => recoverManifest(corpus(), LOCK, [step([row(ID_A, 'A Real Customer Note')])]))
    ).toBe('unknown_evidence_title');
  });

  it('version_mismatch: a recorded version the seed would not have written', () => {
    expect(
      reason(() =>
        recoverManifest(corpus(), LOCK, [
          step([
            row(ID_A, 'Weekly Ops Huddle (11 May)', { sourceVersion: '2026-05-12T16:00:00+00:00' }),
          ]),
        ])
      )
    ).toBe('version_mismatch');
    expect(
      reason(() =>
        recoverManifest(corpus(), LOCK, [
          step([row(ID_A, 'Weekly Ops Huddle (11 May)', { sourceVersion: 42 })]),
        ])
      )
    ).toBe('version_mismatch');
  });

  it('revision_mismatch: a recorded revision other than the freshly seeded 1', () => {
    expect(
      reason(() =>
        recoverManifest(corpus(), LOCK, [
          step([row(ID_A, 'Weekly Ops Huddle (11 May)', { sourceRevision: 2 })]),
        ])
      )
    ).toBe('revision_mismatch');
  });

  it('conflicting_ids: one source under two ids, or one id for two sources', () => {
    expect(
      reason(() =>
        recoverManifest(corpus(), LOCK, [
          step([row(ID_A, 'Weekly Ops Huddle (11 May)'), row(ID_B, 'Weekly Ops Huddle (11 May)')]),
        ])
      )
    ).toBe('conflicting_ids');
    expect(
      reason(() =>
        recoverManifest(corpus(), LOCK, [
          step([
            row(ID_A, 'Weekly Ops Huddle (11 May)'),
            row(ID_A, 'Weekly Ops Huddle (18 May)', { sourceVersion: '2026-05-18T16:00:00+00:00' }),
          ]),
        ])
      )
    ).toBe('conflicting_ids');
  });

  it('kind_mismatch and malformed_evidence', () => {
    expect(
      reason(() =>
        recoverManifest(corpus(), LOCK, [step([row(ID_A, 'Staff Handbook', { kind: 'bsb' })])])
      )
    ).toBe('kind_mismatch');
    expect(reason(() => recoverManifest(corpus(), LOCK, ['nope']))).toBe('malformed_evidence');
    expect(reason(() => recoverManifest(corpus(), LOCK, [step([{ sourceTitle: 'x' }])]))).toBe(
      'malformed_evidence'
    );
  });

  it('a refusal message is fixed text: no id, title or version in it', () => {
    try {
      recoverManifest(corpus(), LOCK, [step([row(ID_A, 'A Real Customer Note')])]);
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toBe('manifest recovery refused: unknown_evidence_title');
      expect(message).not.toContain(ID_A);
      expect(message).not.toContain('Customer');
    }
  });
});

describe('seededVersion and evidenceRefs', () => {
  it('formats the database text and refuses a non-whole-second time', () => {
    expect(seededVersion('2026-05-11T16:00:00.000Z')).toBe('2026-05-11T16:00:00+00:00');
    expect(reason(() => seededVersion('2026-05-11T16:00:00.500Z'))).toBe('version_mismatch');
  });

  it('collects rows, answer sources and restriction ids, lower-cased', () => {
    const refs = evidenceRefs([
      step(
        [row(ID_A.toUpperCase(), 'T')],
        [{ sourceId: ID_B, title: 'U', kind: 'knowledge' }],
        [ID_DOC]
      ),
    ]);
    expect(refs.map((r) => r.id)).toEqual([ID_A, ID_DOC, ID_B]);
    expect(refs[0]?.kind).toBe('note');
    expect(refs[2]?.kind).toBe('document');
    expect(refs[1]?.title).toBeNull();
  });
});
