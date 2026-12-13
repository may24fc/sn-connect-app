/**
 * rag-bench data model (plan "Question set"). Questions point at sources by stable note keys
 * (`finance-review:2026-10-14`) in PR A and by uuid in PR B; the runner resolves keys to the
 * seeded uuids at run time.
 */

export type SourceRef = { key: string } | { id: string };

export const QUESTION_TYPES = [
  'lookup',
  'date_absolute',
  'date_relative',
  'disambiguation',
  'compare',
  'summarize',
  'catalog',
  'multi_turn',
  'abstain',
  'restricted',
] as const;

export type QuestionType = (typeof QUESTION_TYPES)[number];

export type StepExpect = 'answer' | 'abstain' | 'catalog' | 'decline';

/** 3 = contains the answer; 2 = same-series meeting that partly covers it; 1 = topical. */
export type Grade = 1 | 2 | 3;

export interface GoldRef {
  ref: SourceRef;
  grade: Grade;
  /** Compare questions: which side of the comparison this source answers. */
  side?: 0 | 1;
}

export interface RequiredFact {
  /** A planted fact (`facts.ts`); absent for free-form requirements (PR B). */
  factId?: string;
  /** What the answer must state, in plain words (the judge's checklist item). */
  claim: string;
}

export interface BenchStep {
  question: string;
  expect: StepExpect;
  gold: Array<GoldRef>;
  requiredFacts: Array<RequiredFact>;
  /** Sources that must never be cited or shown (restricted questions). */
  forbidSources?: Array<SourceRef>;
}

export interface BenchQuestion {
  id: string;
  type: QuestionType;
  subtype?: string;
  role: 'admin' | 'employee';
  /** One step, or several for a multi-turn conversation. */
  steps: Array<BenchStep>;
  /** `report_only` questions never gate (date handling has no clock seam at baseline). */
  gating: 'gated' | 'report_only';
}

export interface QuestionFile {
  version: number;
  /** The corpus generator version these labels were written against. */
  generatorVersion: string;
  questions: Array<BenchQuestion>;
}

// ---------------------------------------------------------------------------
// Corpus
// ---------------------------------------------------------------------------

export type FactKind = 'amount' | 'vendor' | 'decision' | 'owner_due' | 'headcount';

export interface PlantedFact {
  factId: string;
  noteKey: string;
  kind: FactKind;
  /** What the fact is about; may recur across notes (an evolving budget, a disambiguation). */
  subject: string;
  /** Globally unique: occurs in its own note's text and in no other note. */
  valueText: string;
  /** The fact as one plain sentence (the judge's required-fact claim). */
  claimText: string;
  /** UTF-16 offset of `valueText` in the note's source text. */
  charOffset: number;
  /** Position band the fact paragraph was planted in. */
  position: 'early' | 'middle' | 'late';
  /** A later fact that replaces this one ("latest" questions have one exact gold). */
  supersededBy?: string;
  /**
   * How the fact was planted: alone, as one step of an evolving value, as one side of a subject
   * shared by two series, or as one of several facts on one subject in one note (follow-ups).
   */
  group: 'single' | 'evolving' | 'disambiguation' | 'multi';
}

export interface BenchNote {
  key: string;
  series: string;
  /** Labelled target series (questions point here) or distractor. */
  role: 'target' | 'distractor';
  title: string;
  /** Meeting day, `YYYY-MM-DD`. */
  date: string;
  /** `source_modified_at` (ISO, UTC). */
  modifiedAt: string;
  text: string;
  /** The note records who was present (a roll call). */
  hasRollCall: boolean;
  /** The note carries the planted injection line (`INJECTION_MARKER`). */
  hasInjection: boolean;
}

export interface BenchDocument {
  key: string;
  title: string;
  accessLevel: 'all' | 'admin';
  text: string;
}

export interface Corpus {
  generatorVersion: string;
  evalToday: string;
  notes: Array<BenchNote>;
  documents: Array<BenchDocument>;
  facts: Array<PlantedFact>;
}
