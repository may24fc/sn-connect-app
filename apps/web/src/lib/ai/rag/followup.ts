import type { OptionList, OptionRef } from './conversation';

/**
 * Deterministic follow-up shortcut (plan §4.3, as amended by §12 C2).
 *
 * A bare pick ("1", "Number 1", "#2", "option 2 please", "the first one", "the last one") is
 * decided on the message alone, with no extra classification call (no intent or planner model):
 * - with a live list from the immediately previous turn and an index in range, it picks exactly
 *   that option (the turn summarizes it, or looks it up for a topic list, with the list's
 *   origin question as the request);
 * - otherwise (no stored state, purged, redacted, kill switch, a legacy thread, out of range,
 *   an older list, an entry out of scope) it gets `NO_LIST_REPLY`, with no provider call of any
 *   kind (no embedding, search or generation). Searching with "1" is how the original bug
 *   happened.
 * Anything longer is not a bare pick and takes the normal path.
 */

export const NO_LIST_REPLY =
  "I don't have a current list to pick from. Ask again and I'll list the options.";

/** Options lists hold at most 8 entries; two digits still parse so "12" is out of range. */
const DIGIT_PICK =
  /^(?:the\s+)?(?:(?:number|no\.?|option|choice|item)\s*|#\s*)?(\d{1,2})(?:st|nd|rd|th)?(?:\s+one)?(?:\s*,?\s*(?:please|pls|thanks))?\s*[.!]?$/;

const WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'] as const;
const WORD_PICK =
  /^(?:the\s+)?(?:number|no\.?|option|choice|item)\s+(one|two|three|four|five|six|seven|eight)(?:\s*,?\s*(?:please|pls|thanks))?\s*[.!]?$/;

const ORDINALS = [
  'first',
  'second',
  'third',
  'fourth',
  'fifth',
  'sixth',
  'seventh',
  'eighth',
] as const;
const ORDINAL_PICK =
  /^(?:the\s+)?(first|second|third|fourth|fifth|sixth|seventh|eighth|last)(?:\s+(?:one|option|item))?(?:\s*,?\s*(?:please|pls|thanks))?\s*[.!]?$/;

/** A 1-based position, or the last entry of whatever list is live. */
export type OptionChoice = { position: number } | { last: true };

/** Parses a bare pick; null when the message is anything else. */
export function parseOptionChoice(message: string): OptionChoice | null {
  const text = message.trim().toLowerCase().replace(/\s+/g, ' ');
  if (text.length === 0 || text.length > 40) return null;
  const digit = DIGIT_PICK.exec(text);
  if (digit?.[1]) return { position: Number.parseInt(digit[1], 10) };
  const word = WORD_PICK.exec(text);
  if (word?.[1]) return { position: WORDS.indexOf(word[1] as (typeof WORDS)[number]) + 1 };
  const ordinal = ORDINAL_PICK.exec(text);
  if (ordinal?.[1]) {
    if (ordinal[1] === 'last') return { last: true };
    return { position: ORDINALS.indexOf(ordinal[1] as (typeof ORDINALS)[number]) + 1 };
  }
  return null;
}

export type NoListReason = 'no_list' | 'not_previous' | 'out_of_range' | 'unavailable';

export type OptionPick =
  | { type: 'pick'; position: number; ref: OptionRef; list: OptionList }
  | { type: 'no_list'; reason: NoListReason };

/**
 * C2: null when the message is not a bare pick; otherwise the picked option, or `no_list` with
 * a reason (an enum, safe for spans) when there is nothing live to pick from.
 */
export function matchOptionPick(message: string, list: OptionList | null): OptionPick | null {
  const choice = parseOptionChoice(message);
  if (!choice) return null;
  if (!list) return { type: 'no_list', reason: 'no_list' };
  if (list.turnsAgo !== 0) return { type: 'no_list', reason: 'not_previous' };
  const position = 'last' in choice ? list.options.length : choice.position;
  if (position < 1 || position > list.options.length) {
    return { type: 'no_list', reason: 'out_of_range' };
  }
  const ref = list.options[position - 1];
  if (!ref) return { type: 'no_list', reason: 'unavailable' };
  return { type: 'pick', position, ref, list };
}
