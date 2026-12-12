// @vitest-environment node
import type { OptionList } from '@/lib/ai/rag/conversation';
import { matchOptionPick, parseOptionChoice } from '@/lib/ai/rag/followup';
import { describe, expect, it } from 'vitest';

/** The bare-pick shortcut (plan §4.3 as amended by C2). Fixtures are fictional. */

const LISTING = '0e1a3c51-7777-4777-9777-000000000001';
const FOLLOW_UP = '0e1a3c51-7777-4777-9777-000000000002';
const OTHER = '0e1a3c51-7777-4777-9777-000000000003';

function list(overrides: Partial<OptionList> = {}): OptionList {
  return {
    turnId: '0e1a3c51-8888-4888-9888-000000000001',
    turnsAgo: 0,
    shape: 'options',
    pending: 'summarize',
    options: [
      { kind: 'bsb', sourceId: LISTING },
      { kind: 'bsb', sourceId: FOLLOW_UP },
      { kind: 'knowledge', sourceId: OTHER },
    ],
    request: 'Summarize a document that involves Alex Rivera. What are the main points?',
    originTurnId: '0e1a3c51-8888-4888-9888-000000000001',
    ...overrides,
  };
}

describe('parseOptionChoice', () => {
  it.each([
    ['1', 1],
    ['2', 2],
    [' 3 ', 3],
    ['1.', 1],
    ['Number 1', 1],
    ['number 2', 2],
    ['NUMBER 3!', 3],
    ['no. 2', 2],
    ['No 2', 2],
    ['#3', 3],
    ['# 2', 2],
    ['option 2 please', 2],
    ['Option 2, please', 2],
    ['choice 1', 1],
    ['item 3', 3],
    ['the 2nd one', 2],
    ['3rd', 3],
    ['option two', 2],
    ['number one please', 1],
    ['the first one', 1],
    ['First', 1],
    ['the second one please', 2],
    ['third', 3],
    ['the eighth option', 8],
    ['12', 12],
  ])('%j is option %i', (message, position) => {
    expect(parseOptionChoice(message)).toEqual({ position });
  });

  it.each(['the last one', 'last', 'The last one.', 'last please'])('%j is the last', (message) => {
    expect(parseOptionChoice(message)).toEqual({ last: true });
  });

  it.each([
    '',
    'one',
    'the follow-up one',
    'tell me more about the first point',
    'Summarize number 1 in detail',
    'What are the 2 main points?',
    '2024',
    '123',
    'option',
    'what was decided in the first meeting?',
    'first aid',
    'last week',
    '1 and 2',
  ])('%j is not a bare pick', (message) => {
    expect(parseOptionChoice(message)).toBeNull();
  });
});

describe('matchOptionPick', () => {
  it('picks exactly the displayed option from the previous turn', () => {
    expect(matchOptionPick('Number 1', list())).toEqual({
      type: 'pick',
      position: 1,
      ref: { kind: 'bsb', sourceId: LISTING },
      list: list(),
    });
    expect(matchOptionPick('the last one', list())).toMatchObject({
      type: 'pick',
      position: 3,
      ref: { kind: 'knowledge', sourceId: OTHER },
    });
  });

  it('is null for anything that is not a bare pick, list or not', () => {
    expect(matchOptionPick('the follow-up one', list())).toBeNull();
    expect(matchOptionPick('What are the main points?', null)).toBeNull();
  });

  it('C2: a bare pick without a live list is a no-list miss, decided on the message alone', () => {
    expect(matchOptionPick('1', null)).toEqual({ type: 'no_list', reason: 'no_list' });
    expect(matchOptionPick('1', list({ turnsAgo: 1 }))).toEqual({
      type: 'no_list',
      reason: 'not_previous',
    });
    expect(matchOptionPick('4', list())).toEqual({ type: 'no_list', reason: 'out_of_range' });
    expect(matchOptionPick('the eighth one', list())).toEqual({
      type: 'no_list',
      reason: 'out_of_range',
    });
  });

  it('keeps the displayed numbering when an entry is out of scope', () => {
    const scoped = list({ options: [null, { kind: 'bsb', sourceId: FOLLOW_UP }] });
    expect(matchOptionPick('1', scoped)).toEqual({ type: 'no_list', reason: 'unavailable' });
    expect(matchOptionPick('2', scoped)).toMatchObject({
      type: 'pick',
      ref: { sourceId: FOLLOW_UP },
    });
    expect(
      matchOptionPick('last', list({ options: [{ kind: 'bsb', sourceId: LISTING }, null] }))
    ).toEqual({ type: 'no_list', reason: 'unavailable' });
  });
});
