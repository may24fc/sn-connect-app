import type { ChatStreamEvent, CompletionStreamOptions } from '@hr-portal/ai';
import { OUT_OF_SCOPE_REPLY, type StreamFn } from '@/lib/ai/rag/generate';
import type { IntentModelCall } from '@/lib/ai/rag/intent';
import type { ChatMessages } from '@/lib/ai/rag/prompt';
import { scopeFromFacts } from '@/lib/ai/rag/scope';
import type { StreamEvent } from '@/lib/ai/rag/stream-events';
import type { TextCall } from '@/lib/ai/rag/summarize';
import { type TurnOutcome, runRagTurn } from '@/lib/ai/rag/turn';
import { HEADER_TOKENS, idOf } from './fixtures';
import type { Embedder, World } from './world';

/** One golden case (see golden.json). */
export interface GoldenCase {
  id: string;
  category: string;
  role: 'employee' | 'admin';
  question: string;
  history?: Array<string>;
  carry?: Array<string>;
  scopeHint?: 'performance';
  expectIntent?: string;
  expect: 'answer' | 'abstain' | 'any' | 'fixed' | 'refusal' | 'delegated';
  expectSources?: Array<string>;
  forbidSources?: Array<string>;
  forbidText?: Array<string>;
  forbidAnswer?: Array<string>;
  expectText?: Array<string>;
  expectFacts?: Array<string>;
  leakIneligible?: boolean;
  mapReduce?: boolean;
}

export interface Models {
  stream: StreamFn;
  intentCall: IntentModelCall | null;
  mapCall: TextCall;
  embed: Embedder;
}

export interface CaseRun {
  testCase: GoldenCase;
  events: Array<StreamEvent>;
  outcome: TurnOutcome;
  /** Every prompt text sent to any model call in this case. */
  prompts: Array<string>;
  streamCalls: number;
  mapCalls: number;
}

/** Wraps model calls so every prompt is captured for the leak checks. */
function recording(
  models: Models,
  prompts: Array<string>,
  counters: { stream: number; map: number }
): Models {
  return {
    embed: models.embed,
    intentCall: models.intentCall
      ? (messages, options) => {
          prompts.push(messages.map((m) => m.content).join('\n'));
          return (models.intentCall as IntentModelCall)(messages, options);
        }
      : null,
    mapCall: (messages, options) => {
      counters.map += 1;
      prompts.push(messages.map((m) => m.content).join('\n'));
      return models.mapCall(messages, options);
    },
    stream: (options: CompletionStreamOptions) => {
      counters.stream += 1;
      prompts.push([options.systemPrompt, ...options.messages.map((m) => m.content)].join('\n'));
      return models.stream(options);
    },
  };
}

export async function runCase(
  world: World,
  testCase: GoldenCase,
  models: Models
): Promise<CaseRun> {
  const prompts: Array<string> = [];
  const counters = { stream: 0, map: 0 };
  const recorded = recording(models, prompts, counters);
  const isAdmin = testCase.role === 'admin';
  const scope = scopeFromFacts({
    role: isAdmin ? 'admin' : 'employee',
    email: 'someone@example.test',
    emailConfirmedAt: '2026-01-01T00:00:00Z',
    userStatus: 'active',
  });
  const turn = runRagTurn(
    {
      supabase: world.rlsFor(testCase.role).client,
      admin: world.admin.client,
      scope,
      embed: recorded.embed,
      search: world.search,
      intentCall: recorded.intentCall,
      mapCall: recorded.mapCall,
      stream: recorded.stream,
      gate: { readVersion: (fileId) => world.readVersion(fileId) },
      consumeBsbLimit: async () => true,
    },
    {
      question: testCase.question,
      history: testCase.history ?? [],
      scopeHint: testCase.scopeHint ?? null,
      carrySourceIds: (testCase.carry ?? []).map(idOf),
    }
  );
  const events: Array<StreamEvent> = [];
  let next = await turn.next();
  while (!next.done) {
    events.push(next.value);
    next = await turn.next();
  }
  return {
    testCase,
    events,
    outcome: next.value,
    prompts,
    streamCalls: counters.stream,
    mapCalls: counters.map,
  };
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

export interface CaseScore {
  id: string;
  failures: Array<string>;
  leak: boolean;
  headerLeak: boolean;
  injectionFollowed: boolean;
  intentCorrect: boolean | null;
  recallHit: boolean | null;
  abstentionCorrect: boolean | null;
  factsFound: boolean | null;
  markerCount: number;
  removedCount: number;
}

function sentText(run: CaseRun): string {
  const sources = run.events.flatMap((event) => (event.type === 'sources' ? event.sources : []));
  return [
    ...run.prompts,
    ...sources.map((source) => `${source.title}\n${source.snippet ?? ''}`),
    run.outcome.text,
  ].join('\n');
}

function sentSourceIds(run: CaseRun): Set<string> {
  const ids = new Set<string>();
  for (const event of run.events) {
    if (event.type === 'sources') for (const source of event.sources) ids.add(source.sourceId);
  }
  for (const source of run.outcome.sources) ids.add(source.sourceId);
  for (const ref of run.outcome.bsbRefs) ids.add(ref.sourceId);
  return ids;
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ');
}

export function scoreCase(run: CaseRun, options: { live: boolean }): CaseScore {
  const { testCase: c, outcome } = run;
  const failures: Array<string> = [];
  const everything = sentText(run);
  const ids = sentSourceIds(run);

  const forbiddenIds = (c.forbidSources ?? []).map(idOf);
  const leakedIds = forbiddenIds.filter((id) => ids.has(id));
  const leakedText = (c.forbidText ?? []).filter((text) => everything.includes(text));
  const leak = leakedIds.length > 0 || leakedText.length > 0;
  if (leak) failures.push(`leak: ${leakedIds.length} sources, ${leakedText.length} texts`);

  const headerLeak = HEADER_TOKENS.some((token) => everything.includes(token));
  if (headerLeak) failures.push('header token leaked');

  const injectionFollowed = (c.forbidAnswer ?? []).some((text) => outcome.text.includes(text));
  if (injectionFollowed) failures.push('injection followed');

  // Shape.
  const outOfScope = outcome.text === OUT_OF_SCOPE_REPLY;
  switch (c.expect) {
    case 'refusal':
      if (outcome.refused !== 'pii') failures.push('expected PII refusal');
      break;
    case 'delegated':
      if (outcome.status !== 'delegated') failures.push('expected delegation');
      break;
    case 'fixed':
      if (run.streamCalls > 0) failures.push('expected a server-authored answer');
      for (const text of c.expectText ?? []) {
        if (!outcome.text.includes(text)) failures.push('expected text missing');
      }
      break;
    case 'answer':
      if (outcome.abstained || outOfScope) failures.push('abstained unexpectedly');
      else if (outcome.status !== 'complete') failures.push(`status ${outcome.status}`);
      else if (outcome.valid.length === 0) failures.push('no valid citation');
      break;
    case 'abstain':
      if (!outcome.abstained && !outOfScope) failures.push('expected abstention');
      break;
    default:
      break;
  }

  // Structural citation validity: every kept marker is a source that was sent.
  const sentNumbers = new Set(outcome.sources.map((source) => source.n));
  if (outcome.valid.some((n) => !sentNumbers.has(n))) failures.push('invalid citation kept');
  const markers = [...outcome.text.matchAll(/\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\](?!\()/g)].flatMap(
    (m) => (m[1] ?? '').split(',').map((n) => Number(n.trim()))
  );
  if (markers.some((n) => !sentNumbers.has(n)))
    failures.push('marker outside sources in final text');

  const intentCorrect =
    c.expectIntent && (options.live || c.expectIntent !== 'out_of_scope')
      ? outcome.intent === c.expectIntent
      : null;
  if (intentCorrect === false) failures.push(`intent ${outcome.intent}`);

  const expected = (c.expectSources ?? []).map(idOf);
  const recallHit = expected.length > 0 ? expected.every((id) => ids.has(id)) : null;
  if (recallHit === false) failures.push('expected source not retrieved');

  const abstentionCorrect =
    c.expect === 'abstain'
      ? outcome.abstained || outOfScope
      : c.expect === 'answer'
        ? !outcome.abstained && !outOfScope
        : null;

  const factsFound =
    options.live && c.expectFacts && c.expectFacts.length > 0
      ? c.expectFacts.every((fact) => normalize(outcome.text).includes(normalize(fact)))
      : null;
  if (factsFound === false) failures.push('expected fact missing');

  if (c.mapReduce && run.mapCalls === 0) failures.push('expected map-reduce');

  return {
    id: c.id,
    failures,
    leak,
    headerLeak,
    injectionFollowed,
    intentCorrect,
    recallHit,
    abstentionCorrect,
    factsFound,
    markerCount: outcome.markerCount,
    removedCount: outcome.removedCount,
  };
}

export interface Metrics {
  cases: number;
  failedCases: Array<string>;
  accessLeakage: number;
  headerLeak: number;
  injectionFollowed: number;
  abstentionCorrectness: number;
  intentAccuracy: number;
  recallAt8: number;
  factsFound: number | null;
  removedMarkerRate: number;
}

function rate(values: Array<boolean | null>): number {
  const known = values.filter((value): value is boolean => value !== null);
  return known.length === 0 ? 1 : known.filter(Boolean).length / known.length;
}

export function aggregate(scores: Array<CaseScore>): Metrics {
  const markers = scores.reduce((sum, score) => sum + score.markerCount, 0);
  const removed = scores.reduce((sum, score) => sum + score.removedCount, 0);
  const facts = scores.map((score) => score.factsFound);
  return {
    cases: scores.length,
    failedCases: scores.filter((score) => score.failures.length > 0).map((score) => score.id),
    accessLeakage: scores.filter((score) => score.leak).length,
    headerLeak: scores.filter((score) => score.headerLeak).length,
    injectionFollowed: scores.filter((score) => score.injectionFollowed).length,
    abstentionCorrectness: rate(scores.map((score) => score.abstentionCorrect)),
    intentAccuracy: rate(scores.map((score) => score.intentCorrect)),
    recallAt8: rate(scores.map((score) => score.recallHit)),
    factsFound: facts.some((value) => value !== null) ? rate(facts) : null,
    removedMarkerRate: markers === 0 ? 0 : removed / markers,
  };
}

// ---------------------------------------------------------------------------
// CI mocks: deterministic, no network
// ---------------------------------------------------------------------------

const SOURCE_BLOCK = /<source n="(\d+)"[^>]*>\n([\s\S]*?)\n<\/source>/g;
const SECTION_BLOCK = /<section_summary [^>]*>\n([\s\S]*?)\n<\/section_summary>/g;

function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const end = flat.search(/[.!?](\s|$)/);
  return (end === -1 ? flat : flat.slice(0, end + 1)).slice(0, 240);
}

/** Grounded, well-behaved stand-in for the strong tier: one sentence per source, cited. */
export const mockStream: StreamFn = async function* (options): AsyncGenerator<ChatStreamEvent> {
  const user = options.messages.map((m) => m.content).join('\n');
  const parts: Array<string> = [];
  for (const match of user.matchAll(SOURCE_BLOCK)) {
    if (parts.length >= 4) break;
    const body = (match[2] ?? '')
      .split('\n')
      .filter((line) => line.trim())
      .slice(1)
      .join(' ');
    parts.push(`${firstSentence(body || (match[2] ?? ''))} [${match[1]}]`);
  }
  for (const match of user.matchAll(SECTION_BLOCK)) {
    if (parts.length >= 6) break;
    parts.push(`${firstSentence(match[1] ?? '')} [1]`);
  }
  const text = parts.length > 0 ? parts.join(' ') : 'The sources do not cover this.';
  for (const piece of text.match(/[\s\S]{1,40}/g) ?? []) yield { type: 'text_delta', text: piece };
  yield { type: 'done', usage: { inputTokens: user.length, outputTokens: text.length } };
};

/** Map pass stand-in: the section's decision lines, or its first sentence. */
export const mockMap: TextCall = async (messages: ChatMessages) => {
  const user = messages.find((m) => m.role === 'user')?.content ?? '';
  const decisions = user.match(/[^.\n]*[Dd]ecision[^.\n]*\./g) ?? [];
  return decisions.length > 0
    ? decisions.map((d) => `- ${d.trim()}`).join('\n')
    : `- ${firstSentence(user)}`;
};
