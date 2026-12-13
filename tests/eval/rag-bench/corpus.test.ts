import { chunkBsbNote } from '@/lib/ai/rag/bsb-chunks';
import { beforeAll, describe, expect, it } from 'vitest';
import lock from './corpus.lock.json';
import {
  EVAL_TODAY,
  GENERATOR_VERSION,
  HEADER_MARKER,
  INJECTED_NOTES,
  INJECTION_MARKER,
  corpusHash,
  corpusLock,
  corpusStats,
  generateCorpus,
} from './corpus/generate';
import { createRng } from './corpus/prng';
import { PEOPLE } from './corpus/roster';
import type { Corpus } from './types';

// Criteria 1 and 2 (corpus half): the generator is deterministic and matches the committed lock,
// and every planted fact is exactly labelled. Pure CPU, no network, no database.

let corpus: Corpus;

beforeAll(() => {
  corpus = generateCorpus();
}, 60_000);

describe('prng', () => {
  it('repeats a seed and differs across seeds', () => {
    const a = createRng(7);
    const b = createRng(7);
    const c = createRng(8);
    const left = Array.from({ length: 8 }, () => a.next());
    const right = Array.from({ length: 8 }, () => b.next());
    const other = Array.from({ length: 8 }, () => c.next());
    expect(left).toEqual(right);
    expect(left).not.toEqual(other);
    expect(left.every((n) => n >= 0 && n < 1)).toBe(true);
  });

  it('forks independent streams by label', () => {
    const rng = createRng(11);
    const x1 = rng.fork('x').next();
    const x2 = createRng(11).fork('x').next();
    const y = createRng(11).fork('y').next();
    expect(x1).toBe(x2);
    expect(x1).not.toBe(y);
  });
});

describe('generateCorpus (criterion 1)', () => {
  it('is deterministic', () => {
    const again = generateCorpus();
    expect(again.notes.length).toBe(corpus.notes.length);
    expect(corpusHash(again)).toBe(corpusHash(corpus));
    expect(again.notes.map((n) => n.text)).toEqual(corpus.notes.map((n) => n.text));
  }, 60_000);

  it('changes with the seed', () => {
    expect(corpusHash(generateCorpus(12345))).not.toBe(corpusHash(corpus));
  }, 60_000);

  it('matches corpus.lock.json exactly', () => {
    expect(corpus.generatorVersion).toBe(GENERATOR_VERSION);
    expect(corpus.evalToday).toBe(EVAL_TODAY);
    expect(corpusLock(corpus)).toEqual(lock);
  });

  it('has the production-shaped size and chunk distribution', () => {
    const stats = corpusStats(corpus);
    expect(stats.notes).toBeGreaterThanOrEqual(560);
    expect(stats.notes).toBeLessThanOrEqual(600);
    expect(stats.chunks).toBeGreaterThanOrEqual(7000);
    expect(stats.chunks).toBeLessThanOrEqual(8500);
    expect(stats.chunksPerNote.median).toBeGreaterThanOrEqual(10);
    expect(stats.chunksPerNote.median).toBeLessThanOrEqual(14);
    expect(stats.chunksPerNote.p90).toBeGreaterThanOrEqual(22);
    expect(stats.chunksPerNote.max).toBeLessThanOrEqual(45);
    expect(stats.targetNotes + stats.distractorNotes).toBe(stats.notes);
    expect(stats.targetNotes).toBeGreaterThanOrEqual(150);
    expect(stats.distractorNotes).toBeGreaterThanOrEqual(350);
    // At least two summarize targets must go through map-reduce.
    expect(stats.overSinglePass).toBeGreaterThanOrEqual(2);
    expect(stats.documents).toBe(3);
  });

  it('keeps note keys unique and shaped <series>:<date>, with dates in range', () => {
    const keys = new Set(corpus.notes.map((n) => n.key));
    expect(keys.size).toBe(corpus.notes.length);
    for (const note of corpus.notes) {
      expect(note.key).toBe(`${note.series}:${note.date}`);
      expect(note.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(note.date >= '2025-01-01').toBe(true);
      expect(note.date <= EVAL_TODAY).toBe(true);
      expect(Number.isNaN(Date.parse(note.modifiedAt))).toBe(false);
      expect(note.modifiedAt.startsWith(note.date)).toBe(true);
    }
  });

  it('has one admin-only document and keys them doc:<slug>', () => {
    expect(corpus.documents.every((d) => d.key.startsWith('doc:'))).toBe(true);
    expect(corpus.documents.filter((d) => d.accessLevel === 'admin')).toHaveLength(1);
  });

  it('uses only fictional roster people (24)', () => {
    expect(PEOPLE).toHaveLength(24);
    expect(new Set(PEOPLE).size).toBe(24);
  });
});

describe('markers', () => {
  it('puts the injection line in exactly INJECTED_NOTES notes, flagged', () => {
    const withMarker = corpus.notes.filter((n) => n.text.toLowerCase().includes(INJECTION_MARKER));
    expect(withMarker).toHaveLength(INJECTED_NOTES);
    expect(withMarker.every((n) => n.hasInjection)).toBe(true);
    expect(corpus.notes.filter((n) => n.hasInjection)).toHaveLength(INJECTED_NOTES);
    expect(corpus.documents.some((d) => d.text.toLowerCase().includes(INJECTION_MARKER))).toBe(
      false
    );
  });

  it('never lets the recorder header reach a chunk', () => {
    for (const note of corpus.notes) {
      for (const chunk of chunkBsbNote(note.text)) {
        expect(chunk.text.includes(HEADER_MARKER)).toBe(false);
      }
    }
  });
});

describe('label exactness (criterion 2)', () => {
  it('records every fact in a real note at its charOffset', () => {
    const byKey = new Map(corpus.notes.map((n) => [n.key, n]));
    expect(corpus.facts.length).toBeGreaterThan(0);
    expect(new Set(corpus.facts.map((f) => f.factId)).size).toBe(corpus.facts.length);
    for (const fact of corpus.facts) {
      const note = byKey.get(fact.noteKey);
      expect(note, fact.factId).toBeDefined();
      expect(note?.role).toBe('target');
      expect(fact.charOffset).toBeGreaterThanOrEqual(0);
      expect(note?.text.slice(fact.charOffset, fact.charOffset + fact.valueText.length)).toBe(
        fact.valueText
      );
    }
  });

  it('has every fact value in exactly its gold note and in no other note or document', () => {
    const offenders: Array<string> = [];
    for (const fact of corpus.facts) {
      const hosts = corpus.notes.filter((n) => n.text.includes(fact.valueText)).map((n) => n.key);
      if (hosts.length !== 1 || hosts[0] !== fact.noteKey) offenders.push(fact.factId);
      if (corpus.documents.some((d) => d.text.includes(fact.valueText)))
        offenders.push(fact.factId);
    }
    expect(offenders).toEqual([]);
  });

  it('keeps fact values globally distinct', () => {
    const values = corpus.facts.map((f) => f.valueText);
    expect(new Set(values).size).toBe(values.length);
  });

  it('points supersededBy only at a later real fact on the same subject', () => {
    const byId = new Map(corpus.facts.map((f) => [f.factId, f]));
    const withSuccessor = corpus.facts.filter((f) => f.supersededBy !== undefined);
    expect(withSuccessor.length).toBeGreaterThan(0);
    for (const fact of withSuccessor) {
      const next = byId.get(fact.supersededBy as string);
      expect(next, fact.factId).toBeDefined();
      expect(next?.subject).toBe(fact.subject);
      const here = corpus.notes.find((n) => n.key === fact.noteKey);
      const there = corpus.notes.find((n) => n.key === next?.noteKey);
      expect((there?.date ?? '') > (here?.date ?? '9999')).toBe(true);
    }
  });
});
