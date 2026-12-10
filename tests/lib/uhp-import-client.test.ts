import { uhpClientImportCheckSchema, uhpClientImportSchema } from '@/lib/schemas/uhp.schema';
import {
  EMPTY_UHP_IMPORT_NOTES,
  UHP_IMPORT_EDITED_DECISION,
  UHP_IMPORT_EMAIL_WARNING,
  UHP_IMPORT_TARGET_CHANGED,
  UHP_IMPORT_TARGET_GONE,
  UHP_IMPORT_TARGET_NOT_MATCHED,
  type UhpImportCommitResult,
  type UhpImportDefaults,
  type UhpImportMatchInfo,
  type UhpImportReviewRow,
  addUhpImportCounts,
  applyUhpImportCheckToRow,
  applyUhpImportCommitResult,
  applyUhpImportConflictToRow,
  buildUhpImportCheckBody,
  buildUhpImportCommitBody,
  canApproveUhpImportEmail,
  chooseUhpImportRowAction,
  chooseUhpImportRowTarget,
  cleanUhpImportEmail,
  collectUhpImportNotes,
  createConcurrencyLimiter,
  createUhpImportMutationLock,
  defaultUhpImportChoice,
  editUhpImportRow,
  isEmptyUhpExtraction,
  isUhpImportChoiceCurrent,
  lowConfidenceUhpFields,
  mergeUhpImportNotes,
  readUhpExtractionConfidence,
  readUhpImportCheckResult,
  readUhpImportCommitResult,
  readUhpImportError,
  readUhpImportUndoResult,
  rowsAfterUhpImportCommit,
  runWithConcurrency,
  setUhpImportEmailApproved,
  summarizeUhpImportAttention,
  uhpImportChoiceOptions,
  uhpImportConflictMessage,
  uhpImportEmailConfirmation,
  uhpImportEmailState,
  uhpImportFooterReason,
  uhpImportResultHeading,
  uhpImportRowProblem,
  uhpImportRowWarning,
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

function row(overrides: Partial<UhpImportReviewRow> = {}): UhpImportReviewRow {
  return {
    clientKey: 'k1',
    name: 'Jane Doe',
    phone: '0412 345 678',
    email: 'jane@example.com',
    choice: 'create',
    targetClientId: null,
    lowConfidence: [],
    match: null,
    checkState: 'checked',
    version: 0,
    choiceBasis: null,
    conflict: null,
    decisionNeeded: null,
    ...overrides,
  };
}

const contact = { id: TARGET_ID, name: 'Jane Doe', email: null, phone: '0412345678' };
const other = { id: OTHER_ID, name: 'Jane Doe', email: 'jd@example.com', phone: null };
const nameMatch: UhpImportMatchInfo = {
  strength: 'name',
  matches: [contact],
  batchDuplicateOf: null,
};

/** A checked row with the user's explicit choice against `match`. */
function picked(
  overrides: Partial<UhpImportReviewRow>,
  match: UhpImportMatchInfo,
  choice: UhpImportReviewRow['choice']
): UhpImportReviewRow {
  return chooseUhpImportRowAction(row({ ...overrides, match, checkState: 'checked' }), choice);
}

/** Confirm is enabled only when no row has a problem; the commit plan is what it sends. */
function confirmable(rows: Array<UhpImportReviewRow>) {
  return {
    enabled: rows.every((entry) => uhpImportRowProblem(entry) === null),
    plan: buildUhpImportCommitBody({ batchId: BATCH_ID, defaults, rows }),
  };
}

const noMatch: UhpImportMatchInfo = { strength: null, matches: [], batchDuplicateOf: null };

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

  it('takes the default on a first check and keeps an explicit choice while the match is unchanged', () => {
    const pending = row({ checkState: 'pending' });
    const first = applyUhpImportCheckToRow(pending, 0, nameMatch);
    expect(first).toMatchObject({ checkState: 'checked', choice: 'skip', choiceBasis: null });

    const chosen = chooseUhpImportRowAction(first, 'add_as_new');
    const again = applyUhpImportCheckToRow(chosen, 0, { ...nameMatch, matches: [contact] });
    expect(again.choice).toBe('add_as_new');
    expect(isUhpImportChoiceCurrent(again)).toBe(true);
  });
});

describe('stale Add as new (blocker 2)', () => {
  it('an identity edit puts the choice on hold, so a direct Confirm cannot send confirmNameMatch', () => {
    const alice = picked({ name: 'Alice Smith' }, nameMatch, 'add_as_new');
    expect(isUhpImportChoiceCurrent(alice)).toBe(true);

    const bob = editUhpImportRow(alice, { name: 'Bob Jones' });
    expect(bob).toMatchObject({
      choice: 'add_as_new',
      choiceBasis: null,
      targetClientId: null,
      checkState: 'stale',
      version: 1,
      decisionNeeded: UHP_IMPORT_EDITED_DECISION,
    });
    const { enabled, plan } = confirmable([bob]);
    expect(enabled).toBe(false);
    expect(plan.body).toBeNull();
    expect(JSON.stringify(plan)).not.toContain('"confirmNameMatch":true');
  });

  it('Add as new picked against a stale match is blocked and never confirmed', () => {
    const bob = editUhpImportRow(picked({ name: 'Alice Smith' }, nameMatch, 'add_as_new'), {
      name: 'Bob Jones',
    });
    // Still showing Alice's (stale) match, the user picks Add as new again.
    const repicked = chooseUhpImportRowAction(bob, 'add_as_new');
    expect(isUhpImportChoiceCurrent(repicked)).toBe(false);
    expect(uhpImportRowProblem(repicked)).toBe('Re-check, then choose Add as new again');
    const { body } = buildUhpImportCommitBody({ batchId: BATCH_ID, defaults, rows: [repicked] });
    expect(body?.rows[0]).toMatchObject({ action: 'create', confirmNameMatch: false });
  });

  it('ignores a check answer for a version edited while the check was in flight', () => {
    const alice = picked({ name: 'Alice Smith' }, nameMatch, 'add_as_new');
    const sentVersion = alice.version;
    // The check for Alice is in flight; the user renames the row to Bob.
    const bob = editUhpImportRow(alice, { name: 'Bob Jones' });
    const answered = applyUhpImportCheckToRow(bob, sentVersion, nameMatch);
    expect(answered).toBe(bob);
    expect(answered.checkState).toBe('stale');

    // The re-check for Bob's version applies; the user still has to decide again.
    const rechecked = applyUhpImportCheckToRow(bob, bob.version, {
      strength: 'name',
      matches: [other],
      batchDuplicateOf: null,
    });
    expect(rechecked).toMatchObject({
      checkState: 'checked',
      choiceBasis: null,
      decisionNeeded: UHP_IMPORT_EDITED_DECISION,
    });
  });

  it('asks again, rather than falling back, when the re-check returns a different match', () => {
    const chosen = picked({}, nameMatch, 'add_as_new');
    const changed = applyUhpImportCheckToRow(chosen, chosen.version, {
      strength: 'name',
      matches: [other],
      batchDuplicateOf: null,
    });
    expect(changed).toMatchObject({
      choice: 'add_as_new',
      choiceBasis: null,
      decisionNeeded: UHP_IMPORT_TARGET_CHANGED,
    });
    expect(confirmable([changed]).enabled).toBe(false);
  });
});

describe('edits to an explicit choice (blocker 3)', () => {
  const strongOne: UhpImportMatchInfo = {
    strength: 'strong',
    matches: [contact],
    batchDuplicateOf: null,
  };

  /** Choose, start a re-check, edit before it answers, then let the late answer arrive. */
  function editDuringRecheck(chosen: UhpImportReviewRow, lateAnswer: UhpImportMatchInfo) {
    const sentVersion = chosen.version;
    const edited = editUhpImportRow(chosen, { phone: '0499 999 999' });
    const answered = applyUhpImportCheckToRow(edited, sentVersion, lateAnswer);
    expect(answered).toBe(edited);
    return answered;
  }

  function expectHeld(row: UhpImportReviewRow, choice: UhpImportReviewRow['choice']) {
    expect(row).toMatchObject({ choice, decisionNeeded: UHP_IMPORT_EDITED_DECISION });
    const { enabled, plan } = confirmable([row]);
    expect(enabled).toBe(false);
    expect(plan.body).toBeNull();
    expect(plan.omittedSkipKeys).toEqual([]);
    const outcome = applyUhpImportCommitResult([row], {
      batchId: BATCH_ID,
      created: [],
      updated: [],
      unchanged: [],
      skipped: 0,
      alreadyImported: [],
      conflicts: [],
      outreachLogged: false,
    });
    expect(outcome.remaining).toEqual([row]);
    expect(outcome.counts.skipped).toBe(0);
  }

  it('Update, re-check in flight, edit: the late answer is ignored and the row waits', () => {
    const held = editDuringRecheck(picked({}, strongOne, 'update'), noMatch);
    expectHeld(held, 'update');
    // A later re-check with no matches does not turn it into Create.
    const rechecked = applyUhpImportCheckToRow(held, held.version, noMatch);
    expectHeld(rechecked, 'update');
  });

  it('Add as new, re-check in flight, edit: the late answer is ignored and the row waits', () => {
    const held = editDuringRecheck(picked({}, nameMatch, 'add_as_new'), noMatch);
    expectHeld(held, 'add_as_new');
    expect(JSON.stringify(confirmable([held]).plan)).not.toContain('confirmNameMatch');
    const rechecked = applyUhpImportCheckToRow(held, held.version, nameMatch);
    expectHeld(rechecked, 'add_as_new');
  });

  it('an edit with no check in flight holds an explicit choice, but resets a default one', () => {
    expectHeld(editUhpImportRow(picked({}, strongOne, 'update'), { name: 'Jane D' }), 'update');
    expectHeld(
      editUhpImportRow(picked({}, nameMatch, 'add_as_new'), { email: 'j@example.com' }),
      'add_as_new'
    );
    // A row that only followed the default keeps today's behaviour.
    const following = row({ match: strongOne, choice: 'skip' });
    expect(editUhpImportRow(following, { name: 'Jane D' })).toMatchObject({
      choice: 'skip',
      decisionNeeded: null,
    });
  });

  it('a re-choice clears it; Add as new still needs a current check before confirmNameMatch', () => {
    const held = editUhpImportRow(picked({}, nameMatch, 'add_as_new'), { name: 'Jane D' });

    const skipped = chooseUhpImportRowAction(held, 'skip');
    expect(skipped.decisionNeeded).toBeNull();
    expect(confirmable([skipped]).enabled).toBe(true);

    // Picked before re-checking the edited row: blocked, and never confirmNameMatch.
    const early = chooseUhpImportRowAction(held, 'add_as_new');
    expect(early.decisionNeeded).toBeNull();
    expect(confirmable([early]).enabled).toBe(false);
    expect(confirmable([early]).plan.body?.rows[0]).toMatchObject({ confirmNameMatch: false });

    // Re-checked, then chosen: sent with confirmNameMatch.
    const rechecked = applyUhpImportCheckToRow(held, held.version, nameMatch);
    const chosen = chooseUhpImportRowAction(rechecked, 'add_as_new');
    expect(confirmable([chosen]).enabled).toBe(true);
    expect(confirmable([chosen]).plan.body?.rows[0]).toMatchObject({
      action: 'create',
      confirmNameMatch: true,
    });

    const update = chooseUhpImportRowAction(
      applyUhpImportCheckToRow(held, held.version, strongOne),
      'update'
    );
    expect(confirmable([update]).enabled).toBe(true);
    expect(confirmable([update]).plan.body?.rows[0]).toMatchObject({
      action: 'update',
      targetClientId: TARGET_ID,
    });
  });
});

describe('explicit Skip', () => {
  const strongOne: UhpImportMatchInfo = {
    strength: 'strong',
    matches: [contact],
    batchDuplicateOf: null,
  };

  it('survives an edit and a no-match re-check, and is never sent as a create', () => {
    const skipped = picked({}, strongOne, 'skip');
    const sentVersion = skipped.version;
    const edited = editUhpImportRow(skipped, { phone: '0499 999 999' });
    expect(edited).toMatchObject({ choice: 'skip', decisionNeeded: null });
    // A late answer for the pre-edit version is ignored; the current one finds no match.
    expect(applyUhpImportCheckToRow(edited, sentVersion, noMatch)).toBe(edited);
    const rechecked = applyUhpImportCheckToRow(edited, edited.version, noMatch);
    expect(rechecked).toMatchObject({ choice: 'skip', decisionNeeded: null, match: noMatch });
    // A second edit and re-check do not undo it either.
    const again = applyUhpImportCheckToRow(
      editUhpImportRow(rechecked, { name: 'Jane D' }),
      rechecked.version + 1,
      noMatch
    );
    expect(again.choice).toBe('skip');

    const { enabled, plan } = confirmable([again]);
    expect(enabled).toBe(true);
    expect(plan.body?.rows).toEqual([expect.objectContaining({ action: 'skip' })]);
    expect(JSON.stringify(plan)).not.toContain('"create"');
  });

  it('a defaulted row still resets to the default after an edit', () => {
    const following = row({ match: strongOne, choice: 'skip' });
    const edited = editUhpImportRow(following, { phone: '0499 999 999' });
    expect(edited).toMatchObject({ choice: 'skip', choiceBasis: null, decisionNeeded: null });
    const rechecked = applyUhpImportCheckToRow(edited, edited.version, noMatch);
    expect(rechecked).toMatchObject({ choice: 'create', choiceBasis: null });
  });
});

describe('update targets (blocker 3)', () => {
  const strong: UhpImportMatchInfo = {
    strength: 'strong',
    matches: [contact, other],
    batchDuplicateOf: null,
  };

  it('requires an explicit target when several clients match', () => {
    const update = picked({}, strong, 'update');
    expect(update.targetClientId).toBeNull();
    expect(uhpImportRowProblem(update)).toBe('Choose the client to update');
    const targeted = chooseUhpImportRowTarget(update, OTHER_ID);
    expect(targeted.targetClientId).toBe(OTHER_ID);
    expect(uhpImportRowProblem(targeted)).toBeNull();
    // A client outside the matches is never accepted as a target.
    expect(chooseUhpImportRowTarget(update, 'someone-else')).toBe(update);
  });

  it('uses the single visible match as the target of an explicit Update', () => {
    const update = picked({}, { ...strong, matches: [contact] }, 'update');
    expect(update.targetClientId).toBe(TARGET_ID);
    expect(uhpImportRowProblem(update)).toBeNull();
  });

  it('(a) target gone, no matches left: needs a decision, never becomes Create', () => {
    const update = picked({}, { ...strong, matches: [contact] }, 'update');
    const rechecked = applyUhpImportCheckToRow(update, update.version, {
      strength: null,
      matches: [],
      batchDuplicateOf: null,
    });
    expect(rechecked).toMatchObject({
      choice: 'update',
      targetClientId: null,
      choiceBasis: null,
      decisionNeeded: UHP_IMPORT_TARGET_GONE,
    });
    expect(uhpImportRowProblem(rechecked)).toBe(UHP_IMPORT_TARGET_GONE);
    const { enabled, plan } = confirmable([rechecked]);
    expect(enabled).toBe(false);
    expect(plan.body).toBeNull();
    expect(plan.omittedSkipKeys).toEqual([]);
  });

  it('(b) target gone, other matches left: needs a decision, never becomes Skip or another target', () => {
    const targeted = chooseUhpImportRowTarget(picked({}, strong, 'update'), TARGET_ID);
    // TARGET_ID was archived: the re-check returns only the other client.
    const rechecked = applyUhpImportCheckToRow(targeted, targeted.version, {
      ...strong,
      matches: [other],
    });
    expect(rechecked).toMatchObject({
      choice: 'update',
      targetClientId: null,
      decisionNeeded: UHP_IMPORT_TARGET_GONE,
    });
    const { enabled, plan } = confirmable([rechecked]);
    expect(enabled).toBe(false);
    expect(plan.body).toBeNull();
    expect(plan.omittedSkipKeys).toEqual([]);
    // Even if a commit ran, the row would stay in the grid rather than count as skipped.
    const outcome = applyUhpImportCommitResult([rechecked], {
      batchId: BATCH_ID,
      created: [],
      updated: [],
      unchanged: [],
      skipped: 0,
      alreadyImported: [],
      conflicts: [],
      outreachLogged: false,
    });
    expect(outcome.remaining).toEqual([rechecked]);
    // A later re-check or an edit does not settle the decision either.
    const again = applyUhpImportCheckToRow(rechecked, rechecked.version, {
      ...strong,
      matches: [other],
    });
    expect(again.decisionNeeded).toBe(UHP_IMPORT_TARGET_GONE);
    const edited = editUhpImportRow(again, { phone: '0499 999 999' });
    expect(edited).toMatchObject({ choice: 'update', decisionNeeded: UHP_IMPORT_TARGET_GONE });
  });

  it('a refused update target from the commit needs a decision too', () => {
    const targeted = chooseUhpImportRowTarget(picked({}, strong, 'update'), TARGET_ID);
    const missing = applyUhpImportConflictToRow(targeted, {
      clientKey: 'k1',
      reason: 'target_missing',
      matches: [],
    });
    expect(missing).toMatchObject({
      checkState: 'pending',
      targetClientId: null,
      decisionNeeded: UHP_IMPORT_TARGET_GONE,
    });
    const notMatched = applyUhpImportConflictToRow(targeted, {
      clientKey: 'k1',
      reason: 'target_not_matched',
      matches: [],
    });
    expect(notMatched.decisionNeeded).toBe(UHP_IMPORT_TARGET_NOT_MATCHED);
    // The re-check that follows keeps the decision open, even with the same matches.
    const rechecked = applyUhpImportCheckToRow(notMatched, notMatched.version, strong);
    expect(confirmable([rechecked]).enabled).toBe(false);
    // Other refusals keep the user's choice.
    const failed = applyUhpImportConflictToRow(targeted, {
      clientKey: 'k1',
      reason: 'update_failed',
      matches: [],
    });
    expect(failed).toMatchObject({
      choice: 'update',
      targetClientId: TARGET_ID,
      decisionNeeded: null,
    });
  });

  it('an explicit re-choice unblocks Confirm', () => {
    const targeted = chooseUhpImportRowTarget(picked({}, strong, 'update'), TARGET_ID);
    const gone = applyUhpImportCheckToRow(targeted, targeted.version, {
      ...strong,
      matches: [other],
    });

    const asUpdate = chooseUhpImportRowAction(gone, 'update');
    expect(asUpdate.decisionNeeded).toBeNull();
    // With one client left, it is shown in the picker and is the explicit target.
    expect(asUpdate.targetClientId).toBe(OTHER_ID);
    expect(confirmable([asUpdate]).enabled).toBe(true);
    expect(confirmable([asUpdate]).plan.body?.rows[0]).toMatchObject({
      action: 'update',
      targetClientId: OTHER_ID,
    });

    const asSkip = chooseUhpImportRowAction(gone, 'skip');
    expect(confirmable([asSkip]).enabled).toBe(true);

    const empty = applyUhpImportCheckToRow(targeted, targeted.version, {
      strength: null,
      matches: [],
      batchDuplicateOf: null,
    });
    const asCreate = chooseUhpImportRowAction(empty, 'create');
    expect(confirmable([asCreate]).enabled).toBe(true);
    expect(confirmable([asCreate]).plan.body?.rows[0]).toMatchObject({ action: 'create' });
  });

  it('does not send an update whose choice is no longer current', () => {
    const targeted = chooseUhpImportRowTarget(picked({}, strong, 'update'), TARGET_ID);
    const stale = { ...targeted, checkState: 'stale' as const };
    expect(uhpImportRowProblem(stale)).toBe('Re-check, then choose Update existing again');
    expect(
      buildUhpImportCommitBody({ batchId: BATCH_ID, defaults, rows: [stale] }).body
    ).toBeNull();
  });
});

describe('createUhpImportMutationLock (blocker 1)', () => {
  it('lets only one of Confirm and Undo run at a time', () => {
    const lock = createUhpImportMutationLock();
    expect(lock.acquire('commit')).toBe(true);
    // Undo pressed while the commit (or its screenshot attach) is running.
    expect(lock.acquire('undo')).toBe(false);
    // A second Confirm is refused too.
    expect(lock.acquire('commit')).toBe(false);
    // Releasing the wrong kind is a no-op.
    lock.release('undo');
    expect(lock.current()).toBe('commit');
    lock.release('commit');
    expect(lock.acquire('undo')).toBe(true);
    expect(lock.acquire('commit')).toBe(false);
    lock.release('undo');
    expect(lock.current()).toBeNull();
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
    // A doubtful email is a warning (see 'soft email validation'), never a blocking problem.
    expect(uhpImportRowProblem(row({ email: 'jane@' }))).toBeNull();
    expect(uhpImportRowProblem(row({ phone: '1'.repeat(31) }))).toBe('Phone number is too long');
    expect(
      uhpImportRowProblem(picked({}, { ...nameMatch, matches: [contact, other] }, 'update'))
    ).toBe('Choose the client to update');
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
        picked({ clientKey: 'new' }, nameMatch, 'add_as_new'),
        picked({ clientKey: 'update' }, nameMatch, 'update'),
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
    // Created and updated rows attach now; unchanged ones never do.
    expect(outcome.uploads).toEqual([
      { clientKey: 'a', clientId: 'id-a' },
      { clientKey: 'b', clientId: 'id-b' },
    ]);
    // Rows an earlier attempt saved are attached only after a liveness check.
    expect(outcome.alreadyImported).toEqual([{ clientKey: 'd', clientId: 'id-d' }]);
    expect(outcome.counts).toEqual({
      created: 1,
      updated: 1,
      unchanged: 1,
      skipped: 2,
      alreadyImported: 1,
      conflicts: 1,
    });
  });

  it('collects result notes: kept values, unchanged rows and missing outreach', () => {
    const names = ['a', 'b', 'c', 'd'].map((clientKey) => ({
      clientKey,
      name: `Name ${clientKey}`,
    }));
    const notes = collectUhpImportNotes(names, result, {
      logInitialOutreach: true,
      afterUncertainAttempt: false,
    });
    expect(notes).toEqual({
      unchanged: ['Name c'],
      unchangedAfterRetry: [],
      archived: [],
      keptExisting: [{ name: 'Name b', fields: ['phone'] }],
      outreachNotLogged: 0,
    });

    const lostOutreach = collectUhpImportNotes(
      names,
      { ...result, outreachLogged: false },
      { logInitialOutreach: true, afterUncertainAttempt: true }
    );
    expect(lostOutreach.outreachNotLogged).toBe(1);
    // After an interrupted attempt, "unchanged" is worded without claiming certainty.
    expect(lostOutreach.unchanged).toEqual([]);
    expect(lostOutreach.unchangedAfterRetry).toEqual(['Name c']);

    // Outreach that was never requested is not reported missing.
    expect(
      collectUhpImportNotes(
        names,
        { ...result, outreachLogged: false },
        { logInitialOutreach: false, afterUncertainAttempt: false }
      ).outreachNotLogged
    ).toBe(0);

    expect(mergeUhpImportNotes(EMPTY_UHP_IMPORT_NOTES, { archived: ['Name d'] }).archived).toEqual([
      'Name d',
    ]);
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

describe('cleanUhpImportEmail', () => {
  it.each([
    ['trims space', '  jane@example.com  ', 'jane@example.com'],
    ['strips mailto:', 'mailto:jane@example.com', 'jane@example.com'],
    ['strips MAILTO: in any case', 'MailTo:jane@example.com', 'jane@example.com'],
    ['strips angle brackets', '<jane@example.com>', 'jane@example.com'],
    ['strips double quotes', '"jane@example.com"', 'jane@example.com'],
    ['strips single quotes', "'jane@example.com'", 'jane@example.com'],
    ['strips curly quotes', '\u201cjane@example.com\u201d', 'jane@example.com'],
    ['strips mailto: inside brackets', '<mailto:jane@example.com>', 'jane@example.com'],
    ['strips brackets, quotes and space together', ' "<jane@example.com>" ', 'jane@example.com'],
    ['strips mailto: after a quote', '"mailto:jane@example.com"', 'jane@example.com'],
    ['keeps the first of a comma list', 'jane@example.com, bob@example.com', 'jane@example.com'],
    ['keeps the first of a semicolon list', 'jane@example.com;bob@example.com', 'jane@example.com'],
    ['keeps the first of a space list', 'jane@example.com bob@example.com', 'jane@example.com'],
    [
      'keeps the first after a leading separator',
      ' ; jane@example.com, bob@x.com',
      'jane@example.com',
    ],
    [
      'keeps the first of a bracketed list',
      '<jane@example.com>; <bob@example.com>',
      'jane@example.com',
    ],
    ['strips brackets that have spaces inside', '< Jane@Example.COM >', 'Jane@example.com'],
    ['lowercases the domain only', 'Jane.DOE@Example.COM', 'Jane.DOE@example.com'],
    ['lowercases the domain of the first address only', 'A@B.COM;C@D.COM', 'A@b.com'],
    ['uses the last @ for the domain', 'Jane@Home@Example.COM', 'Jane@Home@example.com'],
    [
      'leaves an email with no @ alone apart from wrappers',
      ' <Jane.Example.COM> ',
      'Jane.Example.COM',
    ],
    ['returns an empty string for blank input', '   ', ''],
    ['returns an empty string for an empty string', '', ''],
  ])('%s', (_name, input, expected) => {
    expect(cleanUhpImportEmail(input)).toBe(expected);
  });

  it('is idempotent', () => {
    for (const input of ['MAILTO:<A@B.COM>; c@d.com', ' "x@Y.org" ', 'plain', '']) {
      const once = cleanUhpImportEmail(input);
      expect(cleanUhpImportEmail(once)).toBe(once);
    }
  });

  it('does not judge validity: a still-invalid address comes back as cleaned text', () => {
    expect(cleanUhpImportEmail(' <jane@Example> ')).toBe('jane@example');
    expect(uhpImportEmailState(row({ email: cleanUhpImportEmail(' <jane@Example> ') }))).toBe(
      'flagged'
    );
  });
});

describe('soft email validation', () => {
  // Fails the strict check (no top-level domain) but passes the relaxed server rule.
  const LOOSE = 'jane@example';

  it('keeps a bad email out of the blocking problems', () => {
    expect(uhpImportRowProblem(row({ email: LOOSE }))).toBeNull();
    expect(uhpImportRowProblem(row({ email: 'two words@x.com' }))).toBeNull();
  });

  it('warns on a flagged email, with the shared wording', () => {
    expect(uhpImportRowWarning(row({ email: LOOSE }))).toBe(UHP_IMPORT_EMAIL_WARNING);
    expect(UHP_IMPORT_EMAIL_WARNING).toBe('Check the email address');
  });

  it('does not warn on a blank, valid, approved or skipped email', () => {
    expect(uhpImportRowWarning(row({ email: '' }))).toBeNull();
    expect(uhpImportRowWarning(row({ email: 'jane@example.com' }))).toBeNull();
    expect(uhpImportRowWarning(row({ email: LOOSE, emailApproved: true }))).toBeNull();
    expect(uhpImportRowWarning(row({ email: LOOSE, choice: 'skip' }))).toBeNull();
  });

  it('does not warn on a row that is waiting for a decision (it is not saved)', () => {
    expect(
      uhpImportRowWarning(row({ email: LOOSE, decisionNeeded: UHP_IMPORT_TARGET_GONE }))
    ).toBeNull();
  });

  it('classifies the email as ok, flagged or approved', () => {
    expect(uhpImportEmailState(row({ email: 'jane@example.com' }))).toBe('ok');
    expect(uhpImportEmailState(row({ email: '' }))).toBe('ok');
    expect(uhpImportEmailState(row({ email: LOOSE }))).toBe('flagged');
    expect(uhpImportEmailState(row({ email: LOOSE, emailApproved: false }))).toBe('flagged');
    expect(uhpImportEmailState(row({ email: LOOSE, emailApproved: true }))).toBe('approved');
    expect(uhpImportEmailState(row({ email: LOOSE, choice: 'skip' }))).toBe('ok');
  });

  it('never treats an email the relaxed rule refuses as approved, and cannot approve it', () => {
    const spaced = row({ email: 'two words@x.com', emailApproved: true });
    expect(uhpImportEmailState(spaced)).toBe('flagged');
    expect(canApproveUhpImportEmail(spaced)).toBe(false);
    expect(canApproveUhpImportEmail(row({ email: 'a@@b' }))).toBe(false);
    expect(canApproveUhpImportEmail(row({ email: LOOSE }))).toBe(true);
    expect(canApproveUhpImportEmail(row({ email: 'jane@example.com' }))).toBe(false);
  });

  it('toggles the approval and marks the row for re-check, keeping its choice', () => {
    const base = row({ email: LOOSE, version: 3, checkState: 'checked', choice: 'create' });
    const kept = setUhpImportEmailApproved(base, true);
    expect(kept).toMatchObject({ emailApproved: true, checkState: 'stale', choice: 'create' });
    expect(uhpImportEmailState(kept)).toBe('approved');
    const dropped = setUhpImportEmailApproved({ ...kept, checkState: 'checked' }, false);
    expect(dropped.checkState).toBe('stale');
    expect(uhpImportEmailState(dropped)).toBe('flagged');
  });

  it('leaves a row that was never checked pending when Keep is toggled', () => {
    const kept = setUhpImportEmailApproved(row({ email: LOOSE, checkState: 'pending' }), true);
    expect(kept.checkState).toBe('pending');
  });

  it('resets the approval when the email is edited, but not when another field is', () => {
    const kept = row({ email: LOOSE, emailApproved: true });
    const renamed = editUhpImportRow(kept, { name: 'Jane Q Doe' });
    expect(renamed.emailApproved).toBe(true);
    const retyped = editUhpImportRow(kept, { email: 'jane@example' });
    expect(retyped.emailApproved).toBe(false);
    expect(uhpImportEmailState(retyped)).toBe('flagged');
  });

  describe('commit body', () => {
    const commitRows = (rows: Array<UhpImportReviewRow>) =>
      buildUhpImportCommitBody({ batchId: BATCH_ID, defaults, rows }).body?.rows ?? [];

    it('sends email null, with no approval flag, for a flagged email the user did not keep', () => {
      const [sent] = commitRows([row({ email: LOOSE })]);
      expect(sent).toMatchObject({ email: null });
      expect(sent).not.toHaveProperty('emailApproved');
    });

    it('sends the email as typed with emailApproved: true for a kept email', () => {
      const [sent] = commitRows([row({ email: ` ${LOOSE} `, emailApproved: true })]);
      expect(sent).toMatchObject({ email: LOOSE, emailApproved: true });
    });

    it('sends a valid email as is, with no approval flag', () => {
      const [sent] = commitRows([row({ email: 'jane@example.com' })]);
      expect(sent).toMatchObject({ email: 'jane@example.com' });
      expect(sent).not.toHaveProperty('emailApproved');
    });

    it('does not send the flag for a valid email even if a stale approval is left on the row', () => {
      const [sent] = commitRows([row({ email: 'jane@example.com', emailApproved: true })]);
      expect(sent).not.toHaveProperty('emailApproved');
    });

    it('passes the commit schema in all three cases', () => {
      const body = buildUhpImportCommitBody({
        batchId: BATCH_ID,
        defaults,
        rows: [
          row({ clientKey: 'a', email: LOOSE }),
          row({ clientKey: 'b', email: LOOSE, emailApproved: true }),
          row({ clientKey: 'c', email: 'ok@example.com' }),
        ],
      }).body;
      expect(uhpClientImportSchema.safeParse(body).success).toBe(true);
    });
  });
});

describe('summarizeUhpImportAttention', () => {
  const LOOSE = 'jane@example';
  const empty = {
    problems: 0,
    firstProblem: null,
    emailsToCheck: 0,
    firstEmail: null,
    emailsApproved: 0,
  };

  it('reports nothing for clean rows', () => {
    expect(summarizeUhpImportAttention([row(), row({ clientKey: 'k2', email: '' })])).toEqual(
      empty
    );
    expect(summarizeUhpImportAttention([])).toEqual(empty);
  });

  it('counts warnings without raising a problem, and points at the first one', () => {
    const summary = summarizeUhpImportAttention([
      row({ clientKey: 'ok' }),
      row({ clientKey: 'w1', email: LOOSE }),
      row({ clientKey: 'w2', email: 'bad bad@x.com' }),
      row({ clientKey: 'kept', email: LOOSE, emailApproved: true }),
    ]);
    expect(summary).toEqual({
      ...empty,
      emailsToCheck: 2,
      firstEmail: { clientKey: 'w1' },
      emailsApproved: 1,
    });
  });

  it.each([
    ['a missing name', { name: ' ' }, 'Add a name', 'name'],
    ['a long name', { name: 'x'.repeat(301) }, 'Name is too long', 'name'],
    ['a long phone', { phone: '1'.repeat(31) }, 'Phone number is too long', 'phone'],
    [
      'a decision needed',
      { decisionNeeded: UHP_IMPORT_TARGET_GONE },
      UHP_IMPORT_TARGET_GONE,
      'action',
    ],
    [
      'a stale choice',
      { choice: 'add_as_new' as const, checkState: 'stale' as const },
      'Re-check, then choose Add as new again',
      'action',
    ],
  ])('blocks on %s', (_name, overrides, message, field) => {
    const summary = summarizeUhpImportAttention([
      row({ clientKey: 'fine' }),
      row({ clientKey: 'bad', ...overrides }),
    ]);
    expect(summary.problems).toBe(1);
    expect(summary.firstProblem).toEqual({ clientKey: 'bad', message, field });
  });

  it('puts the first blocking problem ahead of warnings, and counts both', () => {
    const summary = summarizeUhpImportAttention([
      row({ clientKey: 'w', email: LOOSE }),
      row({ clientKey: 'p1', name: '' }),
      row({ clientKey: 'p2', phone: '1'.repeat(31) }),
    ]);
    expect(summary.problems).toBe(2);
    expect(summary.firstProblem?.clientKey).toBe('p1');
    expect(summary.emailsToCheck).toBe(1);
    expect(summary.firstEmail).toEqual({ clientKey: 'w' });
  });

  it('ignores a bad email on a skip row and on a row waiting for a decision', () => {
    const summary = summarizeUhpImportAttention([
      row({ clientKey: 's', choice: 'skip', email: LOOSE }),
      row({ clientKey: 'd', email: LOOSE, decisionNeeded: UHP_IMPORT_TARGET_GONE }),
    ]);
    expect(summary.emailsToCheck).toBe(0);
    expect(summary.emailsApproved).toBe(0);
    expect(summary.problems).toBe(1);
    expect(summary.firstProblem?.clientKey).toBe('d');
  });
});

describe('footer reason and email confirmation', () => {
  const LOOSE = 'jane@example';
  const attention = (rows: Array<UhpImportReviewRow>) => summarizeUhpImportAttention(rows);

  it('has no reason for clean rows', () => {
    expect(uhpImportFooterReason(attention([row()]))).toBeNull();
  });

  it('names the first blocking problem and counts the rows, pointing Show at it', () => {
    const reason = uhpImportFooterReason(
      attention([row({ clientKey: 'a', name: '' }), row({ clientKey: 'b', phone: '1'.repeat(31) })])
    );
    expect(reason).toEqual({
      kind: 'problem',
      text: '2 rows need attention: Add a name',
      clientKey: 'a',
      field: 'name',
    });
  });

  it('uses the singular for one blocking row', () => {
    expect(uhpImportFooterReason(attention([row({ name: '' })]))?.text).toBe(
      '1 row needs attention: Add a name'
    );
  });

  it('says how many emails need a look when only warnings remain, pointing Show at the first', () => {
    const rows = [row({ clientKey: 'a', email: LOOSE }), row({ clientKey: 'b', email: 'x@y' })];
    expect(uhpImportFooterReason(attention(rows))).toEqual({
      kind: 'email',
      text: '2 emails need a look',
      clientKey: 'a',
      field: 'email',
    });
    expect(uhpImportFooterReason(attention(rows.slice(0, 1)))?.text).toBe('1 email needs a look');
  });

  it('lets a blocking problem win over a warning', () => {
    const reason = uhpImportFooterReason(
      attention([row({ clientKey: 'w', email: LOOSE }), row({ clientKey: 'p', name: '' })])
    );
    expect(reason).toMatchObject({ kind: 'problem', clientKey: 'p' });
  });

  it('gives no reason once the only flagged email is kept', () => {
    expect(
      uhpImportFooterReason(attention([row({ email: LOOSE, emailApproved: true })]))
    ).toBeNull();
  });

  it('summarises how many are saved without an email and how many as typed', () => {
    const text = uhpImportEmailConfirmation(
      attention([
        row({ clientKey: 'a', email: LOOSE }),
        row({ clientKey: 'b', email: 'x@y' }),
        row({ clientKey: 'c', email: LOOSE, emailApproved: true }),
      ])
    );
    expect(text).toContain('2 contacts will be saved without an email');
    expect(text).toContain('1 approved email will be saved as typed');
  });

  it('leaves out the approved part when none is approved, and uses the singular', () => {
    const text = uhpImportEmailConfirmation(attention([row({ email: LOOSE })]));
    expect(text).toContain('1 contact will be saved without an email. Import anyway?');
    expect(text).not.toContain('as typed');
  });
});

describe('the effective email (what is matched and what is saved)', () => {
  const LOOSE = 'jane@example';
  const checkRows = (rows: Array<UhpImportReviewRow>) => buildUhpImportCheckBody(rows)?.rows ?? [];
  const commitRows = (rows: Array<UhpImportReviewRow>) =>
    buildUhpImportCommitBody({ batchId: BATCH_ID, defaults, rows }).body?.rows ?? [];

  it('does not send a flagged, not-kept email to the duplicate check', () => {
    expect(checkRows([row({ email: LOOSE })])[0]).toMatchObject({ clientKey: 'k1', email: null });
    expect(checkRows([row({ email: LOOSE, emailApproved: false })])[0]?.email).toBeNull();
  });

  it('sends a kept email, trimmed, and a strictly valid email as is', () => {
    expect(checkRows([row({ email: ` ${LOOSE} `, emailApproved: true })])[0]?.email).toBe(LOOSE);
    expect(checkRows([row({ email: 'jane@example.com' })])[0]?.email).toBe('jane@example.com');
    expect(checkRows([row({ email: '' })])[0]?.email).toBeNull();
  });

  it('never sends an email the server would refuse, even when the row says it is kept', () => {
    expect(checkRows([row({ email: 'a@b@c', emailApproved: true })])[0]?.email).toBeNull();
  });

  it('uses the same email for matching and for saving, for every state', () => {
    const cases = [
      row({ email: LOOSE }),
      row({ email: LOOSE, emailApproved: true }),
      row({ email: 'jane@example.com' }),
      row({ email: 'a@b@c', emailApproved: true }),
      row({ email: '' }),
    ];
    for (const entry of cases) {
      expect(checkRows([entry])[0]?.email).toBe(commitRows([entry])[0]?.email);
    }
  });

  it('still passes the check schema for flagged, kept and clean rows', () => {
    const body = buildUhpImportCheckBody([
      row({ clientKey: 'a', email: LOOSE }),
      row({ clientKey: 'b', email: LOOSE, emailApproved: true }),
      row({ clientKey: 'c', email: 'ok@example.com' }),
    ]);
    expect(uhpClientImportCheckSchema.safeParse(body).success).toBe(true);
  });

  it('offers no Keep for a non-ASCII email, because the server refuses it', () => {
    for (const email of [
      'jane\u202e@example.com',
      'jane\u0085@example.com',
      '\u212Aelvin@example',
    ]) {
      const entry = row({ email, emailApproved: true });
      expect(canApproveUhpImportEmail(entry)).toBe(false);
      expect(uhpImportEmailState(entry)).toBe('flagged');
      expect(commitRows([entry])[0]).toMatchObject({ email: null });
      expect(commitRows([entry])[0]).not.toHaveProperty('emailApproved');
    }
  });

  it('keeps offering Keep on a Skip row, so a kept email can be turned off again', () => {
    const skipped = row({ email: 'jane@example', emailApproved: true, choice: 'skip' });
    expect(canApproveUhpImportEmail(skipped)).toBe(true);
  });

  it('keeps offering Keep for plain ASCII oddities', () => {
    for (const email of [
      'jane..doe@example',
      '.jane@example',
      'x!#$%&*/=?^_{|}~y@example',
      'a+b@-example',
    ]) {
      expect(canApproveUhpImportEmail(row({ email }))).toBe(true);
    }
  });
});

describe('rowsAfterUhpImportCommit (a row added while the commit ran)', () => {
  const submitted = [
    row({ clientKey: 'saved', name: 'Saved Row' }),
    row({ clientKey: 'refused', name: 'Refused Row' }),
  ];
  const lateRow = row({ clientKey: 'late', name: 'Late Row', checkState: 'pending' });
  const result: UhpImportCommitResult = {
    batchId: BATCH_ID,
    created: [{ clientKey: 'saved', id: TARGET_ID }],
    updated: [],
    unchanged: [],
    skipped: 0,
    alreadyImported: [],
    conflicts: [{ clientKey: 'refused', reason: 'existing_match', matches: [] }],
    outreachLogged: true,
  };

  it('removes the saved row, keeps the refused one with its reason, and leaves a late row alone', () => {
    const outcome = applyUhpImportCommitResult(submitted, result);
    const current = [...submitted, lateRow];
    const after = rowsAfterUhpImportCommit(current, submitted, outcome);
    expect(after.map((entry) => entry.clientKey)).toEqual(['refused', 'late']);
    expect(after.find((entry) => entry.clientKey === 'refused')?.conflict?.reason).toBe(
      'existing_match'
    );
    // The late row is the very same object: not re-checked, not touched.
    expect(after.find((entry) => entry.clientKey === 'late')).toBe(lateRow);
  });

  it('keeps a late row even when every submitted row was saved', () => {
    const outcome = applyUhpImportCommitResult(submitted.slice(0, 1), {
      ...result,
      conflicts: [],
    });
    const after = rowsAfterUhpImportCommit(
      [submitted[0] as UhpImportReviewRow, lateRow],
      submitted.slice(0, 1),
      outcome
    );
    expect(after).toEqual([lateRow]);
  });

  it('keeps an edit made to a refused row while the request ran', () => {
    const outcome = applyUhpImportCommitResult(submitted, result);
    const edited = editUhpImportRow(submitted[1] as UhpImportReviewRow, { name: 'Renamed' });
    const after = rowsAfterUhpImportCommit(
      [submitted[0] as UhpImportReviewRow, edited],
      submitted,
      outcome
    );
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ clientKey: 'refused', name: 'Renamed' });
  });
});
