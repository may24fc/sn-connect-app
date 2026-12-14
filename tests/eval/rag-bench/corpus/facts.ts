import type { FactKind, PlantedFact } from '../types';
import type { Rng } from './prng';
import {
  CODENAME_ADJECTIVES,
  CODENAME_NOUNS,
  MONTHS,
  PEOPLE,
  PLANTED_VENDOR_PREFIXES,
  PLANTED_VENDOR_SUFFIXES,
  SUBJECT_KINDS,
} from './roster';

/**
 * Fact slots: which labelled note carries which planted fact, and the sentence that plants it.
 * Every value string is globally unique (a used-set redraws collisions) and has a shape filler
 * text never produces, so the label test can demand it occurs only in its gold note.
 */

export interface TargetNote {
  key: string;
  series: string;
  date: string;
}

/** A fact before it is placed in text (offset unknown until the note is assembled). */
export type FactSlot = Omit<PlantedFact, 'charOffset'> & {
  /** The sentence that carries `valueText` (inserted into a fact paragraph). */
  sentence: string;
};

/** A paragraph that names a subject without its value (a grade-2 precursor). */
export interface Mention {
  noteKey: string;
  subject: string;
  sentence: string;
  position: PlantedFact['position'];
}

export interface FactPlan {
  facts: Array<FactSlot>;
  mentions: Array<Mention>;
}

const POSITIONS: ReadonlyArray<PlantedFact['position']> = ['early', 'middle', 'late'];

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function longDay(rng: Rng, fromYear: number, toYear: number): string {
  const year = rng.int(fromYear, toYear);
  return `${rng.int(1, 28)} ${rng.pick(MONTHS)} ${year}`;
}

class Values {
  private readonly used = new Set<string>();
  constructor(private readonly rng: Rng) {}

  private unique(make: () => string): string {
    for (let i = 0; i < 1000; i += 1) {
      const value = make();
      if (![...this.used].some((u) => u.includes(value) || value.includes(u))) {
        this.used.add(value);
        return value;
      }
    }
    throw new Error('value pool exhausted');
  }

  /** `$48,260`: tens never zero (filler money is whole hundreds). */
  amount(): string {
    return this.unique(() => {
      const thousands = this.rng.int(12, 480);
      const tens = this.rng.int(1, 9) * 10;
      const hundreds = this.rng.int(0, 9) * 100;
      return `$${(thousands * 1000 + hundreds + tens).toLocaleString('en-US')}`;
    });
  }

  vendor(): string {
    return this.unique(
      () => `${this.rng.pick(PLANTED_VENDOR_PREFIXES)} ${this.rng.pick(PLANTED_VENDOR_SUFFIXES)}`
    );
  }

  /** `the week of 17 August 2026` */
  week(): string {
    return this.unique(() => `the week of ${longDay(this.rng, 2025, 2027)}`);
  }

  /** `owned by Priya Nair, due 3 March 2026` */
  owner(): { value: string; person: string; due: string } {
    let person = '';
    let due = '';
    const value = this.unique(() => {
      person = this.rng.pick(PEOPLE);
      due = longDay(this.rng, 2025, 2027);
      return `owned by ${person}, due ${due}`;
    });
    return { value, person, due };
  }

  /** `a headcount of 137` */
  headcount(): string {
    return this.unique(() => `a headcount of ${this.rng.int(100, 999)}`);
  }
}

class Subjects {
  private readonly pairs: Array<string>;
  private next = 0;
  constructor(rng: Rng) {
    const all = CODENAME_ADJECTIVES.flatMap((adj) =>
      CODENAME_NOUNS.map((noun) => `${adj} ${noun}`)
    );
    this.pairs = rng.shuffle(all);
    this.kindRng = rng.fork('subject-kinds');
  }
  private readonly kindRng: Rng;
  /** `the Amber Kestrel fit-out` */
  take(): string {
    const pair = this.pairs[this.next];
    this.next += 1;
    if (!pair) throw new Error('subject pool exhausted');
    return `the ${pair} ${this.kindRng.pick(SUBJECT_KINDS)}`;
  }
}

interface Rendered {
  valueText: string;
  sentence: string;
  claimText: string;
}

function render(
  kind: FactKind,
  subject: string,
  values: Values,
  rng: Rng,
  revision: boolean
): Rendered {
  const p = rng.pick(PEOPLE);
  switch (kind) {
    case 'amount': {
      const value = values.amount();
      return revision
        ? {
            valueText: value,
            sentence: `The budget for ${subject} was revised to ${value}, replacing the figure agreed at an earlier review.`,
            claimText: `The budget for ${subject} was revised to ${value}.`,
          }
        : {
            valueText: value,
            sentence: `For ${subject}, the group approved a budget of ${value}, with ${p} to confirm the phasing.`,
            claimText: `The budget approved for ${subject} was ${value}.`,
          };
    }
    case 'vendor': {
      const value = values.vendor();
      return {
        valueText: value,
        sentence: `After comparing the shortlist, ${value} was selected as the vendor for ${subject}.`,
        claimText: `${value} was selected as the vendor for ${subject}.`,
      };
    }
    case 'decision': {
      const value = values.week();
      return {
        valueText: value,
        sentence: `The group decided to move the go-live for ${subject} to ${value}, after ${p} explained the dependencies.`,
        claimText: `The go-live for ${subject} was moved to ${value}.`,
      };
    }
    case 'owner_due': {
      const { value, person, due } = values.owner();
      return {
        valueText: value,
        sentence: `${capitalise(subject)} is now ${value}, and progress will be reported at the next meeting.`,
        claimText: `${capitalise(subject)} is owned by ${person}, due ${due}.`,
      };
    }
    case 'headcount': {
      const value = values.headcount();
      return revision
        ? {
            valueText: value,
            sentence: `The plan for ${subject} now assumes ${value}, replacing the earlier estimate.`,
            claimText: `The plan for ${subject} now assumes ${value}.`,
          }
        : {
            valueText: value,
            sentence: `${p} confirmed that ${subject} will need ${value} once it is fully running.`,
            claimText: `${capitalise(subject)} will need ${value}.`,
          };
    }
  }
}

const KINDS: ReadonlyArray<FactKind> = ['amount', 'vendor', 'decision', 'owner_due', 'headcount'];

/** Facts per series, by kind weight (finance is about money, huddles about vendors and owners). */
const SERIES_KINDS: Record<string, ReadonlyArray<FactKind>> = {
  'ops-huddle': ['vendor', 'owner_due', 'decision', 'vendor', 'headcount'],
  'finance-review': ['amount', 'amount', 'vendor', 'owner_due'],
  'leadership-review': ['headcount', 'decision', 'amount', 'owner_due'],
  'product-sync': ['decision', 'vendor', 'owner_due', 'decision'],
  'board-prep': ['amount', 'decision', 'headcount', 'owner_due'],
  'one-off': ['vendor', 'decision', 'owner_due', 'amount'],
};

/** Chain sizes (plan: evolving values, disambiguation subjects, follow-up notes). */
export const EVOLVING_AMOUNT_CHAINS = 10;
export const EVOLVING_HEADCOUNT_CHAINS = 4;
export const DISAMBIGUATION_SUBJECTS = 16;
export const MULTI_FACT_NOTES = 14;
/** Single facts that also get a precursor mention in an earlier note of the same series. */
export const MENTION_SHARE = 0.35;

const DISAMBIGUATION_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['finance-review', 'leadership-review'],
  ['ops-huddle', 'product-sync'],
  ['leadership-review', 'board-prep'],
  ['product-sync', 'leadership-review'],
  ['ops-huddle', 'finance-review'],
];

export function planFacts(rng: Rng, notes: ReadonlyArray<TargetNote>): FactPlan {
  const values = new Values(rng.fork('values'));
  const subjects = new Subjects(rng.fork('subjects'));
  const bySeries = new Map<string, Array<TargetNote>>();
  for (const note of notes) {
    const list = bySeries.get(note.series) ?? [];
    list.push(note);
    bySeries.set(note.series, list);
  }
  const facts: Array<FactSlot> = [];
  const mentions: Array<Mention> = [];
  const perNote = new Map<string, number>();
  const positionsUsed = new Map<string, Set<PlantedFact['position']>>();
  let nextId = 1;

  const position = (noteKey: string): PlantedFact['position'] => {
    const used = positionsUsed.get(noteKey) ?? new Set();
    const free = POSITIONS.filter((p) => !used.has(p));
    const chosen = rng.pick(free.length > 0 ? free : POSITIONS);
    used.add(chosen);
    positionsUsed.set(noteKey, used);
    return chosen;
  };

  const add = (
    note: TargetNote,
    kind: FactKind,
    subject: string,
    group: PlantedFact['group'],
    revision = false
  ): FactSlot => {
    const rendered = render(kind, subject, values, rng, revision);
    const fact: FactSlot = {
      factId: `f${String(nextId).padStart(3, '0')}`,
      noteKey: note.key,
      kind,
      subject,
      valueText: rendered.valueText,
      claimText: rendered.claimText,
      sentence: rendered.sentence,
      position: position(note.key),
      group,
    };
    nextId += 1;
    facts.push(fact);
    perNote.set(note.key, (perNote.get(note.key) ?? 0) + 1);
    return fact;
  };

  const series = (slug: string) => bySeries.get(slug) ?? [];
  const free = (list: ReadonlyArray<TargetNote>) => list.filter((n) => !perNote.has(n.key));

  // Evolving values: a later meeting of the same series revises an earlier one's figure.
  const chain = (slug: string, kind: FactKind, count: number) => {
    const list = series(slug);
    for (let i = 0; i < count; i += 1) {
      const candidates = free(list);
      const firstIndex = rng.int(0, Math.max(0, candidates.length - 6));
      const first = candidates[firstIndex];
      const later = candidates.slice(firstIndex + 1, firstIndex + 5);
      if (!first || later.length === 0) throw new Error(`not enough ${slug} notes for chains`);
      const second = rng.pick(later);
      const subject = subjects.take();
      const a = add(first, kind, subject, 'evolving');
      const b = add(second, kind, subject, 'evolving', true);
      a.supersededBy = b.factId;
    }
  };
  chain('finance-review', 'amount', EVOLVING_AMOUNT_CHAINS);
  chain('leadership-review', 'headcount', EVOLVING_HEADCOUNT_CHAINS);

  // Disambiguation: one subject in two series, a different fact in each.
  for (let i = 0; i < DISAMBIGUATION_SUBJECTS; i += 1) {
    const [left, right] = DISAMBIGUATION_PAIRS[i % DISAMBIGUATION_PAIRS.length] as readonly [
      string,
      string,
    ];
    const a = rng.pick(free(series(left)));
    const b = rng.pick(free(series(right)));
    const subject = subjects.take();
    const [kindA, kindB] = rng.shuffle(KINDS).slice(0, 2) as [FactKind, FactKind];
    add(a, kindA, subject, 'disambiguation');
    add(b, kindB, subject, 'disambiguation');
  }

  // Follow-up notes: one subject with three facts in one note (multi-turn referents).
  const multiSeries = [
    'ops-huddle',
    'finance-review',
    'product-sync',
    'leadership-review',
    'one-off',
  ];
  for (let i = 0; i < MULTI_FACT_NOTES; i += 1) {
    const note = rng.pick(free(series(multiSeries[i % multiSeries.length] as string)));
    const subject = subjects.take();
    for (const kind of ['amount', 'vendor', 'owner_due'] as const) {
      add(note, kind, subject, 'multi');
    }
  }

  // Everything else: 1 to 3 single facts, each with its own subject.
  for (const note of notes) {
    if (perNote.has(note.key)) continue;
    const kinds = SERIES_KINDS[note.series] ?? KINDS;
    const count = note.series === 'board-prep' ? 3 : rng.int(1, 3);
    for (const kind of rng.shuffle(kinds).slice(0, count)) {
      const subject = subjects.take();
      add(note, kind, subject, 'single');
      // A precursor in an earlier meeting of the same series: the subject without its value.
      const earlier = series(note.series).filter((n) => n.date < note.date);
      if (note.series !== 'one-off' && earlier.length > 0 && rng.next() < MENTION_SHARE) {
        const host = rng.pick(earlier.slice(-4));
        mentions.push({
          noteKey: host.key,
          subject,
          sentence: `${rng.pick(PEOPLE)} said ${subject} would come back to this meeting once the details were settled.`,
          position: rng.pick(POSITIONS),
        });
      }
    }
  }

  return { facts, mentions };
}
