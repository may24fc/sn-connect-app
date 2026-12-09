import { uhpClientImportCheckSchema, uhpClientImportSchema } from '@/lib/schemas/uhp.schema';
import {
  type UhpImportCommitResult,
  type UhpImportDefaults,
  type UhpImportDraftRow,
  addUhpImportCounts,
  applyUhpImportCommitResult,
  buildUhpImportCheckBody,
  buildUhpImportCommitBody,
  createConcurrencyLimiter,
  defaultUhpImportChoice,
  isEmptyUhpExtraction,
  lowConfidenceUhpFields,
  readUhpExtractionConfidence,
  readUhpImportCheckResult,
  readUhpImportCommitResult,
  readUhpImportError,
  readUhpImportUndoResult,
  reconcileUhpImportChoice,
  reconcileUhpImportTarget,
  runWithConcurrency,
  uhpImportChoiceOptions,
  uhpImportConflictMessage,
  uhpImportResultHeading,
  uhpImportRowProblem,
  uhpImportUndoMessage,
} from '@/lib/uhp-import-client';
import { describe, expect, it } from 'vitest';

const BATCH_ID = '6f1c5a0e-2b7d-4e7a-9a43-0c1f6f1b2a10';
const TARGET_ID = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const OTHER_ID = '2c5f39cb-3ab2-42e3-994a-1127e4ddb538';

const defaults: UhpImportDefaults = {
  status: 'Prospect',
  clientType: null,
  leadOwner: '',
  sourceName: '24FC',
  logInitialOutreach: true,
};

function row(overrides: Partial<UhpImportDraftRow> = {}): UhpImportDraftRow {
  return {
    clientKey: 'k1',
    name: 'Jane Doe',
    phone: '0412 345 678',
    email: 'jane@example.com',
    choice: 'create',
    targetClientId: null,
    ...overrides,
  };
}

const contact = { id: TARGET_ID, name: 'Jane Doe', email: null, phone: '0412345678' };

describe('row choices', () => {
  it('offers the §12.3 options per match, default first', () => {
    expect(uhpImportChoiceOptions(null)).toEqual(['create', 'skip']);
    const none = { strength: null, matches: [], batchDuplicateOf: null };
    expect(uhpImportChoiceOptions(none)).toEqual(['create', 'skip']);
    expect(
      uhpImportChoiceOptions({ strength: 'strong', matches: [contact], batchDuplicateOf: null })
    ).toEqual(['skip', 'update']);
    expect(
      uhpImportChoiceOptions({ strength: 'name', matches: [contact], batchDuplicateOf: null })
    ).toEqual(['skip', 'update', 'add_as_new']);
    // A repeat of an earlier batch row is Skip only, even when it also matches a client.
    expect(
      uhpImportChoiceOptions({ strength: 'strong', matches: [contact], batchDuplicateOf: 'k0' })
    ).toEqual(['skip']);
  });

  it('defaults to Create without a match and Skip with one', () => {
    expect(defaultUhpImportChoice(null)).toBe('create');
    expect(
      defaultUhpImportChoice({ strength: 'name', matches: [contact], batchDuplicateOf: null })
    ).toBe('skip');
  });

  it('keeps a touched choice that is still offered, otherwise resets to the default', () => {
    const name = { strength: 'name' as const, matches: [contact], batchDuplicateOf: null };
    const none = { strength: null, matches: [], batchDuplicateOf: null };
    expect(reconcileUhpImportChoice('add_as_new', true, name)).toBe('add_as_new');
    expect(reconcileUhpImportChoice('add_as_new', true, none)).toBe('create');
    // An untouched row always follows the latest check.
    expect(reconcileUhpImportChoice('skip', false, none)).toBe('create');
    expect(reconcileUhpImportChoice('create', false, name)).toBe('skip');
  });

  it('keeps the update target while it still matches, else picks the first match', () => {
    const other = { ...contact, id: OTHER_ID };
    const match = {
      strength: 'strong' as const,
      matches: [other, contact],
      batchDuplicateOf: null,
    };
    expect(reconcileUhpImportTarget(TARGET_ID, match)).toBe(TARGET_ID);
    expect(reconcileUhpImportTarget('gone', match)).toBe(OTHER_ID);
    expect(reconcileUhpImportTarget(TARGET_ID, null)).toBeNull();
  });
});

describe('extraction results', () => {
  it('reads confidence defensively', () => {
    expect(
      readUhpExtractionConfidence({ name: 'A', confidence: { name: 0.9, phone: 0.2, email: 0 } })
    ).toEqual({ name: 0.9, phone: 0.2, email: 0 });
    expect(readUhpExtractionConfidence({ name: 'A' })).toBeNull();
    expect(readUhpExtractionConfidence({ confidence: { name: '0.9' } })).toBeNull();
    expect(readUhpExtractionConfidence(null)).toBeNull();
  });

  it('flags only extracted fields below 0.6', () => {
    const extracted = { name: 'Jane', phone: '0412', email: null };
    expect(lowConfidenceUhpFields(extracted, { name: 0.95, phone: 0.59, email: 0 })).toEqual([
      'phone',
    ]);
    expect(lowConfidenceUhpFields(extracted, { name: 0.6, phone: 0.6, email: 0 })).toEqual([]);
    expect(lowConfidenceUhpFields(extracted, null)).toEqual([]);
  });

  it('treats a result with no name, phone or email as empty', () => {
    expect(isEmptyUhpExtraction({ name: null, phone: ' ', email: null })).toBe(true);
    expect(isEmptyUhpExtraction({ name: null, phone: null, email: 'a@b.co' })).toBe(false);
  });
});

describe('uhpImportRowProblem', () => {
  it('blocks rows the commit schema would reject, but never skip rows', () => {
    expect(uhpImportRowProblem(row())).toBeNull();
    expect(uhpImportRowProblem(row({ name: '  ' }))).toBe('Add a name');
    expect(uhpImportRowProblem(row({ email: 'jane@' }))).toBe('Check the email address');
    expect(uhpImportRowProblem(row({ phone: '1'.repeat(31) }))).toBe('Phone number is too long');
    expect(uhpImportRowProblem(row({ choice: 'update' }))).toBe('Choose the client to update');
    expect(uhpImportRowProblem(row({ choice: 'skip', name: '', email: 'bad' }))).toBeNull();
  });
});

describe('buildUhpImportCheckBody', () => {
  it('sends trimmed rows with blanks as null and leaves out nameless rows', () => {
    const body = buildUhpImportCheckBody([
      row({ name: '  Jane Doe ', phone: ' ', email: ' JANE@example.com ' }),
      row({ clientKey: 'k2', name: '' }),
    ]);
    expect(body).toEqual({
      rows: [{ clientKey: 'k1', name: 'Jane Doe', phone: null, email: 'JANE@example.com' }],
    });
    expect(uhpClientImportCheckSchema.safeParse(body).success).toBe(true);
  });

  it('returns null when nothing can be checked', () => {
    expect(buildUhpImportCheckBody([row({ name: ' ' })])).toBeNull();
    expect(buildUhpImportCheckBody([])).toBeNull();
  });
});

describe('buildUhpImportCommitBody', () => {
  it('maps choices to commit actions and passes the commit schema', () => {
    const { body, omittedSkipKeys } = buildUhpImportCommitBody({
      batchId: BATCH_ID,
      defaults: { ...defaults, leadOwner: '  ', sourceName: ' 24FC ' },
      rows: [
        row({ clientKey: 'create', phone: '' }),
        row({ clientKey: 'new', choice: 'add_as_new' }),
        row({ clientKey: 'update', choice: 'update', targetClientId: TARGET_ID }),
        row({ clientKey: 'skip', choice: 'skip', email: 'not-an-email' }),
        row({ clientKey: 'skip-nameless', choice: 'skip', name: ' ' }),
      ],
    });
    expect(omittedSkipKeys).toEqual(['skip-nameless']);
    expect(body).toMatchObject({
      batchId: BATCH_ID,
      importSource: 'screenshot',
      defaults: {
        status: 'Prospect',
        clientType: null,
        leadOwner: null,
        sourceName: '24FC',
        logInitialOutreach: true,
      },
    });
    expect(body?.rows).toEqual([
      {
        clientKey: 'create',
        action: 'create',
        confirmNameMatch: false,
        name: 'Jane Doe',
        email: 'jane@example.com',
        phone: null,
      },
      {
        clientKey: 'new',
        action: 'create',
        confirmNameMatch: true,
        name: 'Jane Doe',
        email: 'jane@example.com',
        phone: '0412 345 678',
      },
      {
        clientKey: 'update',
        action: 'update',
        targetClientId: TARGET_ID,
        name: 'Jane Doe',
        email: 'jane@example.com',
        phone: '0412 345 678',
      },
      // An invalid optional field on a skip row is dropped, so it can't fail the request.
      {
        clientKey: 'skip',
        action: 'skip',
        name: 'Jane Doe',
        email: null,
        phone: '0412 345 678',
      },
    ]);
    expect(uhpClientImportSchema.safeParse(body).success).toBe(true);
  });

  it('keeps "Not set" source as null rather than falling back to 24FC', () => {
    const { body } = buildUhpImportCommitBody({
      batchId: BATCH_ID,
      defaults: { ...defaults, sourceName: '' },
      rows: [row()],
    });
    expect(body?.defaults?.sourceName).toBeNull();
    expect(uhpClientImportSchema.parse(body).defaults.sourceName).toBeNull();
  });

  it('sends nothing when only nameless skip rows remain', () => {
    expect(
      buildUhpImportCommitBody({
        batchId: BATCH_ID,
        defaults,
        rows: [row({ choice: 'skip', name: '' })],
      })
    ).toEqual({ body: null, omittedSkipKeys: ['k1'] });
  });
});

describe('response readers', () => {
  const result: UhpImportCommitResult = {
    batchId: BATCH_ID,
    created: [{ clientKey: 'a', id: 'id-a' }],
    updated: [{ clientKey: 'b', id: 'id-b', filledFields: ['email'], keptExisting: ['phone'] }],
    unchanged: [{ clientKey: 'c', id: 'id-c' }],
    skipped: 1,
    alreadyImported: [{ clientKey: 'd', id: 'id-d' }],
    conflicts: [{ clientKey: 'e', reason: 'existing_match', matches: [contact] }],
    outreachLogged: true,
  };

  it('accepts the PR1 commit shape and rejects anything else', () => {
    expect(readUhpImportCommitResult({ data: result })).toEqual(result);
    expect(readUhpImportCommitResult({ data: { ...result, created: [{ id: 1 }] } })).toBeNull();
    expect(readUhpImportCommitResult({ error: 'nope' })).toBeNull();
  });

  it('reads check, undo and error payloads', () => {
    expect(
      readUhpImportCheckResult({
        data: [{ clientKey: 'a', strength: 'name', matches: [contact], batchDuplicateOf: null }],
      })
    ).toEqual([{ clientKey: 'a', strength: 'name', matches: [contact], batchDuplicateOf: null }]);
    expect(readUhpImportCheckResult({ data: [{ clientKey: 'a', strength: 'weak' }] })).toBeNull();
    expect(readUhpImportUndoResult({ data: { deleted: 2, kept: 1 } })).toEqual({
      deleted: 2,
      kept: 1,
    });
    expect(readUhpImportUndoResult({ data: {} })).toBeNull();
    expect(
      readUhpImportError({ error: 'Too many requests. Please try again in 5 minutes.' }, 'x')
    ).toBe('Too many requests. Please try again in 5 minutes.');
    expect(readUhpImportError({}, 'Fallback')).toBe('Fallback');
  });

  it('maps a commit result onto the grid', () => {
    const rows = [
      { clientKey: 'a', choice: 'create' as const },
      { clientKey: 'b', choice: 'update' as const },
      { clientKey: 'c', choice: 'update' as const },
      { clientKey: 'd', choice: 'create' as const },
      { clientKey: 'e', choice: 'create' as const },
      { clientKey: 'f', choice: 'skip' as const },
      { clientKey: 'g', choice: 'skip' as const },
      // The server did not account for this row; it stays rather than silently vanishing.
      { clientKey: 'h', choice: 'create' as const },
    ];
    const outcome = applyUhpImportCommitResult(rows, result);
    expect(outcome.remaining.map((entry) => entry.clientKey)).toEqual(['e', 'h']);
    expect(outcome.conflictsByKey.get('e')?.reason).toBe('existing_match');
    // Already-imported rows still in the grid never had their screenshot attached.
    expect(outcome.uploads).toEqual([
      { clientKey: 'a', clientId: 'id-a' },
      { clientKey: 'b', clientId: 'id-b' },
      { clientKey: 'd', clientId: 'id-d' },
    ]);
    // An update with nothing to fill leaves the client untouched: no screenshot.
    expect(outcome.notAttached).toEqual(['c']);
    expect(outcome.counts).toEqual({
      created: 1,
      updated: 1,
      unchanged: 1,
      skipped: 2,
      alreadyImported: 1,
      conflicts: 1,
    });
  });

  it('adds counts across confirms, keeping only the latest conflicts', () => {
    const first = {
      created: 2,
      updated: 0,
      unchanged: 0,
      skipped: 1,
      alreadyImported: 0,
      conflicts: 2,
    };
    const second = {
      created: 1,
      updated: 1,
      unchanged: 0,
      skipped: 0,
      alreadyImported: 0,
      conflicts: 0,
    };
    expect(addUhpImportCounts(first, second)).toEqual({
      created: 3,
      updated: 1,
      unchanged: 0,
      skipped: 1,
      alreadyImported: 0,
      conflicts: 0,
    });
  });
});

describe('uhpImportResultHeading', () => {
  const zero = {
    created: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    alreadyImported: 0,
    conflicts: 0,
  };

  it('says "saved" only when the batch wrote clients', () => {
    expect(uhpImportResultHeading({ ...zero, created: 2 })).toEqual({
      tone: 'saved',
      title: 'Import saved',
    });
    expect(uhpImportResultHeading({ ...zero, alreadyImported: 1 }).tone).toBe('saved');
    expect(uhpImportResultHeading({ ...zero, updated: 1, conflicts: 1 })).toEqual({
      tone: 'partial',
      title: 'Import partly saved',
    });
  });

  it('does not claim a save when nothing was written', () => {
    expect(uhpImportResultHeading({ ...zero, conflicts: 1 })).toEqual({
      tone: 'attention',
      title: 'Nothing saved yet',
    });
    expect(uhpImportResultHeading({ ...zero, skipped: 2, unchanged: 1 })).toEqual({
      tone: 'none',
      title: 'No clients changed',
    });
  });
});

describe('wording', () => {
  it('explains every PR1 conflict reason in plain words, with a fallback', () => {
    for (const reason of [
      'existing_match',
      'name_match_unconfirmed',
      'batch_duplicate',
      'target_missing',
      'target_not_matched',
      'update_failed',
    ]) {
      expect(uhpImportConflictMessage(reason)).not.toMatch(/_/);
    }
    expect(uhpImportConflictMessage('something_new')).toBe(
      'This row could not be saved. Check it and try again.'
    );
  });

  it('reports undo results', () => {
    expect(uhpImportUndoMessage({ deleted: 3, kept: 0 })).toBe('Removed 3 clients.');
    expect(uhpImportUndoMessage({ deleted: 1, kept: 1 })).toBe(
      'Removed 1 client; kept 1 that was already changed.'
    );
    expect(uhpImportUndoMessage({ deleted: 0, kept: 2 })).toBe(
      'Removed 0 clients; kept 2 that were already changed.'
    );
  });
});

describe('concurrency', () => {
  function deferred() {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  it('never runs more than the limit at once, including tasks added mid-wave', async () => {
    const run = createConcurrencyLimiter(3);
    let active = 0;
    let peak = 0;
    const gates = Array.from({ length: 5 }, deferred);
    const started: Array<number> = [];
    const task = (index: number) => async () => {
      active += 1;
      peak = Math.max(peak, active);
      started.push(index);
      await gates[index]?.promise;
      active -= 1;
      return index;
    };

    const first = [0, 1, 2, 3].map((index) => run(task(index)));
    await Promise.resolve();
    expect(started).toEqual([0, 1, 2]);
    const late = run(task(4));
    gates[0]?.resolve();
    await first[0];
    await new Promise((done) => setTimeout(done, 0));
    expect(started).toEqual([0, 1, 2, 3]);
    for (const gate of gates) gate.resolve();
    await expect(Promise.all([...first, late])).resolves.toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(3);
  });

  it('keeps going after a failure, including a synchronous throw', async () => {
    const run = createConcurrencyLimiter(1);
    const failing = run(() => {
      throw new Error('boom');
    });
    await expect(failing).rejects.toThrow('boom');
    await expect(run(async () => 'ok')).resolves.toBe('ok');
  });

  it('settles every item with runWithConcurrency', async () => {
    const results = await runWithConcurrency([1, 2, 3, 4], 3, async (value) => {
      if (value === 2) throw new Error('nope');
      return value * 10;
    });
    expect(results.map((entry) => entry.status)).toEqual([
      'fulfilled',
      'rejected',
      'fulfilled',
      'fulfilled',
    ]);
  });

  it('rejects a non-positive limit', () => {
    expect(() => createConcurrencyLimiter(0)).toThrow();
  });
});
