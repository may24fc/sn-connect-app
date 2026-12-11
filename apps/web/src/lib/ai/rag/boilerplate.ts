/**
 * D2(a): meeting-note exports open with recorder metadata (date, file id, ASR engine, language,
 * "Transcribed by …"). Those tokens must never reach a prompt or an index. `stripBoilerplate`
 * returns the kept ranges as offsets into the original text, so callers slice the verbatim text
 * (the PR2 chunker uses the same function, keeping chunk offsets valid against `okf.sourceText`).
 */

export interface TextRange {
  start: number;
  end: number;
}

const HEADER_KEYS = [
  'date',
  'time',
  'duration',
  'recorded',
  'recorded by',
  'recorder',
  'recording',
  'recording id',
  'file',
  'file id',
  'file name',
  'filename',
  'source',
  'asr',
  'asr engine',
  'engine',
  'model',
  'language',
  'lang',
  'transcript id',
  'transcription',
  'transcribed',
  'transcribed by',
  'transcribed with',
  'meeting id',
  'device',
  'participants',
  'attendees',
];

const KEY_VALUE = /^\s*([A-Za-z][A-Za-z ._-]{0,30}?)\s*[:=]\s*\S.*$/;
const FREE_HEADER = /^\s*(transcribed|recorded|generated)\s+(by|with|on|using)\b.*$/i;
/** Only the opening block is examined: metadata never sits deep in a note. */
const MAX_HEADER_LINES = 25;

function isHeaderLine(line: string): boolean {
  if (FREE_HEADER.test(line)) return true;
  const match = KEY_VALUE.exec(line);
  if (!match?.[1]) return false;
  const key = match[1]
    .trim()
    .toLowerCase()
    .replace(/[._-]+/g, ' ');
  return HEADER_KEYS.includes(key);
}

/**
 * Drops the leading metadata block (header lines and the blank lines between them). Returns the
 * kept ranges; an empty array when nothing but metadata remains.
 */
export function stripBoilerplate(text: string): Array<TextRange> {
  let offset = 0;
  let keptFrom = 0;
  let lines = 0;
  while (offset < text.length && lines < MAX_HEADER_LINES) {
    const newline = text.indexOf('\n', offset);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(offset, lineEnd);
    const next = newline === -1 ? text.length : newline + 1;
    if (line.trim() === '') {
      offset = next;
      continue;
    }
    if (!isHeaderLine(line)) break;
    lines += 1;
    offset = next;
    keptFrom = next;
  }
  // Skip blank lines after the header so the kept text starts at content.
  while (keptFrom < text.length && /\s/.test(text[keptFrom] ?? '')) keptFrom += 1;
  return keptFrom < text.length ? [{ start: keptFrom, end: text.length }] : [];
}

/** The verbatim text of the kept ranges, joined by a blank line. */
export function keptText(text: string, ranges: ReadonlyArray<TextRange>): string {
  return ranges.map((range) => text.slice(range.start, range.end)).join('\n\n');
}
