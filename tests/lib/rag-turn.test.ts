import { type OptionList, emptyConversation } from '@/lib/ai/rag/conversation';
import { type StreamFn, WITHHELD_REPLY } from '@/lib/ai/rag/generate';
import { RetrievalError } from '@/lib/ai/rag/retrieve';
import { type StreamEvent, type StreamSource, encodeStreamEvent } from '@/lib/ai/rag/stream-events';
import { MAP_FAILED_REPLY, type TextCall } from '@/lib/ai/rag/summarize';
import { type TurnDeps, type TurnInput, type TurnOutcome, runRagTurn } from '@/lib/ai/rag/turn';
// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase } from '../eval/unified-rag/fake-supabase';
import { idOf } from '../eval/unified-rag/fixtures';
import { mockMap, mockStream } from '../eval/unified-rag/harness';
import { scopeFor } from '../eval/unified-rag/scope-for';
import { type World, buildWorld, fakeEmbed } from '../eval/unified-rag/world';

/** Turn-level tests on the eval's in-memory world (no network). */

let world: World;
beforeEach(async () => {
  world = await buildWorld({ embed: fakeEmbed });
});

async function depsFor(
  role: 'admin' | 'employee',
  overrides: Partial<TurnDeps> = {}
): Promise<TurnDeps> {
  return {
    supabase: world.rlsFor(role).client,
    admin: world.admin.client,
    scope: await scopeFor(role),
    embed: (text) => fakeEmbed(text),
    search: world.search,
    intentCall: null,
    mapCall: mockMap,
    stream: mockStream,
    gate: { readVersion: (fileId) => world.readVersion(fileId) },
    consumeBsbLimit: async () => true,
    ...overrides,
  };
}

async function drainTurn(
  deps: TurnDeps,
  input: TurnInput
): Promise<{ events: Array<StreamEvent>; outcome: TurnOutcome }> {
  const turn = runRagTurn(deps, input);
  const events: Array<StreamEvent> = [];
  let next = await turn.next();
  while (!next.done) {
    events.push(next.value);
    next = await turn.next();
  }
  return { events, outcome: next.value };
}

function noteRowOf(key: string): Record<string, unknown> {
  const row = world.noteRows.find((r) => r.id === idOf(key));
  if (!row) throw new Error('fixture row missing');
  return row;
}

describe('B2: delayed handoffs in a long summary', () => {
  it.each([
    [
      'withdrawn',
      (row: Record<string, unknown>) => Object.assign(row, { revoked_at: '2026-12-10T00:00:00Z' }),
    ],
    [
      're-indexed at a new revision',
      (row: Record<string, unknown>) => Object.assign(row, { content_revision: 9 }),
    ],
  ])('stops when the note is %s during the map pass', async (_label, change) => {
    let calls = 0;
    const mapCall: TextCall = async (messages, options) => {
      calls += 1;
      if (calls === 1) change(noteRowOf('B2'));
      return mockMap(messages, options);
    };
    const stream = vi.fn(mockStream);
    const { outcome } = await drainTurn(await depsFor('admin', { mapCall, stream }), {
      question: 'Summarize the Enrolment Planning Meeting',
      history: [],
    });
    expect(stream).not.toHaveBeenCalled();
    expect(outcome.text).toContain('not available to you right now');
    expect(outcome.bsbRefs).toEqual([]);
    expect(calls).toBeLessThan(12);
  });

  it('stops before the reduce when the note is withdrawn after the last map call', async () => {
    const stream = vi.fn(mockStream);
    let completed = 0;
    const mapCall: TextCall = async (messages, options) => {
      const out = await mockMap(messages, options);
      const of = Number(/\(part \d+ of (\d+)\)/.exec(messages[1]?.content ?? '')?.[1]);
      completed += 1;
      if (completed === of) Object.assign(noteRowOf('B2'), { revoked_at: '2026-12-10T00:00:00Z' });
      return out;
    };
    const { outcome } = await drainTurn(await depsFor('admin', { mapCall, stream }), {
      question: 'Summarize the Enrolment Planning Meeting',
      history: [],
    });
    expect(completed).toBeGreaterThan(1);
    expect(stream).not.toHaveBeenCalled();
    expect(outcome.text).toContain('not available to you right now');
  });
});

describe('B3: cancellation stops the turn at every stage', () => {
  const NAP = 'What was decided about the toddler nap time?';

  /** Spies on every later I/O, the quota and the model. */
  function spies() {
    return {
      embed: vi.fn((text: string, _signal?: AbortSignal) => fakeEmbed(text)),
      search: vi.fn((request: Parameters<World['search']>[0]) => world.search(request)),
      readVersion: vi.fn((fileId: string, _options: { timeoutMs: number; signal: AbortSignal }) =>
        world.readVersion(fileId)
      ),
      consume: vi.fn(async () => true),
      stream: vi.fn(mockStream),
      mapCall: vi.fn(mockMap),
    };
  }

  async function run(
    s: ReturnType<typeof spies>,
    controller: AbortController,
    question: string,
    extra: Partial<TurnDeps> = {}
  ) {
    const deps = await depsFor('admin', {
      embed: s.embed,
      search: s.search,
      gate: { readVersion: s.readVersion },
      consumeBsbLimit: s.consume,
      stream: s.stream,
      mapCall: s.mapCall,
      ...extra,
    });
    return drainTurn(deps, { question, history: [], signal: controller.signal });
  }

  function expectAborted(result: { events: Array<StreamEvent>; outcome: TurnOutcome }) {
    expect(result.outcome.status).toBe('aborted');
    expect(result.outcome.text).toBe('');
    expect(result.events.at(-1)).toMatchObject({ type: 'error', code: 'aborted' });
  }

  it('during classification: no retrieval starts and the rules are not used', async () => {
    const s = spies();
    const controller = new AbortController();
    const intentCall = vi.fn((_m: unknown, options: { signal: AbortSignal }) => {
      controller.abort();
      return new Promise((_, reject) =>
        options.signal.addEventListener('abort', () => reject(new Error('x')))
      );
    });
    const deps = await depsFor('admin', { ...s, consumeBsbLimit: s.consume, intentCall });
    const result = await drainTurn(deps, {
      question: NAP,
      history: ['an earlier question'],
      signal: controller.signal,
    });
    expectAborted(result);
    expect(s.embed).not.toHaveBeenCalled();
    expect(s.search).not.toHaveBeenCalled();
  });

  it('before delegation: a cancelled performance turn is aborted, not delegated', async () => {
    const s = spies();
    const controller = new AbortController();
    const intentCall = vi.fn(async () => {
      controller.abort();
      return { intent: 'performance', standaloneQuery: 'x', targetTitle: null, subqueries: [] };
    });
    const deps = await depsFor('admin', { intentCall });
    const result = await drainTurn(deps, {
      question: 'Which rooms are doing well?',
      history: ['x'],
      signal: controller.signal,
    });
    // The model answered after the abort; the turn still stops (no delegation).
    expect(result.outcome.status).toBe('aborted');
    expect(s.search).not.toHaveBeenCalled();
  });

  it('during the embedding: the signal reaches it and no search starts', async () => {
    const s = spies();
    const controller = new AbortController();
    s.embed.mockImplementation(async (text, signal) => {
      controller.abort();
      expect(signal?.aborted).toBe(true);
      return fakeEmbed(text);
    });
    expectAborted(await run(s, controller, NAP));
    expect(s.search).not.toHaveBeenCalled();
    expect(s.readVersion).not.toHaveBeenCalled();
  });

  it('during the search: no Drive read, quota charge or model call starts', async () => {
    const s = spies();
    const controller = new AbortController();
    s.search.mockImplementation(async (request) => {
      const hits = await world.search(request);
      controller.abort();
      expect(request.signal?.aborted).toBe(true);
      return hits;
    });
    expectAborted(await run(s, controller, NAP));
    expect(s.readVersion).not.toHaveBeenCalled();
    expect(s.consume).not.toHaveBeenCalled();
    expect(s.stream).not.toHaveBeenCalled();
  });

  it('during the Drive read: the read is cancelled and no quota is charged', async () => {
    const s = spies();
    const controller = new AbortController();
    let readSignal: AbortSignal | undefined;
    s.readVersion.mockImplementation((_fileId, options) => {
      readSignal = options.signal;
      controller.abort();
      return new Promise(() => {});
    });
    expectAborted(await run(s, controller, NAP));
    expect(readSignal?.aborted).toBe(true);
    expect(s.consume).not.toHaveBeenCalled();
    expect(s.stream).not.toHaveBeenCalled();
  });

  it('during a long summary map pass: no reduce starts', async () => {
    const s = spies();
    const controller = new AbortController();
    s.mapCall.mockImplementation(async (messages, options) => {
      controller.abort();
      return mockMap(messages, options);
    });
    expectAborted(await run(s, controller, 'Summarize the Enrolment Planning Meeting'));
    expect(s.stream).not.toHaveBeenCalled();
    expect(s.mapCall.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it('compare: one failing branch cancels its siblings', async () => {
    const s = spies();
    const controller = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    s.search.mockImplementation(async (request) => {
      seen.push(request.signal);
      if (request.queryText.includes('sick')) throw new Error('boom');
      await new Promise((resolve) => setTimeout(resolve, 20));
      return world.search(request);
    });
    const result = await run(s, controller, 'Compare annual leave and sick leave');
    expect(result.outcome.status).toBe('error');
    expect(seen).toHaveLength(2);
    expect(seen.every((signal) => signal?.aborted)).toBe(true);
    expect(s.stream).not.toHaveBeenCalled();
  });
});

describe('B1: catalog answers carry the provenance of every note they name', () => {
  // Review r5: the full inventory renders only for an allowlisted bare request.
  it('records a ref for each meeting note the full catalog lists', async () => {
    const { outcome } = await drainTurn(await depsFor('admin'), {
      question: 'Show me all documents',
      history: [],
    });
    expect(outcome.intent).toBe('catalog');
    const listed = world.notes.filter((note) => !note.revoked);
    for (const note of listed) expect(outcome.text).toContain(note.title.split(' ')[0]);
    expect(outcome.bsbRefs.map((ref) => ref.sourceId).sort()).toEqual(
      listed.map((note) => note.id).sort()
    );
    for (const ref of outcome.bsbRefs) {
      const note = world.notes.find((n) => n.id === ref.sourceId);
      expect(ref.revision).toBe(note?.contentRevision);
    }
  });

  it('records refs for the notes a topic answer renders, by title', async () => {
    const { outcome } = await drainTurn(await depsFor('admin'), {
      question: 'What do you know about the nap routine?',
      history: [],
    });
    expect(outcome.intent).toBe('catalog');
    expect(outcome.text).toContain('Daycare Operations Meeting');
    expect(outcome.bsbRefs.map((ref) => ref.sourceId)).toContain(idOf('B1'));
  });

  it('records no refs when no note is rendered (employee)', async () => {
    for (const question of ['What do you have?', 'What do you know about sunscreen?']) {
      const { outcome } = await drainTurn(await depsFor('employee'), { question, history: [] });
      expect(outcome.bsbRefs).toEqual([]);
    }
  });

  it("lists the title the note has now, with that note's ref (one snapshot)", async () => {
    const row = world.noteRows.find((r) => r.id === idOf('B5'));
    if (!row) throw new Error('fixture row missing');
    row.title = 'Renamed Committee Notes';
    const { outcome } = await drainTurn(await depsFor('admin'), {
      question: 'Show me all documents',
      history: [],
    });
    expect(outcome.text).not.toContain('Parent Committee Meeting');
    expect(outcome.text).toContain('Renamed Committee Notes');
    expect(outcome.bsbRefs.map((ref) => ref.sourceId)).toContain(idOf('B5'));
  });

  it('neither counts nor lists a note revoked before the read', async () => {
    const row = world.noteRows.find((r) => r.id === idOf('B5'));
    if (!row) throw new Error('fixture row missing');
    row.revoked_at = '2026-12-10T00:00:00Z';
    const { outcome } = await drainTurn(await depsFor('admin'), {
      question: 'Show me all documents',
      history: [],
    });
    expect(outcome.text).toContain('Meeting notes (showing the 4 most recent');
    expect(outcome.text).not.toContain('Parent Committee Meeting');
    expect(outcome.bsbRefs.map((ref) => ref.sourceId)).not.toContain(idOf('B5'));
  });
});

describe('#7: the evidence threshold, broadening and the BSB limit', () => {
  /** Makes every meeting-note hit weak: no full-text hit, cosine under 0.30. */
  const weakNotes: World['search'] = async (request) =>
    (await world.search(request)).map((chunk) =>
      chunk.kind === 'bsb' ? { ...chunk, ftsRank: null, similarity: 0.1 } : chunk
    );

  it('never Drive-checks a note chunk below the threshold on the lookup path', async () => {
    const readVersion = vi.fn((fileId: string) => world.readVersion(fileId));
    const consume = vi.fn(async () => true);
    const { outcome } = await drainTurn(
      await depsFor('admin', {
        search: weakNotes,
        gate: { readVersion },
        consumeBsbLimit: consume,
      }),
      { question: 'What was decided about the toddler nap time?', history: [] }
    );
    expect(readVersion).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    expect(outcome.sources.every((source) => source.kind === 'knowledge')).toBe(true);
  });

  it('never Drive-checks a note chunk below the threshold on the topic path', async () => {
    const readVersion = vi.fn((fileId: string) => world.readVersion(fileId));
    const consume = vi.fn(async () => true);
    const { outcome } = await drainTurn(
      await depsFor('admin', {
        search: weakNotes,
        gate: { readVersion },
        consumeBsbLimit: consume,
      }),
      { question: 'What do you know about the nap routine?', history: [] }
    );
    expect(readVersion).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    expect(outcome.bsbRefs).toEqual([]);
  });

  it('broadens the search once when the carried sources fail the live checks', async () => {
    const search = vi.fn((request: Parameters<World['search']>[0]) => world.search(request));
    const { outcome } = await drainTurn(await depsFor('admin', { search }), {
      question: 'What was decided about the toddler nap time?',
      history: ['What happened with the kitchen refit?'],
      // B4 was edited in Drive after approval: it fails the live check.
      conversation: emptyConversation({ cited: [idOf('B4')] }),
    });
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[0]?.[0].sourceIds).toEqual([idOf('B4')]);
    expect(search.mock.calls[1]?.[0].sourceIds).toBeUndefined();
    expect(outcome.metrics.broadened).toBe(true);
    expect(outcome.sources.map((source) => source.sourceId)).toContain(idOf('B1'));
    expect(outcome.sources.map((source) => source.sourceId)).not.toContain(idOf('B4'));
  });

  it('does not charge the limit when a gated note is not among the rendered topic groups', async () => {
    const consume = vi.fn(async () => true);
    // Nine strong documents rank above the note: only eight groups are rendered.
    const crowded: World['search'] = async (request) => {
      const hits = await world.search(request);
      const note = hits.find((chunk) => chunk.kind === 'bsb');
      const docs = Array.from({ length: 9 }, (_, i) => ({
        ...(hits.find((chunk) => chunk.kind === 'knowledge') ?? hits[0]),
        sourceId: `0e1a3c51-9999-4f99-9f99-${String(i).padStart(12, '0')}`,
        chunkId: `0e1a3c51-9999-4f99-9f99-${String(100 + i).padStart(12, '0')}`,
        kind: 'knowledge' as const,
        ftsRank: 1,
        rrfScore: 1 - i / 100,
      }));
      return note ? [...docs, { ...note, rrfScore: 0.001 }] : docs;
    };
    const { outcome } = await drainTurn(
      await depsFor('admin', { search: crowded, consumeBsbLimit: consume }),
      { question: 'What do you know about the nap routine?', history: [] }
    );
    expect(consume).not.toHaveBeenCalled();
    expect(outcome.bsbRefs).toEqual([]);
  });

  it('charges the limit once when a note is used, and drops notes when it refuses', async () => {
    const consume = vi.fn(async () => false);
    const { outcome } = await drainTurn(await depsFor('admin', { consumeBsbLimit: consume }), {
      question: 'What was decided about the toddler nap time?',
      history: [],
    });
    expect(consume).toHaveBeenCalledTimes(1);
    expect(outcome.metrics.bsbLimitDenied).toBe(true);
    expect(outcome.sources.every((source) => source.kind === 'knowledge')).toBe(true);
    expect(outcome.bsbRefs).toEqual([]);
  });
});

describe('#6: map-reduce failures', () => {
  const LONG = 'Summarize the Enrolment Planning Meeting';

  it('abstains with a fixed reply and no reduce when every map section fails', async () => {
    const stream = vi.fn(mockStream);
    const mapCall: TextCall = async () => {
      throw new Error('provider down');
    };
    const { events, outcome } = await drainTurn(await depsFor('admin', { mapCall, stream }), {
      question: LONG,
      history: [],
    });
    expect(stream).not.toHaveBeenCalled();
    expect(outcome.text).toBe(MAP_FAILED_REPLY);
    expect(outcome.abstained).toBe(true);
    expect(outcome.metrics.mapMissed).toBeGreaterThan(1);
    expect(events.some((event) => event.type === 'sources')).toBe(false);
  });

  it('states partial coverage in server-written text above the summary', async () => {
    let calls = 0;
    const mapCall: TextCall = async (messages, options) => {
      calls += 1;
      if (calls === 2) throw new Error('one section fails');
      return mockMap(messages, options);
    };
    const { events, outcome } = await drainTurn(await depsFor('admin', { mapCall }), {
      question: LONG,
      history: [],
    });
    expect(outcome.status).toBe('complete');
    expect(outcome.text.startsWith('_Partial summary: ')).toBe(true);
    expect(outcome.text).toMatch(/Not covered: part \d+ of \d+/);
    // The note streams before the model's text, so the client shows it as written.
    const firstDelta = events.find((event) => event.type === 'delta');
    expect(firstDelta?.type === 'delta' && firstDelta.text.startsWith('_Partial summary')).toBe(
      true
    );
  });

  it('writes no coverage note when every section was summarized', async () => {
    const { outcome } = await drainTurn(await depsFor('admin'), { question: LONG, history: [] });
    expect(outcome.status).toBe('complete');
    expect(outcome.text).not.toContain('Partial summary');
  });

  it('returns no answer text when the reduce fails', async () => {
    const stream = vi.fn(async function* () {
      yield { type: 'text_delta' as const, text: 'A partial reduce' };
      yield { type: 'error' as const, error: 'provider failed' };
    });
    const { events, outcome } = await drainTurn(await depsFor('admin', { stream }), {
      question: LONG,
      history: [],
    });
    expect(stream).toHaveBeenCalledTimes(1);
    expect(outcome.status).toBe('error');
    expect(outcome.text).toBe('');
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'unavailable' });
  });
});

describe('#9: a failed summary lookup is an error, not a fallback', () => {
  it('reports an error when the title lookup fails', async () => {
    const stream = vi.fn(mockStream);
    const broken = fakeSupabase({ tables: {}, failingTables: ['knowledge_sources'] });
    const { events, outcome } = await drainTurn(
      await depsFor('admin', { supabase: broken.client, stream }),
      { question: 'Summarize the Staff Leave Policy', history: [] }
    );
    expect(outcome.status).toBe('error');
    expect(stream).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'unavailable' });
  });
});

describe('a failed turn logs which step failed, with safe fields only', () => {
  it('logs a retrieval failure by class and database code', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const search = vi.fn(async () => {
      throw new RetrievalError('57014');
    });
    const { events } = await drainTurn(await depsFor('admin', { search }), {
      question: 'What is the leave policy?',
      history: [],
    });
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'unavailable' });
    expect(logged).toHaveBeenCalledWith('[unified_rag] turn lookup failed', {
      name: 'RetrievalError',
      code: '57014',
    });
    logged.mockRestore();
  });

  it('logs a provider failure by status and code, never its message', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stream = vi.fn(async function* () {
      yield {
        type: 'error' as const,
        error: 'secret prompt text echoed by the provider',
        status: 404,
        code: 'model_not_found',
      };
    });
    const { events } = await drainTurn(await depsFor('admin', { stream }), {
      question: 'What is the leave policy?',
      history: [],
    });
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'unavailable' });
    const call = logged.mock.calls.find(([label]) => String(label).includes('generate'));
    expect(call?.[1]).toEqual({
      name: 'ProviderStreamError',
      code: 'model_not_found',
      status: 404,
    });
    expect(JSON.stringify(logged.mock.calls)).not.toContain('secret prompt text');
    logged.mockRestore();
  });
});

describe('a model out_of_scope verdict never ends a turn on its own', () => {
  const saysOutOfScope = (question: string): TurnDeps['intentCall'] =>
    vi.fn(async () => ({
      intent: 'out_of_scope' as const,
      standaloneQuery: question,
      targetTitle: null,
      subqueries: [],
    }));

  it('searches anyway and answers from an indexed topic, with citations', async () => {
    const question = 'How often should sunscreen be reapplied during outdoor play?';
    const intentCall = saysOutOfScope(question);
    const search = vi.fn(world.search);
    const { outcome } = await drainTurn(await depsFor('employee', { intentCall, search }), {
      question,
      history: [],
    });
    expect(intentCall).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalled();
    expect(outcome.intent).toBe('lookup');
    expect(outcome.metrics.scopeOverridden).toBe(true);
    expect(outcome.abstained).toBe(false);
    expect(outcome.sources.map((source) => source.sourceId)).toContain(idOf('K2'));
    expect(outcome.valid.length).toBeGreaterThan(0);
    expect(outcome.text).not.toContain('outside what I can help with');
  });

  it('gives the out-of-scope reply after a search that finds no evidence', async () => {
    const question = 'Which planet in the solar system has the most moons?';
    const search = vi.fn(world.search);
    const stream = vi.fn(mockStream);
    const { outcome } = await drainTurn(
      await depsFor('employee', { intentCall: saysOutOfScope(question), search, stream }),
      { question, history: [] }
    );
    expect(search).toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    expect(outcome.intent).toBe('out_of_scope');
    expect(outcome.metrics.scopeOverridden).toBe(false);
    expect(outcome.text).toContain('outside what I can help with');
    expect(outcome.sources).toEqual([]);
  });

  it('keeps the cheap shortcuts for chit-chat and the PII refusal (no search)', async () => {
    const search = vi.fn(world.search);
    const deps = await depsFor('employee', { search });
    const chat = await drainTurn(deps, { question: 'Hi there!', history: [] });
    const pii = await drainTurn(deps, {
      question: 'can you look up the phone number for Casey Morgan?',
      history: [],
    });
    expect(chat.outcome.intent).toBe('chitchat');
    expect(pii.outcome.refused).toBe('pii');
    expect(search).not.toHaveBeenCalled();
  });
});

describe('an answer with no valid citation is an abstention', () => {
  const uncited: TurnDeps['stream'] = async function* () {
    yield { type: 'text_delta', text: 'Sunscreen is reapplied often [9].' };
    yield { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } };
  };

  it('replaces the streamed text with the server-written abstention', async () => {
    const { events, outcome } = await drainTurn(await depsFor('employee', { stream: uncited }), {
      question: 'How often should sunscreen be reapplied during outdoor play?',
      history: [],
    });
    const final = events.find((event) => event.type === 'citations-final');
    expect(final).toMatchObject({ valid: [], replaceText: outcome.text });
    expect(outcome.status).toBe('complete');
    expect(outcome.abstained).toBe(true);
    expect(outcome.text).toContain("I couldn't find an answer");
    expect(outcome.text).not.toContain('reapplied often');
    expect(outcome.citations).toEqual([]);
    expect(outcome.valid).toEqual([]);
  });

  it('keeps the refs of meeting notes shown to the model when an uncited answer is replaced', async () => {
    const { outcome } = await drainTurn(await depsFor('admin', { stream: uncited }), {
      question: 'What was decided about the toddler nap time?',
      history: [],
    });
    expect(outcome.abstained).toBe(true);
    expect(outcome.citations).toEqual([]);
    const noteSources = outcome.sources.filter((source) => source.kind === 'bsb');
    expect(noteSources.length).toBeGreaterThan(0);
    // D15: a note shown to the model is recorded even though nothing cites it, so a later
    // withdrawal still redacts this turn.
    expect(outcome.bsbRefs.map((ref) => ref.sourceId).sort()).toEqual(
      [...new Set(noteSources.map((source) => source.sourceId))].sort()
    );
    expect(outcome.text).not.toContain(noteSources[0]?.title ?? '\u0000');
  });

  it('keeps a cited answer unchanged', async () => {
    const { events, outcome } = await drainTurn(await depsFor('employee'), {
      question: 'How often should sunscreen be reapplied during outdoor play?',
      history: [],
    });
    const final = events.find((event) => event.type === 'citations-final');
    expect(final).not.toHaveProperty('replaceText');
    expect(outcome.abstained).toBe(false);
    expect(outcome.valid.length).toBeGreaterThan(0);
  });
});

describe('B2 (round 2): rechecks after the quota await and Drive at delayed handoffs', () => {
  it('stops a long summary when the Google Doc is edited during the map pass', async () => {
    let edited = false;
    let calls = 0;
    const readVersion = vi.fn(async (fileId: string) =>
      edited ? '2027-01-01T00:00:00.000Z' : world.readVersion(fileId)
    );
    const mapCall: TextCall = async (messages, options) => {
      calls += 1;
      if (calls === 1) edited = true;
      return mockMap(messages, options);
    };
    const stream = vi.fn(mockStream);
    const { outcome } = await drainTurn(
      await depsFor('admin', { mapCall, stream, gate: { readVersion } }),
      { question: 'Summarize the Enrolment Planning Meeting', history: [] }
    );
    expect(stream).not.toHaveBeenCalled();
    expect(outcome.text).toContain('not available to you right now');
    expect(outcome.metrics.bsbDropped.stale_chunk).toBe(1);
    // One bounded Drive read per handoff: the gate, the first batch (its sections share one
    // check), and the next batch, which sees the edit and stops.
    expect(readVersion).toHaveBeenCalledTimes(3);
  });

  it('drops a note revoked while the quota was being charged (lookup)', async () => {
    const consumeBsbLimit = vi.fn(async () => {
      noteRowOf('B1').revoked_at = '2026-12-10T00:00:00Z';
      return true;
    });
    const { outcome } = await drainTurn(await depsFor('admin', { consumeBsbLimit }), {
      question: 'What was decided about the toddler nap time?',
      history: [],
    });
    expect(consumeBsbLimit).toHaveBeenCalledOnce();
    expect(outcome.sources.map((source) => source.sourceId)).not.toContain(idOf('B1'));
    expect(outcome.bsbRefs.map((ref) => ref.sourceId)).not.toContain(idOf('B1'));
    expect(outcome.metrics.bsbDropped.db_ineligible).toBeGreaterThanOrEqual(1);
  });

  it('drops a summary target revoked while the quota was being charged', async () => {
    const stream = vi.fn(mockStream);
    const consumeBsbLimit = vi.fn(async () => {
      noteRowOf('B2').revoked_at = '2026-12-10T00:00:00Z';
      return true;
    });
    const { outcome } = await drainTurn(await depsFor('admin', { consumeBsbLimit, stream }), {
      question: 'Summarize the Enrolment Planning Meeting',
      history: [],
    });
    expect(stream).not.toHaveBeenCalled();
    expect(outcome.text).toContain('not available to you right now');
  });
});

describe('B3 (round 2): a cancel during a handoff check stops everything after it', () => {
  it('starts no further RPC or model call once cancelled while the check is pending', async () => {
    const controller = new AbortController();
    let mapCalls = 0;
    let pendingCheck = false;
    let reads = 0;
    const readVersion = vi.fn(
      (fileId: string, options?: { signal?: AbortSignal }) =>
        new Promise<string>((resolve, reject) => {
          // The gate's own Drive read answers; the first handoff recheck hangs until cancelled.
          reads += 1;
          if (reads === 1) {
            resolve(world.readVersion(fileId));
            return;
          }
          pendingCheck = true;
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
          setTimeout(() => controller.abort(), 5);
        })
    );
    const mapCall: TextCall = async (messages, options) => {
      mapCalls += 1;
      return mockMap(messages, options);
    };
    const stream = vi.fn(mockStream);
    const deps = await depsFor('admin', { mapCall, stream, gate: { readVersion } });
    const { outcome } = await drainTurn(deps, {
      question: 'Summarize the Enrolment Planning Meeting',
      history: [],
      signal: controller.signal,
    });
    expect(pendingCheck).toBe(true);
    expect(outcome.status).toBe('aborted');
    expect(mapCalls).toBe(0);
    expect(stream).not.toHaveBeenCalled();
    // The snapshot statement follows Drive in a recheck; the cancelled recheck never reached it.
    const snapshotCalls = world.admin.calls.filter(
      (call) => call.name === 'bsb_source_snapshot_is_eligible'
    );
    expect(snapshotCalls).toHaveLength(2); // the gate's, and the post-quota recheck
  });
});

describe('#7 (round 2): the topic view lists only sources that meet the evidence line', () => {
  /** One strong note hit and one weak document hit (cosine 0.26, no full-text hit). */
  const strongNoteWeakDoc: World['search'] = async (request) => {
    const note = (await world.search(request)).find((chunk) => chunk.kind === 'bsb');
    const other = 'How often should sunscreen be reapplied?';
    const doc = (
      await world.search({ ...request, embedding: await fakeEmbed(other), queryText: other })
    ).find((chunk) => chunk.kind === 'knowledge');
    if (!(note && doc)) throw new Error('fixture hits missing');
    return [
      { ...note, ftsRank: 0.5, similarity: 0.6, rrfScore: 0.05 },
      { ...doc, ftsRank: null, similarity: 0.26, rrfScore: 0.04 },
    ];
  };
  const question = 'What do you know about the nap routine?';

  it.each([
    [
      'the note fails the live gate',
      { gate: { readVersion: async () => '2027-01-01T00:00:00.000Z' } },
    ],
    ['the quota is denied', { consumeBsbLimit: async () => false }],
  ] as const)('renders no weak document when %s', async (_label, overrides) => {
    const { outcome } = await drainTurn(
      await depsFor('admin', { search: strongNoteWeakDoc, ...overrides }),
      { question, history: [] }
    );
    expect(outcome.text).toContain("I couldn't find anything about");
    expect(outcome.bsbRefs).toEqual([]);
    expect(outcome.metrics.selected).toBe(0);
  });

  it('still lists the strong note when it passes', async () => {
    const { outcome } = await drainTurn(await depsFor('admin', { search: strongNoteWeakDoc }), {
      question,
      history: [],
    });
    expect(outcome.metrics.selected).toBe(1);
    expect(outcome.bsbRefs).toHaveLength(1);
  });
});

describe('S4: no raw excerpt reaches the client outside a model answer', () => {
  /** A readable document that holds a private field (fictional). */
  const PRIVATE = 'Home phone of the fictional employee Alex Rowe: 0491 570 006';
  const withPrivateField: World['search'] = async (request) =>
    (await world.search(request)).map((chunk) =>
      chunk.kind === 'knowledge' ? { ...chunk, chunkText: `${PRIVATE}. ${chunk.chunkText}` } : chunk
    );

  it('sends a title-only sources frame on the answer path', async () => {
    const { events } = await drainTurn(await depsFor('employee', { search: withPrivateField }), {
      question: 'How often should sunscreen be reapplied during outdoor play?',
      history: [],
    });
    const frames = events.filter((event) => event.type === 'sources');
    expect(frames.length).toBe(1);
    for (const frame of frames) {
      expect(JSON.stringify(frame)).not.toContain('0491 570 006');
      for (const source of frame.type === 'sources' ? frame.sources : []) {
        expect(Object.keys(source).sort()).toEqual(['kind', 'locator', 'n', 'sourceId', 'title']);
      }
    }
  });

  it('renders the topic view without excerpts', async () => {
    const { outcome, events } = await drainTurn(
      await depsFor('employee', { search: withPrivateField }),
      { question: 'What do you know about sunscreen?', history: [] }
    );
    expect(outcome.metrics.selected).toBeGreaterThan(0);
    expect(outcome.text).not.toContain('0491 570 006');
    expect(JSON.stringify(events)).not.toContain('0491 570 006');
  });

  it('rejects a sources frame that carries an excerpt', () => {
    expect(() =>
      encodeStreamEvent({
        type: 'sources',
        sources: [
          {
            n: 1,
            kind: 'knowledge',
            sourceId: idOf('K2'),
            title: 'Sun safety',
            locator: 'part 1',
            snippet: 'text',
          } as unknown as StreamSource,
        ],
      })
    ).toThrow();
  });
});

describe('B2 (re-check): the final gate runs inside each model request', () => {
  const REVOKED = '2026-12-10T00:00:00Z';

  /** Drives the turn by hand: at the first event `pauseAt` matches, runs `whilePaused`. */
  async function driveWithPause(
    deps: TurnDeps,
    input: TurnInput,
    pauseAt: (event: StreamEvent) => boolean,
    whilePaused: () => void,
    onEvent: (event: StreamEvent) => void = () => {}
  ): Promise<{ events: Array<StreamEvent>; outcome: TurnOutcome; paused: boolean }> {
    const turn = runRagTurn(deps, input);
    const events: Array<StreamEvent> = [];
    let paused = false;
    let next = await turn.next();
    while (!next.done) {
      events.push(next.value);
      onEvent(next.value);
      if (!paused && pauseAt(next.value)) {
        // The consumer is paused here: the turn is suspended at this yield.
        paused = true;
        whilePaused();
      }
      next = await turn.next();
    }
    return { events, outcome: next.value, paused };
  }

  it('answer: a note withdrawn while the consumer is paused after `sources` never reaches the model', async () => {
    const stream = vi.fn(mockStream);
    const { outcome, events, paused } = await driveWithPause(
      await depsFor('admin', { stream }),
      { question: 'What was decided about the toddler nap time?', history: [] },
      (event) => event.type === 'sources',
      () => {
        noteRowOf('B1').revoked_at = REVOKED;
      }
    );
    expect(paused).toBe(true);
    expect(stream).not.toHaveBeenCalled();
    expect(outcome.text).toBe(WITHHELD_REPLY);
    expect(outcome.citations).toEqual([]);
    // The sources frame already named the note, so its ref is kept for provenance.
    expect(outcome.bsbRefs.map((ref) => ref.sourceId)).toContain(idOf('B1'));
    expect(outcome.metrics.bsbDropped.db_ineligible).toBe(1);
    const final = events.find((event) => event.type === 'citations-final');
    expect(final).toMatchObject({ replaceText: WITHHELD_REPLY });
  });

  it('answer: a Google Doc edited while paused after `sources` withholds the request (Drive first)', async () => {
    let edited = false;
    const readVersion = vi.fn(async (fileId: string) =>
      edited ? '2027-01-01T00:00:00.000Z' : world.readVersion(fileId)
    );
    const stream = vi.fn(mockStream);
    const { outcome } = await driveWithPause(
      await depsFor('admin', { stream, gate: { readVersion } }),
      { question: 'What was decided about the toddler nap time?', history: [] },
      (event) => event.type === 'sources',
      () => {
        edited = true;
      }
    );
    expect(stream).not.toHaveBeenCalled();
    expect(outcome.text).toBe(WITHHELD_REPLY);
    // Every note in the request was re-read from Drive after the pause.
    const notes = new Set(outcome.bsbRefs.map((ref) => ref.sourceId));
    expect(notes.size).toBeGreaterThan(0);
    expect(outcome.metrics.bsbDropped.drive_changed).toBe(notes.size);
  });

  it('answer: note A revoked between the final gate’s two Drive reads means no model call', async () => {
    let notes: Array<string> = [];
    let revoked = false;
    const fileOf = (sourceId: string) =>
      String(world.noteRows.find((row) => row.id === sourceId)?.drive_file_id);
    const readVersion = vi.fn(async (fileId: string) => {
      const version = world.readVersion(fileId);
      const [a, b] = notes;
      if (!(a && b) || revoked || fileId !== fileOf(b)) return version;
      // The final gate's read of A has answered; A is revoked while B's read is pending.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const rowA = world.noteRows.find((row) => row.id === a);
      if (rowA) rowA.revoked_at = REVOKED;
      revoked = true;
      return version;
    });
    const stream = vi.fn(mockStream);
    const { outcome } = await driveWithPause(
      await depsFor('admin', { stream, gate: { readVersion } }),
      { question: 'What was decided about the toddler nap time?', history: [] },
      (event) => event.type === 'sources',
      () => {},
      (event) => {
        if (event.type === 'sources') {
          notes = [
            ...new Set(event.sources.filter((s) => s.kind === 'bsb').map((s) => s.sourceId)),
          ];
        }
      }
    );
    expect(notes.length).toBeGreaterThanOrEqual(2);
    expect(revoked).toBe(true);
    expect(stream).not.toHaveBeenCalled();
    expect(outcome.text).toBe(WITHHELD_REPLY);
    // One statement judged the whole set after both reads, and said no.
    expect(outcome.metrics.bsbDropped.db_ineligible).toBe(1);
    const setCalls = world.admin.calls.filter(
      (call) => call.name === 'bsb_sources_snapshot_eligible'
    );
    expect(setCalls.at(-1)?.args?.p_snapshots).toHaveLength(notes.length);
  });

  it('answer: an unchanged note passes the final gate and is answered', async () => {
    const stream = vi.fn(mockStream);
    const { outcome } = await drainTurn(await depsFor('admin', { stream }), {
      question: 'What was decided about the toddler nap time?',
      history: [],
    });
    expect(stream).toHaveBeenCalledOnce();
    expect(outcome.citations.length).toBeGreaterThan(0);
  });

  it('answer: a retryable failure, then a revocation, sends no second request with the text', async () => {
    const inputs: Array<Parameters<StreamFn>[0]> = [];
    // The provider fails in a retryable way; the note is revoked right after.
    const stream: StreamFn = async function* (input) {
      inputs.push(input);
      noteRowOf('B1').revoked_at = REVOKED;
      yield { type: 'error', error: 'unavailable' };
    };
    const { outcome } = await drainTurn(await depsFor('admin', { stream }), {
      question: 'What was decided about the toddler nap time?',
      history: [],
    });
    // One request, sent with SDK retries off, and the turn doesn't retry it either.
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.maxRetries).toBe(0);
    expect(outcome.status).toBe('error');
    expect(outcome.text).toBe('');
  });

  it('map call: a retryable failure, then a revocation, sends no later section', async () => {
    let calls = 0;
    let startedAfterFailure = 0;
    let failed = false;
    const mapCall: TextCall = async () => {
      calls += 1;
      if (failed) startedAfterFailure += 1;
      // Yield once so the sections of the first batch all start before any of them fails.
      await Promise.resolve();
      // A retryable provider failure; the note is revoked right after it.
      failed = true;
      noteRowOf('B2').revoked_at = REVOKED;
      throw new Error('unavailable');
    };
    const stream = vi.fn(mockStream);
    const { outcome } = await drainTurn(await depsFor('admin', { mapCall, stream }), {
      question: 'Summarize the Enrolment Planning Meeting',
      history: [],
    });
    // Only the first batch (one shared gate, before the revocation) was sent; the failed sections
    // were not resent and no later section started.
    expect(calls).toBeGreaterThan(0);
    expect(startedAfterFailure).toBe(0);
    expect(stream).not.toHaveBeenCalled();
    expect(outcome.text).toContain('not available to you right now');
  });

  it('map call: a note withdrawn while paused before the map pass reaches no map call', async () => {
    const mapCall = vi.fn(mockMap);
    const stream = vi.fn(mockStream);
    const { outcome, paused } = await driveWithPause(
      await depsFor('admin', { mapCall, stream }),
      { question: 'Summarize the Enrolment Planning Meeting', history: [] },
      (event) => event.type === 'status' && event.phase === 'reading',
      () => {
        noteRowOf('B2').revoked_at = REVOKED;
      }
    );
    expect(paused).toBe(true);
    expect(mapCall).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    expect(outcome.text).toContain('not available to you right now');
  });

  it('reduce: a note withdrawn while paused after `sources` never reaches the reduce', async () => {
    const mapCall = vi.fn(mockMap);
    const stream = vi.fn(mockStream);
    const { outcome, events, paused } = await driveWithPause(
      await depsFor('admin', { mapCall, stream }),
      { question: 'Summarize the Enrolment Planning Meeting', history: [] },
      (event) => event.type === 'sources',
      () => {
        noteRowOf('B2').revoked_at = REVOKED;
      }
    );
    expect(paused).toBe(true);
    expect(mapCall).toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    expect(outcome.text).toContain('not available to you right now');
    expect(outcome.citations).toEqual([]);
    // Anything already shown (a coverage preface) is replaced by the server text.
    const final = events.find((event) => event.type === 'citations-final');
    expect(final).toMatchObject({ replaceText: outcome.text });
  });
});

describe('R2-5: knowledge access is stamped from what the turn retrieved', () => {
  const question = 'How often should sunscreen be reapplied during outdoor play?';
  type Search = TurnDeps['search'];
  const withLevel =
    (level: string | null | undefined): Search =>
    async (request) =>
      (await world.search(request)).map((chunk) =>
        chunk.kind === 'knowledge' ? { ...chunk, accessLevel: level } : chunk
      );

  it('stamps all when every knowledge source in the prompt was retrieved as all', async () => {
    const { outcome } = await drainTurn(await depsFor('employee'), { question, history: [] });
    expect(outcome.sources.some((source) => source.kind === 'knowledge')).toBe(true);
    expect(outcome.knowledgeAccess).toBe('all');
  });

  it('keeps the retrieved level when the source is reclassified mid-turn (no re-lookup)', async () => {
    // Retrieved as admin-only; the table now says `all` for every row the fixtures hold.
    const { outcome } = await drainTurn(await depsFor('admin', { search: withLevel('admin') }), {
      question,
      history: [],
    });
    expect(outcome.knowledgeAccess).toBe('admin');
  });

  it('fails closed to admin when a retrieved level is missing or unknown', async () => {
    for (const level of [null, undefined, 'staff']) {
      const { outcome } = await drainTurn(await depsFor('employee', { search: withLevel(level) }), {
        question,
        history: [],
      });
      expect(outcome.sources.some((source) => source.kind === 'knowledge')).toBe(true);
      expect(outcome.knowledgeAccess).toBe('admin');
    }
  });

  it('stamps all for a fixed reply that drew on no source', async () => {
    const { outcome } = await drainTurn(await depsFor('employee'), {
      question: 'Hi there!',
      history: [],
    });
    expect(outcome.knowledgeAccess).toBe('all');
  });
});

describe('multi-turn PR2: stored state and the bare-pick shortcut', () => {
  const ORIGIN = '0e1a3c51-5555-4555-9555-000000000001';
  const REQUEST = 'Summarize the leave or the ops notes. What are the main points?';
  /** The literal C2 reply (not imported: the test pins the user-facing text). */
  const NO_LIST_TEXT =
    "I don't have a current list to pick from. Ask again and I'll list the options.";
  /** B1 as the list showed it (its recorded `bsb_refs` snapshot). */
  const B1_SHOWN = { version: '2026-03-10T09:00:00+00:00', revision: 3 };
  const B1_NEXT = '2026-12-12T07:00:00+00:00';

  /** One part of the snapshot changes at a time, so each comparison is tested on its own. */
  type SnapshotChange = 'revision' | 'version';
  const SNAPSHOT_CHANGES: Array<SnapshotChange> = ['revision', 'version'];

  /**
   * B1 re-approved since the list was shown, eligible now: a new content revision at the same
   * Drive version, or a new Drive version at the same revision. Returns the new snapshot.
   */
  function reapproveB1(change: SnapshotChange): { version: string; revision: number } {
    const next =
      change === 'revision'
        ? { version: B1_SHOWN.version, revision: B1_SHOWN.revision + 1 }
        : { version: B1_NEXT, revision: B1_SHOWN.revision };
    Object.assign(noteRowOf('B1'), {
      content_revision: next.revision,
      source_modified_at: next.version,
    });
    const note = world.notes.find((n) => n.id === idOf('B1'));
    if (note) note.driveVersion = next.version;
    return next;
  }

  function list(overrides: Partial<OptionList> = {}): OptionList {
    return {
      turnId: ORIGIN,
      turnsAgo: 0,
      distanceVerified: true,
      shape: 'options',
      pending: 'summarize',
      options: [
        { kind: 'knowledge', sourceId: idOf('K1') },
        { kind: 'bsb', sourceId: idOf('B1'), snapshot: B1_SHOWN },
      ],
      request: REQUEST,
      originTurnId: ORIGIN,
      ...overrides,
    };
  }

  function withList(question: string, options: Partial<OptionList> | null = {}): TurnInput {
    return {
      question,
      history: [REQUEST],
      conversation: emptyConversation({ list: options === null ? null : list(options) }),
    };
  }

  /** Every provider call a turn can make, counted. */
  function counted() {
    return {
      embed: vi.fn((text: string, _signal?: AbortSignal) => fakeEmbed(text)),
      search: vi.fn((request: Parameters<World['search']>[0]) => world.search(request)),
      stream: vi.fn(mockStream),
      mapCall: vi.fn(mockMap),
      intentCall: vi.fn(async () => ({})),
    };
  }

  function expectNoProviderCall(spy: ReturnType<typeof counted>): void {
    expect(spy.embed).not.toHaveBeenCalled();
    expect(spy.search).not.toHaveBeenCalled();
    expect(spy.stream).not.toHaveBeenCalled();
    expect(spy.mapCall).not.toHaveBeenCalled();
    expect(spy.intentCall).not.toHaveBeenCalled();
  }

  it('summarizes exactly the picked note with the origin question, and no intent call', async () => {
    const spy = counted();
    const { outcome } = await drainTurn(await depsFor('admin', spy), withList('Number 2'));
    expect(spy.intentCall).not.toHaveBeenCalled();
    expect(spy.search).not.toHaveBeenCalled();
    expect(outcome.intent).toBe('summarize');
    expect(outcome.metrics.planSource).toBe('shortcut');
    expect(outcome.sources.map((source) => source.sourceId)).toEqual([idOf('B1')]);
    const prompt = JSON.stringify(spy.stream.mock.calls[0]?.[0].messages);
    expect(prompt).toContain('What are the main points?');
    expect(prompt).not.toContain('Number 2');
    expect(outcome.turnState).toEqual({
      v: 1,
      shape: 'summary',
      pending: null,
      options: [],
      subject: [{ kind: 'bsb', sourceId: idOf('B1') }],
      origin: ORIGIN,
    });
  });

  it('summarizes a picked document through the RLS loader', async () => {
    const { outcome } = await drainTurn(await depsFor('employee'), withList('the first one'));
    expect(outcome.sources.map((source) => source.sourceId)).toEqual([idOf('K1')]);
    expect(outcome.status).toBe('complete');
  });

  it.each([
    ['no list', null],
    ['an older list', { turnsAgo: 1 }],
    ['out of range', { options: [{ kind: 'knowledge' as const, sourceId: idOf('K1') }] }],
    [
      'an entry out of scope',
      { options: [null, { kind: 'knowledge' as const, sourceId: idOf('K1') }] },
    ],
  ])('gives the fixed no-list reply with no search or model call: %s', async (_label, options) => {
    const spy = counted();
    const message =
      _label === 'out of range' ? '3' : _label === 'an entry out of scope' ? '#1' : '1';
    const { outcome } = await drainTurn(await depsFor('admin', spy), withList(message, options));
    expect(outcome.text).toBe(NO_LIST_TEXT);
    // Item 3: no provider call of any kind (no embedding, search, generation, map or intent).
    expectNoProviderCall(spy);
    expect(outcome.metrics.planSource).toBe('shortcut');
    expect(outcome.turnState?.shape).toBe('fixed');
  });

  it('never summarizes a picked note for a reader without BSB scope', async () => {
    const spy = counted();
    const { outcome } = await drainTurn(await depsFor('employee', spy), withList('2'));
    expect(outcome.text).toContain('not available to you right now');
    expect(spy.stream).not.toHaveBeenCalled();
    expect(outcome.bsbRefs).toEqual([]);
  });

  it('never summarizes a picked note revoked since the list was shown', async () => {
    Object.assign(noteRowOf('B1'), { revoked_at: '2026-12-11T00:00:00Z' });
    const spy = counted();
    const { outcome } = await drainTurn(await depsFor('admin', spy), withList('option 2'));
    expect(outcome.text).toContain('not available to you right now');
    expect(spy.stream).not.toHaveBeenCalled();
    expect(outcome.turnState?.shape).toBe('fixed');
  });

  it('looks a picked topic entry up, scoped to that source only (no broadening)', async () => {
    const spy = counted();
    const { outcome } = await drainTurn(
      await depsFor('employee', spy),
      withList('1', {
        shape: 'topic',
        pending: 'lookup',
        options: [{ kind: 'knowledge', sourceId: idOf('K1') }],
        request: 'What do you know about annual leave?',
      })
    );
    expect(spy.search).toHaveBeenCalledTimes(1);
    expect(spy.search.mock.calls[0]?.[0].sourceIds).toEqual([idOf('K1')]);
    expect(outcome.intent).toBe('lookup');
    expect(outcome.sources.every((source) => source.sourceId === idOf('K1'))).toBe(true);
    expect(outcome.turnState).toMatchObject({ shape: 'answer', origin: ORIGIN });
  });

  describe('rule: a pick runs only against the meeting-note snapshot that was shown', () => {
    it.each(SNAPSHOT_CHANGES)(
      'summary pick: a note re-approved since the state read (new %s) is not available',
      async (change) => {
        reapproveB1(change);
        const spy = counted();
        const { outcome } = await drainTurn(await depsFor('admin', spy), withList('Number 2'));
        expect(outcome.text).toContain('not available to you right now');
        expect(spy.stream).not.toHaveBeenCalled();
        expect(spy.mapCall).not.toHaveBeenCalled();
        expect(outcome.bsbRefs).toEqual([]);
      }
    );

    it('summary pick: a note option with no recorded snapshot is never loaded', async () => {
      const spy = counted();
      const { outcome } = await drainTurn(
        await depsFor('admin', spy),
        withList('2', {
          options: [
            { kind: 'knowledge', sourceId: idOf('K1') },
            { kind: 'bsb', sourceId: idOf('B1') },
          ],
        })
      );
      expect(outcome.text).toContain('not available to you right now');
      expect(spy.stream).not.toHaveBeenCalled();
    });

    const topicB1 = (snapshot: { version: string; revision: number } = B1_SHOWN) => ({
      shape: 'topic' as const,
      pending: 'lookup' as const,
      options: [{ kind: 'bsb' as const, sourceId: idOf('B1'), snapshot }],
      request: 'What was decided about nap time in the toddler room?',
    });

    it('topic pick: answers from the note at the shown snapshot', async () => {
      const spy = counted();
      const { outcome } = await drainTurn(await depsFor('admin', spy), withList('1', topicB1()));
      expect(outcome.status).toBe('complete');
      expect(outcome.sources.map((source) => source.sourceId)).toEqual([idOf('B1')]);
      expect(outcome.bsbRefs).toEqual([{ sourceId: idOf('B1'), ...B1_SHOWN }]);
      expect(spy.intentCall).not.toHaveBeenCalled();
    });

    it.each(SNAPSHOT_CHANGES)(
      'topic pick: a note re-approved since the state read (new %s) is not available',
      async (change) => {
        reapproveB1(change);
        const spy = counted();
        const { outcome } = await drainTurn(await depsFor('admin', spy), withList('1', topicB1()));
        expect(outcome.text).toContain('not available to you right now');
        expect(outcome.metrics.bsbDropped).toEqual({ stale_chunk: 1 });
        expectNoProviderCall(spy);
      }
    );

    it.each(SNAPSHOT_CHANGES)(
      'topic pick: a re-approval (new %s) after the check never answers from it',
      async (change) => {
        // The entry check passes at the shown snapshot; then the note is re-approved and the index
        // returns chunks of the new revision, which the live gate alone would accept.
        const shown = await world.search({
          embedding: await fakeEmbed('nap time toddler room'),
          queryText: 'nap time toddler room',
          scope: await scopeFor('admin'),
          sourceIds: [idOf('B1')],
        });
        expect(shown.length).toBeGreaterThan(0);
        const search = vi.fn(async () => {
          const next = reapproveB1(change);
          return shown.map((chunk) => ({
            ...chunk,
            sourceRevision: next.revision,
            sourceVersion: next.version,
          }));
        });
        const spy = { ...counted(), search };
        const { outcome } = await drainTurn(await depsFor('admin', spy), withList('1', topicB1()));
        expect(search).toHaveBeenCalledTimes(1);
        expect(outcome.sources).toEqual([]);
        expect(outcome.bsbRefs).toEqual([]);
        expect(spy.stream).not.toHaveBeenCalled();
        expect(outcome.metrics.bsbDropped.stale_chunk).toBe(shown.length);
      }
    );
  });

  it("topic pick of a note keeps only that note's chunks from the search", async () => {
    let returned: Awaited<ReturnType<World['search']>> = [];
    const search = vi.fn(async (request: Parameters<World['search']>[0]) => {
      const { sourceIds: _ignored, ...unscoped } = request;
      returned = await world.search(unscoped);
      return returned;
    });
    const { outcome } = await drainTurn(
      await depsFor('admin', { search }),
      withList('1', {
        shape: 'topic',
        pending: 'lookup',
        options: [{ kind: 'bsb', sourceId: idOf('B1'), snapshot: B1_SHOWN }],
        request: 'What was decided about nap time, annual leave and sunscreen?',
      })
    );
    expect(returned.some((chunk) => chunk.sourceId !== idOf('B1'))).toBe(true);
    expect(outcome.sources.length).toBeGreaterThan(0);
    expect(new Set(outcome.sources.map((source) => source.sourceId))).toEqual(
      new Set([idOf('B1')])
    );
    expect(outcome.status).toBe('complete');
    expect(outcome.citations.length).toBeGreaterThan(0);
    expect(new Set(outcome.citations.map((citation) => citation.sourceId))).toEqual(
      new Set([idOf('B1')])
    );
  });

  describe('rule: a picked document is used only if the caller can read it through RLS now', () => {
    const topicK1 = {
      shape: 'topic' as const,
      pending: 'lookup' as const,
      options: [{ kind: 'knowledge' as const, sourceId: idOf('K1') }],
      request: 'What do you know about annual leave?',
    };

    it('a document made admin-only between the state read and retrieval is not available', async () => {
      const row = world.knowledgeRows.find((r) => r.id === idOf('K1'));
      if (row) row.access_level = 'admin';
      // The service-role search still returns it (it was read before the change).
      const adminScope = await scopeFor('admin');
      const search = vi.fn(async (request: Parameters<World['search']>[0]) =>
        world.search({ ...request, scope: adminScope })
      );
      const spy = { ...counted(), search };
      const { outcome } = await drainTurn(await depsFor('employee', spy), withList('1', topicK1));
      expect(outcome.text).toContain('not available to you right now');
      expect(outcome.sources).toEqual([]);
      expectNoProviderCall(spy);
    });

    it('keeps only chunks of the picked document from the search', async () => {
      let returned: Awaited<ReturnType<World['search']>> = [];
      const search = vi.fn(async (request: Parameters<World['search']>[0]) => {
        const { sourceIds: _ignored, ...unscoped } = request;
        returned = await world.search(unscoped);
        return returned;
      });
      const { outcome } = await drainTurn(
        await depsFor('employee', { search }),
        withList('1', { ...topicK1, request: 'How much annual leave and sunscreen?' })
      );
      expect(search).toHaveBeenCalledTimes(1);
      // The search returned a competing source, and it was filtered out.
      expect(returned.some((chunk) => chunk.sourceId !== idOf('K1'))).toBe(true);
      expect(returned.some((chunk) => chunk.sourceId === idOf('K1'))).toBe(true);
      expect(outcome.sources.length).toBeGreaterThan(0);
      expect(new Set(outcome.sources.map((source) => source.sourceId))).toEqual(
        new Set([idOf('K1')])
      );
      // The completed answer cites the picked document.
      expect(outcome.status).toBe('complete');
      expect(outcome.citations.length).toBeGreaterThan(0);
      expect(new Set(outcome.citations.map((citation) => citation.sourceId))).toEqual(
        new Set([idOf('K1')])
      );
    });

    it('review r2: access lost after the entry check: no admin-only text reaches any model', async () => {
      const row = world.knowledgeRows.find((r) => r.id === idOf('K1'));
      const adminScope = await scopeFor('admin');
      let searchText: Array<string> = [];
      // The entry check passes; then the document becomes admin-only while the service-role
      // search, which already ran, still returns its chunks.
      const search = vi.fn(async (request: Parameters<World['search']>[0]) => {
        const hits = await world.search({ ...request, scope: adminScope });
        if (row) row.access_level = 'admin';
        searchText = hits.map((hit) => hit.chunkText);
        return hits;
      });
      const spy = { ...counted(), search };
      const { outcome } = await drainTurn(await depsFor('employee', spy), withList('1', topicK1));
      expect(search).toHaveBeenCalledTimes(1);
      expect(searchText.length).toBeGreaterThan(0);
      expect(outcome.text).toContain('not available to you right now');
      expect(outcome.sources).toEqual([]);
      expect(spy.stream).not.toHaveBeenCalled();
      expect(spy.mapCall).not.toHaveBeenCalled();
      const prompts = JSON.stringify([spy.stream.mock.calls, spy.mapCall.mock.calls]);
      for (const text of searchText) expect(prompts).not.toContain(text.slice(0, 40));
      expect(outcome.text).not.toContain('Staff Leave Policy');
    });

    it('review r3: weak hits while access changes: no search-derived title in the reply', async () => {
      const row = world.knowledgeRows.find((r) => r.id === idOf('K1'));
      const adminScope = await scopeFor('admin');
      const SEARCH_TITLE = 'SEARCH-ONLY-TITLE-7731';
      // Weak evidence only (no full-text hit, low similarity), so the RLS text re-read is skipped;
      // the document becomes admin-only during the search.
      const search = vi.fn(async (request: Parameters<World['search']>[0]) => {
        const hits = await world.search({ ...request, scope: adminScope });
        if (row) row.access_level = 'admin';
        return hits.map((hit) => ({
          ...hit,
          sourceTitle: SEARCH_TITLE,
          ftsRank: null,
          similarity: 0.05,
        }));
      });
      const spy = { ...counted(), search };
      const { outcome } = await drainTurn(await depsFor('employee', spy), withList('1', topicK1));
      expect(search).toHaveBeenCalledTimes(1);
      expect(outcome.abstained).toBe(true);
      expect(outcome.text).toContain('not available to you right now');
      expect(outcome.text).not.toContain(SEARCH_TITLE);
      expect(outcome.text).not.toContain('Staff Leave Policy');
      expect(spy.stream).not.toHaveBeenCalled();
    });

    it('review r3: a weak result names the document by its RLS-read title only', async () => {
      const SEARCH_TITLE = 'SEARCH-ONLY-TITLE-7731';
      const search = vi.fn(async (request: Parameters<World['search']>[0]) =>
        (await world.search(request)).map((hit) => ({
          ...hit,
          sourceTitle: SEARCH_TITLE,
          ftsRank: null,
          similarity: 0.05,
        }))
      );
      const spy = { ...counted(), search };
      const { outcome } = await drainTurn(await depsFor('employee', spy), withList('1', topicK1));
      expect(outcome.abstained).toBe(true);
      expect(outcome.text).toContain('Staff Leave Policy');
      expect(outcome.text).not.toContain(SEARCH_TITLE);
      expect(spy.stream).not.toHaveBeenCalled();
    });

    it('review r2: the model gets the RLS-read text, never the search result text', async () => {
      const MARKER = 'SEARCH-ONLY-TEXT-8812';
      const search = vi.fn(async (request: Parameters<World['search']>[0]) =>
        (await world.search(request)).map((hit) => ({
          ...hit,
          chunkText: `${MARKER} ${hit.chunkText}`,
        }))
      );
      const spy = { ...counted(), search };
      const { outcome } = await drainTurn(await depsFor('employee', spy), withList('1', topicK1));
      expect(outcome.status).toBe('complete');
      expect(outcome.sources.length).toBeGreaterThan(0);
      expect(spy.stream).toHaveBeenCalled();
      expect(JSON.stringify(spy.stream.mock.calls)).not.toContain(MARKER);
      expect(outcome.sources.some((source) => source.text.includes(MARKER))).toBe(false);
    });

    it('review r2: a failed RLS chunk read uses no text (fail closed)', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const rls = world.rlsFor('employee').client;
      const supabase = {
        ...rls,
        from: (table: string) =>
          table === 'knowledge_embeddings'
            ? fakeSupabase({ tables: {}, failingTables: ['knowledge_embeddings'] }).client.from(
                table
              )
            : rls.from(table),
      } as unknown as TurnDeps['supabase'];
      const spy = counted();
      const { outcome } = await drainTurn(
        await depsFor('employee', { ...spy, supabase }),
        withList('1', topicK1)
      );
      errors.mockRestore();
      expect(outcome.text).toContain('not available to you right now');
      expect(spy.stream).not.toHaveBeenCalled();
    });
  });

  it('stores the options of an ambiguous summary in displayed order', async () => {
    const { outcome } = await drainTurn(await depsFor('admin'), {
      question: 'Summarize the meeting',
      history: [],
    });
    expect(outcome.turnState?.shape).toBe('options');
    if (outcome.turnState?.shape !== 'options') return;
    expect(outcome.turnState.pending).toBe('summarize');
    const noteOptions = outcome.turnState.options.filter((ref) => ref.kind === 'bsb');
    for (const ref of noteOptions) {
      expect(outcome.bsbRefs.map((r) => r.sourceId)).toContain(ref.sourceId);
    }
  });

  it('stores a topic list as a lookup list, and an answer as answer', async () => {
    const topic = await drainTurn(await depsFor('employee'), {
      question: 'What do you know about sunscreen?',
      history: [],
    });
    expect(topic.outcome.turnState).toMatchObject({ shape: 'topic', pending: 'lookup' });
    expect(topic.outcome.turnState?.options.length).toBeGreaterThan(0);
    const answer = await drainTurn(await depsFor('employee'), {
      question: 'How often should sunscreen be reapplied?',
      history: [],
    });
    expect(answer.outcome.turnState).toEqual({
      v: 1,
      shape: 'answer',
      pending: null,
      options: [],
      subject: [],
    });
  });

  it('stores no state for a failed turn', async () => {
    const search: World['search'] = async () => {
      throw new RetrievalError('XX000');
    };
    const { outcome } = await drainTurn(await depsFor('employee', { search }), {
      question: 'How often should sunscreen be reapplied?',
      history: [],
    });
    expect(outcome.status).toBe('error');
    expect(outcome.turnState).toBeNull();
  });

  it('reports the shortcut and the loaded counters on the span, as enums and counts', async () => {
    const { turnSpanAttributes } = await import('@/lib/ai/rag/turn');
    const { outcome } = await drainTurn(await depsFor('admin'), {
      question: '1',
      history: [],
      conversation: emptyConversation({
        metrics: { stateMissing: 2, stateReadFailed: false, dropped: { turn_redacted: 1 } },
      }),
    });
    const attributes = turnSpanAttributes(outcome);
    expect(attributes).toMatchObject({
      'rag.plan_source': 'shortcut',
      'rag.pick_miss': 'no_list',
      'rag.state_missing': 2,
      'rag.referents_dropped.turn_redacted': 1,
      'rag.turn_state': 'fixed',
    });
    expect(JSON.stringify(attributes)).not.toContain(NO_LIST_TEXT);
  });
});
