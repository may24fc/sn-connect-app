import {
  UHP_IMPORT_DEFAULT_SOURCE,
  UHP_IMPORT_MAX_ROWS,
  UHP_IMPORT_UNDO_WINDOW_MS,
  buildUhpFillBlankPatch,
  classifyUhpImportRows,
} from '@/lib/uhp-import';
import { describe, expect, it } from 'vitest';

const existing = [
  { id: 'c1', name: 'Cassandra Matthews', email: null, phone: '405536369' },
  { id: 'c2', name: 'Pat Lee', email: 'pat@example.com', phone: null },
  { id: 'c3', name: 'Sam Jones', email: null, phone: null },
];

describe('uhp import constants', () => {
  it('matches the PR1 contract', () => {
    expect(UHP_IMPORT_MAX_ROWS).toBe(50);
    expect(UHP_IMPORT_DEFAULT_SOURCE).toBe('24FC');
    expect(UHP_IMPORT_UNDO_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
  });
});

describe('classifyUhpImportRows', () => {
  it('returns one entry per row, in order, with no strength when nothing matches', () => {
    const result = classifyUhpImportRows(
      [
        { clientKey: 'a', name: 'Nobody Known' },
        { clientKey: 'b', name: 'Someone Else', email: 'else@example.com', phone: '0412 000 111' },
      ],
      existing
    );
    expect(result).toEqual([
      { clientKey: 'a', strength: null, matches: [], batchDuplicateOf: null },
      { clientKey: 'b', strength: null, matches: [], batchDuplicateOf: null },
    ]);
  });

  it('is strong when the phone matches across formatting (last 9 digits)', () => {
    const [row] = classifyUhpImportRows(
      [{ clientKey: 'a', name: 'Different Name', phone: '+61 405 536 369' }],
      existing
    );
    expect(row?.strength).toBe('strong');
    expect(row?.matches.map((m) => m.id)).toEqual(['c1']);
  });

  it('is strong when the email matches case-insensitively', () => {
    const [row] = classifyUhpImportRows(
      [{ clientKey: 'a', name: 'Different Name', email: ' PAT@Example.com ' }],
      existing
    );
    expect(row?.strength).toBe('strong');
    expect(row?.matches.map((m) => m.id)).toEqual(['c2']);
  });

  it('is name-strength when only the normalized name matches', () => {
    const [row] = classifyUhpImportRows(
      [{ clientKey: 'a', name: '  sam   JONES ', email: 'new@example.com', phone: '0499 111 222' }],
      existing
    );
    expect(row?.strength).toBe('name');
    expect(row?.matches.map((m) => m.id)).toEqual(['c3']);
  });

  it('is strong when any one match is strong even if others match by name only', () => {
    const [row] = classifyUhpImportRows(
      [{ clientKey: 'a', name: 'Sam Jones', email: 'pat@example.com' }],
      existing
    );
    expect(row?.strength).toBe('strong');
    expect(row?.matches.map((m) => m.id).sort()).toEqual(['c2', 'c3']);
  });

  it('treats a short phone as no phone key', () => {
    const [row] = classifyUhpImportRows(
      [{ clientKey: 'a', name: 'Unrelated', phone: '123456' }],
      [{ id: 'x', name: 'Other', email: null, phone: '123456' }]
    );
    expect(row?.strength).toBeNull();
    expect(row?.matches).toEqual([]);
  });

  it('caps matches at 5', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      id: `m${i}`,
      name: 'Dup Person',
      email: null,
      phone: null,
    }));
    const [row] = classifyUhpImportRows([{ clientKey: 'a', name: 'Dup Person' }], many);
    expect(row?.matches).toHaveLength(5);
    expect(row?.strength).toBe('name');
  });

  it('points batchDuplicateOf only at the first earlier row', () => {
    const result = classifyUhpImportRows(
      [
        { clientKey: 'r0', name: 'Twin One', email: 'twin@example.com' },
        { clientKey: 'r1', name: 'Unique Person' },
        { clientKey: 'r2', name: 'twin one' },
        { clientKey: 'r3', name: 'Other Name', email: 'TWIN@example.com' },
        { clientKey: 'r4', name: 'Phone Twin', phone: '0412 345 678' },
        { clientKey: 'r5', name: 'Phone Twin Two', phone: '+61 412 345 678' },
      ],
      []
    );
    expect(result.map((r) => r.batchDuplicateOf)).toEqual([null, null, 'r0', 'r0', null, 'r4']);
  });

  it('never points a row at itself or at a later row', () => {
    const result = classifyUhpImportRows(
      [
        { clientKey: 'first', name: 'Same' },
        { clientKey: 'second', name: 'Same' },
      ],
      []
    );
    expect(result[0]?.batchDuplicateOf).toBeNull();
    expect(result[1]?.batchDuplicateOf).toBe('first');
  });
});

describe('buildUhpFillBlankPatch', () => {
  it('fills blank phone and email from incoming values', () => {
    expect(
      buildUhpFillBlankPatch(
        { phone: null, email: null },
        { phone: '0412 345 678', email: 'a@example.com' }
      )
    ).toEqual({
      patch: { phone: '0412 345 678', email: 'a@example.com' },
      filledFields: ['phone', 'email'],
      keptExisting: [],
    });
  });

  it('counts whitespace-only existing values as blank', () => {
    const result = buildUhpFillBlankPatch(
      { phone: '   ', email: '\t' },
      { phone: '0412 345 678', email: 'a@example.com' }
    );
    expect(result.filledFields.sort()).toEqual(['email', 'phone']);
    expect(result.patch).toEqual({ phone: '0412 345 678', email: 'a@example.com' });
  });

  it('does not fill from a blank or whitespace incoming value', () => {
    expect(
      buildUhpFillBlankPatch({ phone: null, email: null }, { phone: '  ', email: null })
    ).toEqual({ patch: {}, filledFields: [], keptExisting: [] });
  });

  it('never overwrites a non-blank existing value and reports the differing one', () => {
    const result = buildUhpFillBlankPatch(
      { phone: '0405 536 369', email: 'old@example.com' },
      { phone: '0499 111 222', email: 'new@example.com' }
    );
    expect(result.patch).toEqual({});
    expect(result.filledFields).toEqual([]);
    expect(result.keptExisting.sort()).toEqual(['email', 'phone']);
  });

  it('reports nothing when the values are equal after normalization', () => {
    expect(
      buildUhpFillBlankPatch(
        { phone: '0405 536 369', email: 'Old@Example.com' },
        { phone: '+61 405 536 369', email: ' old@example.com ' }
      )
    ).toEqual({ patch: {}, filledFields: [], keptExisting: [] });
  });

  it('handles a mix: fills the blank field and keeps the differing one', () => {
    expect(
      buildUhpFillBlankPatch(
        { phone: null, email: 'old@example.com' },
        { phone: '0412 345 678', email: 'new@example.com' }
      )
    ).toEqual({
      patch: { phone: '0412 345 678' },
      filledFields: ['phone'],
      keptExisting: ['email'],
    });
  });

  it('ignores fields the incoming row does not carry', () => {
    expect(buildUhpFillBlankPatch({ phone: null, email: null }, {})).toEqual({
      patch: {},
      filledFields: [],
      keptExisting: [],
    });
  });
});
