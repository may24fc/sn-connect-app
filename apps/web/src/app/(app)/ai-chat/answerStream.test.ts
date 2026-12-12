import type { StreamEvent, StreamSource } from '@/lib/ai/rag/stream-events';
import { describe, expect, it } from 'vitest';
import { allowedLinkHrefs } from './answerLinks';
import {
  answerKindsLabel,
  appendDelta,
  applyStreamEvent,
  failDraft,
  isDraft,
  stopAnswer,
} from './answerStream';
import { type Message, hasBsbContent, parseMessage } from './chatTypes';

const SOURCE_ID = '33333333-3333-4333-8333-333333333333';
const source = (n: number, overrides: Partial<StreamSource> = {}): StreamSource => ({
  n,
  kind: 'knowledge',
  sourceId: SOURCE_ID,
  title: `Source ${n}`,
  locator: '',
  ...overrides,
});
const blank = (): Message => ({ id: 'a', role: 'assistant', content: '' });
const sourcesEvent = (...sources: StreamSource[]): StreamEvent => ({ type: 'sources', sources });

describe('answer draft lifecycle', () => {
  it('is a draft from the first delta until citations-final', () => {
    let answer = appendDelta(blank(), 'Ten days [1].');
    expect(isDraft(answer)).toBe(true);
    expect(answer.validCitations).toBeUndefined();
    answer = applyStreamEvent(answer, sourcesEvent(source(1)));
    answer = applyStreamEvent(answer, { type: 'citations-final', valid: [1], removed: [] });
    expect(isDraft(answer)).toBe(false);
    expect(answer.validCitations).toEqual([1]);
    expect(answer.content).toBe('Ten days [1].');
  });

  it('replaces the draft whole with the server text, never a mix', () => {
    let answer = appendDelta(blank(), 'A confident answer with [7] a bad marker.');
    answer = applyStreamEvent(answer, sourcesEvent(source(1)));
    answer = applyStreamEvent(answer, {
      type: 'citations-final',
      valid: [],
      removed: [7],
      replaceText: 'I could not find that in the sources you can access.',
    });
    expect(answer.content).toBe('I could not find that in the sources you can access.');
    expect(answer.validCitations).toEqual([]);
  });

  it('keeps only valid numbers that match a source the server sent', () => {
    let answer = appendDelta(blank(), 'x [1] [2]');
    answer = applyStreamEvent(answer, sourcesEvent(source(1)));
    answer = applyStreamEvent(answer, { type: 'citations-final', valid: [1, 2], removed: [] });
    expect(answer.validCitations).toEqual([1]);
  });

  it('ignores a delta that arrives after the answer is final', () => {
    let answer = appendDelta(blank(), 'Final.');
    answer = applyStreamEvent(answer, { type: 'citations-final', valid: [], removed: [] });
    expect(appendDelta(answer, ' late').content).toBe('Final.');
  });

  it('shows the status line only until text arrives', () => {
    let answer = applyStreamEvent(blank(), {
      type: 'status',
      phase: 'searching',
      label: 'Searching 3 sources…',
    });
    expect(answer.statusLine?.label).toBe('Searching 3 sources…');
    answer = appendDelta(answer, 'Hello');
    expect(answer.statusLine).toBeUndefined();
    // A late status frame does not bring the line back over written text.
    answer = applyStreamEvent(answer, { type: 'status', phase: 'writing', label: 'Writing…' });
    expect(answer.statusLine).toBeUndefined();
  });

  it('clears a draft on an error frame and keeps nothing that looks like an answer', () => {
    const answer = applyStreamEvent(appendDelta(blank(), 'half an ans'), {
      type: 'error',
      code: 'timeout',
      message: 'The answer took too long. Please try again.',
    });
    expect(answer.content).toBe('');
    expect(answer.status).toBe('error');
    expect(answer.errorMessage).toBe('The answer took too long. Please try again.');
    expect(isDraft(answer)).toBe(true);
  });

  it('clears a draft for a dropped stream', () => {
    const answer = failDraft(appendDelta(blank(), 'half'), 'The connection was interrupted.');
    expect(answer.content).toBe('');
    expect(answer.status).toBe('error');
  });

  it('keeps a validated answer when an error follows it', () => {
    let answer = appendDelta(blank(), 'Final answer.');
    answer = applyStreamEvent(answer, { type: 'citations-final', valid: [], removed: [] });
    answer = failDraft(answer, 'Something went wrong while answering. Please try again.');
    expect(answer.content).toBe('Final answer.');
    expect(answer.status).toBe('error');
  });

  it('keeps the partial text on Stop and leaves it an unchecked draft', () => {
    const answer = stopAnswer(appendDelta(blank(), 'partial'));
    expect(answer.status).toBe('aborted');
    expect(answer.content).toBe('partial');
    expect(isDraft(answer)).toBe(true);
  });

  it('does not treat a v1 answer as a draft', () => {
    expect(isDraft({ id: 'a', role: 'assistant', content: 'Legacy answer [1]' })).toBe(false);
  });

  it('does not change on meta and done frames', () => {
    const answer = appendDelta(blank(), 'x');
    const meta: StreamEvent = {
      type: 'meta',
      threadId: SOURCE_ID,
      turnId: SOURCE_ID,
    };
    expect(applyStreamEvent(answer, meta)).toBe(answer);
  });
});

describe('answer kind label', () => {
  it('lists the kinds in order of first source, without repeats', () => {
    const answer: Message = {
      ...blank(),
      sources: [
        source(1, { kind: 'knowledge' }),
        source(2, { kind: 'bsb' }),
        source(3, { kind: 'knowledge' }),
      ],
    };
    expect(answerKindsLabel(answer)).toBe('Documents · Meeting notes');
  });

  it('has no label without sources', () => {
    expect(answerKindsLabel(blank())).toBeNull();
  });
});

describe('allowedLinkHrefs', () => {
  it('collects exact URLs from titles and locators only', () => {
    const allowed = allowedLinkHrefs([
      source(1, { title: 'Guide: https://docs.example.test/guide' }),
      source(2, { title: 'Plain title', locator: 'see http://wiki.example.test/a?b=1#c.' }),
    ]);
    expect(allowed.has('https://docs.example.test/guide')).toBe(true);
    expect(allowed.has('http://wiki.example.test/a?b=1#c.')).toBe(true);
    expect(allowed.has('http://wiki.example.test/a?b=1#c')).toBe(true);
  });

  it('is empty when no source names a URL, so every link in the answer is inert', () => {
    expect(allowedLinkHrefs([source(1), source(2, { locator: 'Section 3' })]).size).toBe(0);
  });

  it('does not allow a URL that merely shares a prefix with an allowed one', () => {
    const allowed = allowedLinkHrefs([source(1, { title: 'https://docs.example.test/guide' })]);
    expect(allowed.has('https://docs.example.test/guide/extra')).toBe(false);
    expect(allowed.has('https://docs.example.test')).toBe(false);
  });
});

describe('reloaded v2 turns', () => {
  const row = {
    id: 't1:answer',
    role: 'assistant',
    content: 'Ten days [1].',
    answerVersion: 2,
    sources: [
      { n: 1, kind: 'knowledge', sourceId: SOURCE_ID, title: 'Leave policy', locator: 'p. 2' },
    ],
  };

  it('is final: its markers count as valid when the server gives no list', () => {
    const message = parseMessage(row, 'unified');
    expect(message?.v2).toBe(true);
    expect(message?.sources).toHaveLength(1);
    expect(message?.validCitations).toEqual([1]);
    expect(message && isDraft(message)).toBe(false);
  });

  it('uses the server list of valid numbers when there is one', () => {
    const message = parseMessage({ ...row, validCitations: [] }, 'unified');
    expect(message?.validCitations).toEqual([]);
  });

  it('drops sources that are not in the v2 shape instead of trusting them', () => {
    const message = parseMessage(
      { ...row, sources: [{ n: 1, kind: 'knowledge', title: 'No id or locator' }] },
      'unified'
    );
    expect(message?.sources).toEqual([]);
    expect(message?.validCitations).toEqual([]);
  });

  it('leaves legacy turns alone', () => {
    const message = parseMessage({ id: 'a', role: 'assistant', content: 'Old' }, 'unified');
    expect(message?.v2).toBeUndefined();
    expect(message?.sources).toBeUndefined();
  });

  it('counts a meeting-note source as Business Second Brain content (cache removal on leave)', () => {
    const message = parseMessage(
      { ...row, sources: [{ ...row.sources[0], kind: 'bsb' }] },
      'unified'
    );
    expect(message && hasBsbContent([message])).toBe(true);
  });
});
