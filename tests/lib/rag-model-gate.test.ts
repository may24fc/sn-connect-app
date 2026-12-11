// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { type StreamFn, WITHHELD_REPLY, generateAnswer } from '@/lib/ai/rag/generate';
import { guardedModelCall } from '@/lib/ai/rag/model-gate';
import type { StreamEvent } from '@/lib/ai/rag/stream-events';
import type { ContextSource } from '@/lib/ai/rag/types';

/** B2 (re-check): the final gate and the request it guards are one step. */

const source: ContextSource = {
  n: 1,
  kind: 'bsb',
  sourceId: '00000000-0000-4000-8000-000000000001',
  title: 'Fictional planning meeting',
  date: '2026-11-02T00:00:00.000Z',
  version: '2026-11-02T00:00:00.000Z',
  revision: 1,
  chunkIndex: 0,
  text: 'Fictional note text.',
  startOffset: 0,
  endOffset: 20,
  sha256: null,
  driveFileId: 'fictional-doc',
};

const answering: StreamFn = async function* () {
  yield { type: 'text_delta', text: 'An answer [1].' };
  yield { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' };
};

async function drain(run: AsyncGenerator<StreamEvent, unknown>): Promise<Array<StreamEvent>> {
  const events: Array<StreamEvent> = [];
  for (let next = await run.next(); !next.done; next = await run.next()) events.push(next.value);
  return events;
}

describe('guardedModelCall', () => {
  it('starts the request only after the gate passes', async () => {
    const start = vi.fn(() => 'started');
    expect(await guardedModelCall(async () => true, start)).toEqual({ ok: true, value: 'started' });
    expect(start).toHaveBeenCalledOnce();
  });

  it('never starts the request when the gate fails or throws', async () => {
    const start = vi.fn(() => 'started');
    expect(await guardedModelCall(async () => false, start)).toEqual({ ok: false });
    expect(
      await guardedModelCall(async () => {
        throw new Error('gate failed');
      }, start)
    ).toEqual({ ok: false });
    expect(start).not.toHaveBeenCalled();
  });
});

describe('generateAnswer with a final gate', () => {
  it('opens no provider stream when the gate withholds, and replaces the answer', async () => {
    const stream = vi.fn(answering);
    const run = generateAnswer({
      messages: [{ role: 'user', content: 'Question' }],
      sources: [source],
      stream,
      beforeRequest: async () => false,
    });
    const events = await drain(run);
    expect(stream).not.toHaveBeenCalled();
    expect(events).toEqual([
      { type: 'citations-final', valid: [], removed: [], replaceText: WITHHELD_REPLY },
    ]);
  });

  it('streams the answer when the gate passes', async () => {
    const stream = vi.fn(answering);
    const events = await drain(
      generateAnswer({
        messages: [{ role: 'user', content: 'Question' }],
        sources: [source],
        stream,
        beforeRequest: async () => true,
      })
    );
    expect(stream).toHaveBeenCalledOnce();
    expect(events.some((event) => event.type === 'delta')).toBe(true);
  });
});
