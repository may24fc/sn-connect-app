// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '@/lib/ai/rag/stream-events';
import type { TextCall } from '@/lib/ai/rag/summarize';
import { type TurnDeps, type TurnInput, type TurnOutcome, runRagTurn } from '@/lib/ai/rag/turn';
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
