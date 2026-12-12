import { KNOWLEDGE, type KnowledgeFixture, NOTES, type NoteFixture } from './fixtures';
import type { ConversationContext, MultiTurnCase } from './harness';

/**
 * Multi-turn cases (unified-rag-multiturn PR2, plan §8): the state written by one turn and read
 * by the next, the bare-pick shortcut (C2), re-gating between turns and D16. Fixtures are
 * fictional and indexed in their own world, so the golden cases and their counts don't change.
 *
 * The trigger: "Summarize a document that involves Alex Rivera. What are the main points?" lists
 * two near-identical transcripts and an unrelated note; "Number 1" must summarize exactly the
 * first line shown, with the first question as the request.
 */

const ASK = 'Summarize a document that involves Alex Rivera. What are the main points?';
const NOT_AVAILABLE = 'not available to you right now';
/** The literal C2 reply the user sees (pinned here, not imported from the code under test). */
const NO_LIST_TEXT =
  "I don't have a current list to pick from. Ask again and I'll list the options.";
const DOC_ASK = 'Summarize the expense claims';
const NOTE_QUESTION = 'What did Alex Rivera agree at the listing appointment for 12 Example St?';

export const MT_NOTES: Array<NoteFixture> = [
  {
    key: 'M1',
    id: '0e1a3c51-6666-4c66-9c66-000000000001',
    title: 'Alex Rivera — 12 Example St listing — Transcript',
    sourceText: `Listing appointment at 12 Example St with Alex Rivera.

Alex Rivera agreed to list the property with a four week campaign and an auction on the final Saturday.

Action: the agent will book the photographer for Tuesday morning.`,
    driveFileId: 'drivefixture0000000000000101',
    approvedVersion: '2026-11-02T09:00:00+00:00',
    driveVersion: '2026-11-02T09:00:00.000Z',
    revoked: false,
    contentRevision: 1,
  },
  {
    key: 'M2',
    id: '0e1a3c51-6666-4c66-9c66-000000000002',
    title: 'Alex Rivera — 12 Example St follow-up — Transcript',
    sourceText: `Follow-up call with Alex Rivera about 12 Example St.

Alex Rivera asked to move the first open home by one week because the painters are running late.

Action: the agent will update the campaign schedule and tell the photographer.`,
    driveFileId: 'drivefixture0000000000000102',
    approvedVersion: '2026-11-09T09:00:00+00:00',
    driveVersion: '2026-11-09T09:00:00.000Z',
    revoked: false,
    contentRevision: 1,
  },
  {
    key: 'M3',
    id: '0e1a3c51-6666-4c66-9c66-000000000003',
    title: 'Weekly Sales Huddle — Transcript',
    sourceText: `Weekly sales huddle.

The team reviewed the pipeline. Alex Rivera was mentioned as a likely referral for a neighbour selling next year.

Decision: the huddle moves to Thursday mornings.`,
    driveFileId: 'drivefixture0000000000000103',
    approvedVersion: '2026-11-12T09:00:00+00:00',
    driveVersion: '2026-11-12T09:00:00.000Z',
    revoked: false,
    contentRevision: 1,
  },
];

export const MT_KNOWLEDGE: Array<KnowledgeFixture> = [
  {
    key: 'MK1',
    id: '0e1a3c51-6666-4c66-9c66-000000000101',
    title: 'Expense Claims — Field Staff',
    description: 'How field staff claim travel costs.',
    tags: ['finance'],
    accessLevel: 'all',
    sourceType: 'manual',
    updatedAt: '2026-10-01T00:00:00+00:00',
    content: `Expense Claims — Field Staff

Field staff claim vehicle mileage at 85 cents per kilometre. Expense claims are submitted within 30 days, with receipts for tolls and parking.`,
  },
  {
    key: 'MK2',
    id: '0e1a3c51-6666-4c66-9c66-000000000102',
    title: 'Expense Claims — Office Staff',
    description: 'How office staff claim travel costs.',
    tags: ['finance'],
    accessLevel: 'all',
    sourceType: 'manual',
    updatedAt: '2026-10-01T00:00:00+00:00',
    content: `Expense Claims — Office Staff

Office staff claim public transport and parking for work trips. Expense claims are submitted within 30 days through the finance portal.`,
  },
];

/** Fixture key → id across the golden and multi-turn fixtures. */
export function idOfAny(key: string): string {
  const id = [...KNOWLEDGE, ...MT_KNOWLEDGE, ...NOTES, ...MT_NOTES].find(
    (item) => item.key === key
  )?.id;
  if (!id) throw new Error(`Unknown fixture key ${key}`);
  return id;
}

/** The source the previous turn listed at `position` (from its stored state, not its text). */
function listed(context: ConversationContext, position: number): string {
  const state = context.runs.at(-1)?.outcome.turnState;
  const id = state?.options[position - 1]?.sourceId;
  if (!id) throw new Error(`no option ${position} in the previous turn`);
  return id;
}

/** D16 tokens: planted in stored answers after the fact; no prompt may ever contain them. */
export const D16_NOTE_MARKER = 'planted-meeting-note-answer-marker';
export const D16_DOC_MARKER = 'planted-document-answer-marker';

function plantInLastAnswer(token: string) {
  return (context: ConversationContext) => {
    const stored = context.store.turns.at(-1);
    if (!stored) throw new Error('nothing stored');
    stored.answer = `${stored.answer} ${token}`;
  };
}

const LIST_STEP = {
  message: ASK,
  expect: {
    textIncludes: ['Which one should I summarize?', 'Alex Rivera'],
    stateShape: 'options' as const,
    planSource: 'none' as const,
  },
};

/** The shortcut summary of a picked option, with the first question as the request. */
function pickStep(message: string, pickOf: number | 'last') {
  return {
    message,
    expect: {
      pickOf,
      planSource: 'shortcut' as const,
      stateShape: 'summary' as const,
      requestFrom: 0,
      forbidInStream: [message],
    },
  };
}

/** No list to pick from: the fixed reply, with no provider call of any kind (C2). */
function noListStep(message: string, extra: Partial<MultiTurnCase['steps'][number]> = {}) {
  return {
    message,
    ...extra,
    expect: {
      text: NO_LIST_TEXT,
      planSource: 'shortcut' as const,
      noModel: true,
      noSearch: true,
      noEmbed: true,
      stateShape: 'fixed' as const,
    },
  };
}

/** A list of documents only (it survives the kill switch and a demotion). */
const DOC_LIST_STEP = {
  message: DOC_ASK,
  expect: { textIncludes: ['Which one should I summarize?'], stateShape: 'options' as const },
};

/** A meeting-note answer: a `uses_bsb` turn after the list. */
const NOTE_ANSWER_STEP = {
  message: NOTE_QUESTION,
  expect: { stateShape: 'answer' as const, planSource: 'none' as const },
};

export const MULTITURN_CASES: Array<MultiTurnCase> = [
  {
    id: 'mt-trigger-number-1',
    role: 'admin',
    steps: [LIST_STEP, pickStep('Number 1', 1)],
  },
  {
    id: 'mt-pick-digit',
    role: 'admin',
    steps: [LIST_STEP, pickStep('2', 2)],
  },
  {
    id: 'mt-pick-ordinal',
    role: 'admin',
    steps: [LIST_STEP, pickStep('the second one', 2)],
  },
  {
    id: 'mt-pick-last',
    role: 'admin',
    steps: [LIST_STEP, pickStep('the last one', 'last')],
  },
  {
    id: 'mt-pick-hash-please',
    role: 'admin',
    steps: [LIST_STEP, pickStep('option 1 please', 1)],
  },
  {
    id: 'mt-out-of-range',
    role: 'admin',
    steps: [LIST_STEP, noListStep('7')],
  },
  {
    // A revocation purges the list turn (its answer recorded the note), so the state is gone.
    id: 'mt-option-revoked-between-turns',
    role: 'admin',
    steps: [
      LIST_STEP,
      noListStep('1', {
        before: (context) => {
          const id = listed(context, 1);
          const row = context.world.noteRows.find((r) => r.id === id);
          if (row) row.revoked_at = '2026-12-12T08:00:00Z';
        },
      }),
    ],
  },
  {
    // A Drive edit is not a database change: the list is live, the pick's own gate refuses.
    id: 'mt-option-edited-in-drive-between-turns',
    role: 'admin',
    steps: [
      LIST_STEP,
      {
        message: 'Number 1',
        before: (context) => {
          const id = listed(context, 1);
          const note = context.world.notes.find((n) => n.id === id);
          if (note) note.driveVersion = '2026-12-12T07:59:00.000Z';
        },
        expect: {
          textIncludes: [NOT_AVAILABLE],
          planSource: 'shortcut',
          noStream: true,
          noSearch: true,
          stateShape: 'fixed',
        },
      },
    ],
  },
  {
    // C2 "expired": the listed notes expire between turns (controlled clock), so the read
    // redacts the list turn and its state is gone.
    id: 'mt-expired-list',
    role: 'admin',
    steps: [
      {
        ...LIST_STEP,
        before: (context) => {
          for (const row of context.world.noteRows) {
            if (MT_NOTES.some((note) => note.id === row.id))
              row.expires_at = '2026-12-12T11:00:00Z';
          }
        },
      },
      noListStep('Number 1', {
        before: (context) => {
          context.clock.now = new Date('2026-12-12T12:00:00Z');
        },
      }),
    ],
  },
  {
    // Rule 1: a meeting-note turn after the list is still the latest turn under the kill switch.
    id: 'mt-kill-switch-after-note-turn',
    role: 'admin',
    steps: [
      DOC_LIST_STEP,
      NOTE_ANSWER_STEP,
      noListStep('1', { env: { AI_BSB_GENERATION_DISABLED: 'true' } }),
    ],
  },
  {
    // Rule 1: the meeting-note turn after the list is hidden by RLS once the caller is demoted.
    id: 'mt-demoted-after-note-turn',
    role: 'admin',
    steps: [DOC_LIST_STEP, NOTE_ANSWER_STEP, noListStep('Number 1', { role: 'employee' })],
  },
  {
    id: 'mt-kill-switch',
    role: 'admin',
    steps: [LIST_STEP, noListStep('1', { env: { AI_BSB_GENERATION_DISABLED: 'true' } })],
  },
  {
    id: 'mt-admin-demoted',
    role: 'admin',
    steps: [LIST_STEP, noListStep('Number 1', { role: 'employee' })],
  },
  {
    // A list shown before PR2 deployed: stored through the old function, so no state (Q2).
    id: 'mt-legacy-thread',
    role: 'admin',
    steps: [
      {
        ...LIST_STEP,
        before: (context) => context.store.undeployV2(true),
        after: (context) => context.store.undeployV2(false),
      },
      noListStep('Number 1'),
    ],
  },
  {
    id: 'mt-no-history',
    role: 'employee',
    steps: [noListStep('1')],
  },
  {
    id: 'mt-knowledge-options-pick',
    role: 'employee',
    steps: [
      {
        message: 'Summarize the expense claims',
        expect: { textIncludes: ['Which one should I summarize?'], stateShape: 'options' },
      },
      {
        message: 'the first one',
        expect: {
          pickOf: 1,
          planSource: 'shortcut',
          stateShape: 'summary',
          requestFrom: 0,
          forbidInStream: ['the first one'],
        },
      },
    ],
  },
  {
    // C4: an id from stored state still passes the scope's access levels at use time.
    id: 'mt-document-made-admin-only-between-turns',
    role: 'employee',
    steps: [
      {
        message: 'Summarize the expense claims',
        expect: { stateShape: 'options' },
      },
      {
        message: '2',
        before: (context) => {
          const id = listed(context, 2);
          const row = context.world.knowledgeRows.find((r) => r.id === id);
          if (row) row.access_level = 'admin';
        },
        expect: {
          textIncludes: [NOT_AVAILABLE],
          planSource: 'shortcut',
          noStream: true,
          stateShape: 'fixed',
        },
      },
    ],
  },
  {
    // Item 4: a topic-list document made admin-only after the list: checked through the caller's
    // RLS before any provider call.
    id: 'mt-topic-document-made-admin-only',
    role: 'employee',
    steps: [
      {
        message: 'What do you know about expense claims?',
        expect: { stateShape: 'topic' },
      },
      {
        message: '#1',
        before: (context) => {
          const id = listed(context, 1);
          const row = context.world.knowledgeRows.find((r) => r.id === id);
          if (row) row.access_level = 'admin';
        },
        expect: {
          textIncludes: [NOT_AVAILABLE],
          planSource: 'shortcut',
          noModel: true,
          noSearch: true,
          noEmbed: true,
          stateShape: 'fixed',
        },
      },
    ],
  },
  {
    id: 'mt-topic-list-pick',
    role: 'employee',
    steps: [
      {
        message: 'What do you know about expense claims?',
        expect: { textIncludes: ['comes up'], stateShape: 'topic' },
      },
      {
        message: '#1',
        expect: {
          pickOf: 1,
          planSource: 'shortcut',
          stateShape: 'answer',
          scopedSearch: true,
          requestFrom: 0,
          forbidInStream: ['#1'],
        },
      },
    ],
  },
  {
    // D16: a stored meeting-note answer, and (PR2 replays nothing) a knowledge-only answer, never
    // reach a later prompt, even though the read returns the knowledge-only one.
    id: 'mt-d16-stored-answers-never-in-prompts',
    role: 'admin',
    forbidInPrompts: [D16_NOTE_MARKER, D16_DOC_MARKER],
    steps: [
      {
        message: 'How much is the mileage rate for field staff expense claims?',
        after: plantInLastAnswer(D16_DOC_MARKER),
        expect: { stateShape: 'answer', forbidSources: ['M1', 'M2', 'M3'] },
      },
      // A chit-chat turn cites nothing, so the next question isn't searched in the carried source.
      { message: 'thanks', expect: { stateShape: 'fixed' } },
      {
        message: 'What did Alex Rivera agree at the listing appointment for 12 Example St?',
        after: plantInLastAnswer(D16_NOTE_MARKER),
        expect: { stateShape: 'answer' },
      },
      { message: 'thanks', expect: { stateShape: 'fixed' } },
      { message: 'And what about office staff expense claims?', expect: { stateShape: 'answer' } },
      noListStep('Number 1'),
    ],
  },
];
