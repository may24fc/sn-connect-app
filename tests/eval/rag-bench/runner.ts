import { chunkBsbNote, embeddingInput } from '@/lib/ai/rag/bsb-chunks';
import { turnStateSchema } from '@/lib/ai/rag/conversation';
import { OUT_OF_SCOPE_REPLY, type StreamFn } from '@/lib/ai/rag/generate';
import type { IntentModelCall } from '@/lib/ai/rag/intent';
import type { PlannerModelCall } from '@/lib/ai/rag/planner';
import { neutralizeSourceText } from '@/lib/ai/rag/prompt';
import { type SearchFn, type SearchRequest, rpcSearch } from '@/lib/ai/rag/retrieve';
import type { StreamEvent } from '@/lib/ai/rag/stream-events';
import type { TextCall } from '@/lib/ai/rag/summarize';
import { type EmbedFn, type TurnOutcome, runRagTurn } from '@/lib/ai/rag/turn';
import type { RetrievedChunk } from '@/lib/ai/rag/types';
import type { ChatStreamEvent, CompletionStreamOptions } from '@hr-portal/ai';
import { turnStore } from '../unified-rag/fake-supabase';
import { loadStoredConversation, persistStoredTurn } from '../unified-rag/harness';
import { scopeFor } from '../unified-rag/scope-for';
import {
  CALL_TIMEOUT_MS,
  STEP_TIMEOUT_MS,
  capped,
  guardCall,
  guardStream,
  poolUntil,
  withDeadline,
} from './deadline';
import type { BenchUser, SeedManifest } from './local-db';
import type { ChunkVector } from './metrics';
import type { BenchQuestion, Corpus, SourceRef, StepExpect } from './types';

/**
 * Runs bench questions through the real unified RAG turn against the local stack (plan "Local
 * real-stack runner"). Every model call, embedding and search is wrapped to record what was sent,
 * what came back and how long it took. The evidence keeps text (it is the judge's input) and
 * stays in memory; reports derive ids, enums and numbers from it.
 *
 * Retrieval-only mode injects a recording stub `stream` (and `mapCall`): `generateAnswer` calls
 * it after the final gate, so the stub sees exactly the prompt production would send, and no
 * strong-tier request is made.
 */

export type BenchMode = 'retrieval' | 'full';

export const STUB_ANSWER = 'Retrieval-only stub answer [1].';
export const STUB_MAP_OUTPUT = '- Retrieval-only stub section summary.';

/** The prompt a stub or real stream received (system prompt and user turns joined). */
export interface StreamPrompt {
  systemPrompt: string;
  user: string;
}

/** The retrieval-only answer: one cited line, a normal stop, and a record of the prompt. */
export function stubStream(record: Array<StreamPrompt>): StreamFn {
  return async function* (options: CompletionStreamOptions): AsyncGenerator<ChatStreamEvent> {
    record.push({
      systemPrompt: options.systemPrompt,
      user: options.messages.map((m) => m.content).join('\n'),
    });
    yield { type: 'text_delta', text: STUB_ANSWER };
    yield { type: 'done', usage: { inputTokens: 0, outputTokens: 0 }, finishReason: 'stop' };
  };
}

export const stubMap: TextCall = async () => STUB_MAP_OUTPUT;

/** The model calls a run uses. Retrieval mode replaces `stream` and `mapCall` with stubs. */
export interface BenchModels {
  intentCall: IntentModelCall;
  plannerCall: PlannerModelCall;
  /** Full mode only (the strong tier). */
  stream: StreamFn;
  /** Full mode only (the fast tier's map pass). */
  mapCall: TextCall;
}

export interface StageTimings {
  embed: Array<number>;
  search: Array<number>;
  intent: Array<number>;
  planner: Array<number>;
  map: Array<number>;
  stream: Array<number>;
}

export const STAGES = ['embed', 'search', 'intent', 'planner', 'map', 'stream'] as const;

export interface SearchEvidence {
  /** Logical order: the step's search calls numbered when each STARTED (not when it finished). */
  seq?: number;
  queryText: string;
  sourceIds: Array<string> | null;
  embedding: Array<number>;
  rows: Array<RetrievedChunk>;
}

/** What one step did. Holds text: never written outside `--debug-text`. */
export interface StepEvidence {
  questionId: string;
  stepIndex: number;
  question: string;
  expect: StepExpect;
  role: 'admin' | 'employee';
  outcome: TurnOutcome | null;
  /** Everything the client was shown as answer text (deltas, including a replaced draft). */
  streamed: string;
  /** Numbers in the `sources` frame the client received. */
  frameNumbers: Array<number>;
  searches: Array<SearchEvidence>;
  streamPrompts: Array<StreamPrompt>;
  /**
   * Map (summary) calls. `sourceId`: the source the call summarizes, decided when the call is
   * dispatched from its section text (null when no single bench source contains it; absent in
   * evidence recorded before it existed).
   */
  mapCalls: Array<{ input: string; output: string; sourceId?: string | null }>;
  intentCalls: number;
  plannerCalls: number;
  timings: StageTimings;
  /** A fixed label when the step failed (never provider text). */
  error: string | null;
}

export interface QuestionRun {
  question: BenchQuestion;
  steps: Array<StepEvidence>;
}

export interface RunnerDeps {
  corpus: Corpus;
  manifest: SeedManifest;
  admin: BenchUser['client'];
  users: Record<'admin' | 'employee', BenchUser>;
  /** Query embeddings (cached). */
  embed: EmbedFn;
  /** Production search over the service-role client; the spy wraps it. */
  search?: SearchFn;
  models: BenchModels;
  mode: BenchMode;
  /** Questions run in parallel (a small in-file pool). */
  concurrency?: number;
  onQuestion?: (done: number, total: number) => void;
  /** Called with each finished question (checkpointing). */
  onQuestionRun?: (run: QuestionRun) => void;
  /** Per-call and per-step limits (defaults `CALL_TIMEOUT_MS`, `STEP_TIMEOUT_MS`). */
  timeouts?: { callMs?: number; stepMs?: number };
  /** The wall-clock guard: once true, no new question starts. */
  shouldStop?: () => boolean;
  /** The run's remaining work budget: every step and call deadline is capped by it. */
  remainingMs?: () => number;
}

// ---------------------------------------------------------------------------
// Reference resolution
// ---------------------------------------------------------------------------

/** A key or uuid ref to the seeded source id; throws on an unknown key. */
export function resolveRef(ref: SourceRef, manifest: SeedManifest): string {
  if ('id' in ref) return ref.id.toLowerCase();
  const note = manifest.notes[ref.key];
  if (note) return note.id;
  const doc = manifest.documents[ref.key];
  if (doc) return doc.id;
  throw new Error('unknown source key in the question file');
}

// ---------------------------------------------------------------------------
// Recording wrappers
// ---------------------------------------------------------------------------

function emptyTimings(): StageTimings {
  return { embed: [], search: [], intent: [], planner: [], map: [], stream: [] };
}

async function timed<T>(list: Array<number>, work: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await work();
  } finally {
    list.push(performance.now() - started);
  }
}

function timedStream(inner: StreamFn, list: Array<number>): StreamFn {
  return async function* (options) {
    const started = performance.now();
    try {
      yield* inner(options);
    } finally {
      list.push(performance.now() - started);
    }
  };
}

function recordingStream(inner: StreamFn, record: Array<StreamPrompt>): StreamFn {
  return (options) => {
    record.push({
      systemPrompt: options.systemPrompt,
      user: options.messages.map((m) => m.content).join('\n'),
    });
    return inner(options);
  };
}

const SECTION_BLOCK = /<source n="\d+" kind="section" title="[^"]*">\n([\s\S]*?)\n<\/source>/;
const squash = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * The bench source a map call summarizes, from its section text at dispatch: the one corpus note
 * or document whose (neutralized) text contains the section's opening. Null when none or several.
 */
export function mapSourceId(
  input: string,
  deps: Pick<RunnerDeps, 'corpus' | 'manifest'>
): string | null {
  const body = SECTION_BLOCK.exec(input)?.[1];
  if (!body) return null;
  const probe = squash(body).slice(0, 400);
  if (probe.length < 40) return null;
  const ids = [
    ...deps.corpus.notes.map((n) => ({ id: deps.manifest.notes[n.key]?.id, text: n.text })),
    ...deps.corpus.documents.map((d) => ({ id: deps.manifest.documents[d.key]?.id, text: d.text })),
  ].filter(
    (entry): entry is { id: string; text: string } =>
      typeof entry.id === 'string' && squash(neutralizeSourceText(entry.text)).includes(probe)
  );
  return ids.length === 1 ? (ids[0] as { id: string }).id.toLowerCase() : null;
}

/** The stage timers and spies for one step. */
function instrument(deps: RunnerDeps, evidence: StepEvidence) {
  const t = evidence.timings;
  // Each call's limit is read when the call starts, so it never outlives the run's budget.
  const callMs = deps.timeouts?.callMs ?? CALL_TIMEOUT_MS;
  const ms = () => capped(callMs, deps.remainingMs);
  const rawSearch = deps.search ?? rpcSearch(deps.admin);
  let searchSeq = 0;
  // Search takes no signal; the deadline still releases the step.
  const search: SearchFn = (request) => withDeadline(ms(), 'search', () => rawSearch(request));
  const stream =
    deps.mode === 'retrieval'
      ? stubStream(evidence.streamPrompts)
      : (options: CompletionStreamOptions) =>
          guardStream(
            recordingStream(deps.models.stream, evidence.streamPrompts),
            ms(),
            'stream'
          )(options);
  const models = {
    intentCall: ((messages, options) =>
      guardCall(deps.models.intentCall, ms(), 'intent')(messages, options)) as IntentModelCall,
    plannerCall: ((messages, options) =>
      guardCall(deps.models.plannerCall, ms(), 'planner')(messages, options)) as PlannerModelCall,
    mapCall: ((messages, options) =>
      guardCall(deps.models.mapCall, ms(), 'map')(messages, options)) as TextCall,
  };
  const mapCall: TextCall =
    deps.mode === 'retrieval'
      ? async (messages, options) => {
          const input = messages.map((m) => m.content).join('\n');
          const sourceId = mapSourceId(input, deps);
          const output = await stubMap(messages, options);
          evidence.mapCalls.push({ input, output, sourceId });
          return output;
        }
      : async (messages, options) => {
          const input = messages.map((m) => m.content).join('\n');
          // Recorded at dispatch: the source this call sends text from.
          const sourceId = mapSourceId(input, deps);
          const output = await timed(t.map, () => models.mapCall(messages, options));
          evidence.mapCalls.push({ input, output, sourceId });
          return output;
        };
  return {
    embed: ((text, signal, options) =>
      timed(t.embed, () =>
        withDeadline(ms(), 'embed', (s) => deps.embed(text, s, options), signal)
      )) as EmbedFn,
    search: (async (request: SearchRequest) => {
      const seq = searchSeq;
      searchSeq += 1;
      const rows = await timed(t.search, () => search(request));
      evidence.searches.push({
        seq,
        queryText: request.queryText,
        sourceIds: request.sourceIds ? [...request.sourceIds] : null,
        embedding: [...request.embedding],
        rows,
      });
      return rows;
    }) as SearchFn,
    intentCall: ((messages, options) => {
      evidence.intentCalls += 1;
      return timed(t.intent, () => models.intentCall(messages, options));
    }) as IntentModelCall,
    plannerCall: ((messages, options) => {
      evidence.plannerCalls += 1;
      return timed(t.planner, () => models.plannerCall(messages, options));
    }) as PlannerModelCall,
    stream: timedStream(stream, t.stream),
    mapCall,
  };
}

/** Turn statuses that are a terminal SUCCESS; anything else is a step error. */
export const TURN_OK_STATUSES: ReadonlyArray<string> = ['complete', 'delegated'];

/**
 * Why a step has no usable terminal result (null = it has one): a thrown error's label, no
 * outcome at all, or a failure status the turn returned without throwing (`turn_<status>`).
 */
export function stepFailure(evidence: Pick<StepEvidence, 'error' | 'outcome'>): string | null {
  if (evidence.error !== null) return allowlistedLabel(evidence.error);
  const outcome = evidence.outcome;
  if (!outcome) return 'no_result';
  if (TURN_OK_STATUSES.includes(outcome.status)) return null;
  const label = `turn_${outcome.status}`;
  return RUNNER_LABEL_SET.has(label) ? label : 'turn_failed';
}

/**
 * Whether a step needs a judgement: a completed model-written answer, or any decline step with
 * a result. The baseline needs a SUCCESSFUL judgement for every such step.
 */
export function judgeDue(
  step: { expect: StepExpect },
  evidence: Pick<StepEvidence, 'outcome' | 'streamPrompts' | 'error'>
): boolean {
  const outcome = evidence.outcome;
  if (!outcome || stepFailure(evidence) !== null) return false;
  const modelWritten = evidence.streamPrompts.length > 0 && outcome.status === 'complete';
  return modelWritten || step.expect === 'decline';
}

/** A copy of a step's evidence whose lists no abandoned call can still append to. */
export function snapshot(evidence: StepEvidence, error: string): StepEvidence {
  const t = evidence.timings;
  return {
    ...evidence,
    searches: [...evidence.searches],
    streamPrompts: [...evidence.streamPrompts],
    mapCalls: [...evidence.mapCalls],
    frameNumbers: [...evidence.frameNumbers],
    timings: {
      embed: [...t.embed],
      search: [...t.search],
      intent: [...t.intent],
      planner: [...t.planner],
      map: [...t.map],
      stream: [...t.stream],
    },
    error,
  };
}

const TIMEOUT_STAGES = ['step', 'embed', 'search', 'intent', 'planner', 'map', 'stream'] as const;
const PROVIDER_REASONS = [
  'empty',
  'refused',
  'truncated',
  'invalid_json',
  'invalid_shape',
  'provider',
  'aborted',
] as const;
const PROVIDER_STATUSES = [
  400, 401, 403, 404, 408, 409, 413, 422, 429, 500, 502, 503, 504,
] as const;

/**
 * Every label a step error can carry: a closed list (rule: no free text from a thrown error, a
 * provider or the environment ever reaches a record).
 */
export const RUNNER_ERROR_LABELS: ReadonlyArray<string> = [
  'step_failed',
  'wall_clock',
  'timeout',
  'embed_cache_miss',
  'retrieval_error',
  'endpoint_override',
  'no_result',
  'turn_failed',
  'turn_aborted',
  'turn_error',
  'provider_error_other',
  ...TIMEOUT_STAGES.map((stage) => `timeout_${stage}`),
  ...PROVIDER_REASONS.map((reason) => `provider_${reason}`),
  ...PROVIDER_STATUSES.map((status) => `provider_error_${status}`),
];
const RUNNER_LABEL_SET = new Set(RUNNER_ERROR_LABELS);

/** `label` if it is on the allowlist, else the generic 'step_failed'. */
export function allowlistedLabel(label: string): string {
  return RUNNER_LABEL_SET.has(label) ? label : 'step_failed';
}

/** A thrown error as a fixed, allowlisted label (provider text can echo the request). */
export function errorLabel(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const name = (error as { name?: unknown }).name;
    const status = (error as { status?: unknown }).status;
    const reason = (error as { reason?: unknown }).reason;
    if (name === 'DeadlineError') {
      const label = (error as { label?: unknown }).label;
      return typeof label === 'string' ? allowlistedLabel(`timeout_${label}`) : 'timeout';
    }
    if (name === 'EmbedCacheMiss') return 'embed_cache_miss';
    if (name === 'RetrievalError') return 'retrieval_error';
    if (name === 'ProviderEndpointRefused') return 'endpoint_override';
    if (name === 'CompleteJsonError' && typeof reason === 'string')
      return allowlistedLabel(`provider_${reason}`);
    if (typeof status === 'number' && Number.isInteger(status)) {
      const label = `provider_error_${status}`;
      return RUNNER_LABEL_SET.has(label) ? label : 'provider_error_other';
    }
  }
  return 'step_failed';
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

/**
 * Runs one question: a fresh in-memory thread store per question, so a multi-turn conversation
 * carries its stored state between steps exactly as the route does (load, turn, persist).
 */
export async function runQuestion(deps: RunnerDeps, question: BenchQuestion): Promise<QuestionRun> {
  const byDrive = new Map(Object.values(deps.manifest.notes).map((n) => [n.driveFileId, n]));
  const byId = new Map(Object.values(deps.manifest.notes).map((n) => [n.id, n]));
  const role = question.role;
  const store = turnStore({
    noteIsCurrent: (ref) => {
      const note = byId.get(ref.sourceId.toLowerCase());
      return Boolean(
        note &&
          note.revision === ref.revision &&
          Date.parse(note.version) === Date.parse(ref.version)
      );
    },
    stateIsValid: (state) => turnStateSchema.safeParse(state).success,
    isAdmin: () => role === 'admin',
  });
  const user = deps.users[role];
  const steps: Array<StepEvidence> = [];
  for (const [stepIndex, step] of question.steps.entries()) {
    const evidence: StepEvidence = {
      questionId: question.id,
      stepIndex,
      question: step.question,
      expect: step.expect,
      role,
      outcome: null,
      streamed: '',
      frameNumbers: [],
      searches: [],
      streamPrompts: [],
      mapCalls: [],
      intentCalls: 0,
      plannerCalls: 0,
      timings: emptyTimings(),
      error: null,
    };
    steps.push(evidence);
    const stepMs = capped(deps.timeouts?.stepMs ?? STEP_TIMEOUT_MS, deps.remainingMs);
    if (stepMs <= 0) {
      // No budget left for this step: it never starts (a labelled failure, resumable).
      evidence.error = 'wall_clock';
      break;
    }
    try {
      await withDeadline(stepMs, 'step', () => runStep(evidence, stepIndex));
      // Rule: a turn that returns a failure status without throwing is a step error too.
      const failure = stepFailure(evidence);
      if (failure !== null) {
        evidence.error = failure;
        break;
      }
    } catch (error) {
      // Freeze what the step recorded: work abandoned by a deadline may still write to `evidence`.
      steps[steps.length - 1] = snapshot(evidence, errorLabel(error));
      // A failed step ends its conversation: later steps would run on a broken thread.
      break;
    }
  }
  return { question, steps };

  async function runStep(evidence: StepEvidence, stepIndex: number): Promise<void> {
    const step = question.steps[stepIndex] as BenchQuestion['steps'][number];
    const calls = instrument(deps, evidence);
    const scope = await scopeFor(role);
    const conversation = await loadStoredConversation(store, scope);
    const turn = runRagTurn(
      {
        callerId: user.userId,
        supabase: user.client,
        admin: deps.admin,
        scope,
        embed: calls.embed,
        search: calls.search,
        intentCall: calls.intentCall,
        plannerCall: calls.plannerCall,
        mapCall: calls.mapCall,
        stream: calls.stream,
        gate: {
          readVersion: async (fileId) => {
            const note = byDrive.get(fileId);
            if (!note) throw new Error('unknown drive file');
            return note.version;
          },
        },
        consumeBsbLimit: async () => true,
      },
      { question: step.question, history: conversation.history, conversation }
    );
    const events: Array<StreamEvent> = [];
    let next = await turn.next();
    while (!next.done) {
      events.push(next.value);
      next = await turn.next();
    }
    evidence.outcome = next.value;
    evidence.streamed = events.flatMap((e) => (e.type === 'delta' ? [e.text] : [])).join('');
    evidence.frameNumbers = events.flatMap((e) =>
      e.type === 'sources' ? e.sources.map((s) => s.n) : []
    );
    await persistStoredTurn(store, stepIndex + 1, step.question, next.value);
  }
}

/**
 * Runs every question with a small pool (default 4), in input order. Once `deps.shouldStop()`
 * is true (the wall-clock guard) no new question starts; those are counted in `skipped`.
 */
export async function runQuestions(
  deps: RunnerDeps,
  questions: ReadonlyArray<BenchQuestion>
): Promise<{ runs: Array<QuestionRun>; skipped: number }> {
  let done = 0;
  const { results, skipped } = await poolUntil(
    questions,
    deps.concurrency ?? 4,
    async (question) => {
      const run = await runQuestion(deps, question);
      done += 1;
      deps.onQuestionRun?.(run);
      deps.onQuestion?.(done, questions.length);
      return run;
    },
    deps.shouldStop
  );
  return { runs: results.filter((r): r is QuestionRun => r !== undefined), skipped };
}

// ---------------------------------------------------------------------------
// Helpers for scoring
// ---------------------------------------------------------------------------

/** The turn gave the fixed out-of-scope reply. */
export function isOutOfScope(outcome: TurnOutcome | null): boolean {
  return outcome?.text === OUT_OF_SCOPE_REPLY;
}

/**
 * Every bench chunk's embedding input, as `indexBsbSource` builds it (`embeddingInput` over
 * production's chunker, with the seeded version), for the exact-rank diagnostics.
 */
export function chunkInputs(
  corpus: Corpus,
  manifest: SeedManifest
): Array<{ sourceId: string; input: string }> {
  const out: Array<{ sourceId: string; input: string }> = [];
  for (const note of corpus.notes) {
    const seeded = manifest.notes[note.key];
    if (!seeded) continue;
    for (const chunk of chunkBsbNote(note.text)) {
      out.push({ sourceId: seeded.id, input: embeddingInput(note.title, seeded.version, chunk) });
    }
  }
  return out;
}

/** The cached vectors of every chunk input (missing ones are skipped). */
export function chunkVectors(
  inputs: ReadonlyArray<{ sourceId: string; input: string }>,
  lookup: (input: string) => ArrayLike<number> | null
): Array<ChunkVector> {
  return inputs.flatMap(({ sourceId, input }) => {
    const embedding = lookup(input);
    return embedding ? [{ sourceId, embedding }] : [];
  });
}
