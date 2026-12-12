import { type StreamEvent, encodeStreamEvent } from '@/lib/ai/rag/stream-events';
import { describe, expect, it } from 'vitest';
import { type ChatFrame, readChatFrames } from './streamFrames';

const THREAD = '11111111-1111-4111-8111-111111111111';
const TURN = '22222222-2222-4222-8222-222222222222';
const SOURCE = '33333333-3333-4333-8333-333333333333';

/** A hand-built frame: v1 frames and deliberately invalid ones. */
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
/** A v2 frame from the server's own encoder, so a contract change fails these tests. */
const v2 = (event: StreamEvent) => encodeStreamEvent(event);

/** A body that delivers `chunks` one by one, like a network that splits frames anywhere. */
function bodyOf(chunks: Array<string | Uint8Array>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

async function collect(chunks: Array<string | Uint8Array>): Promise<ChatFrame[]> {
  const frames: ChatFrame[] = [];
  for await (const item of readChatFrames(bodyOf(chunks))) frames.push(item);
  return frames;
}

describe('readChatFrames', () => {
  it('reads every v2 event the server encodes, including a done with its usesBsb flag', async () => {
    const frames = await collect([
      v2({ type: 'meta', threadId: THREAD, turnId: TURN, intent: 'lookup' }),
      v2({ type: 'status', phase: 'searching', label: 'Searching 3 sources…' }),
      v2({
        type: 'sources',
        sources: [
          { n: 1, kind: 'knowledge', sourceId: SOURCE, title: 'Leave policy', locator: 'p. 2' },
        ],
      }),
      v2({ type: 'delta', text: 'Ten days [1].' }),
      v2({ type: 'citations-final', valid: [1], removed: [] }),
      v2({ type: 'done', threadId: THREAD, turnId: TURN, usesBsb: true }),
    ]);
    expect(frames.map((item) => item.protocol)).toEqual([2, 2, 2, 2, 2, 2]);
    expect(frames.map((item) => (item.protocol === 2 ? item.event.type : null))).toEqual([
      'meta',
      'status',
      'sources',
      'delta',
      'citations-final',
      'done',
    ]);
    const receipt = frames[5];
    expect(receipt?.protocol === 2 && receipt.event).toEqual({
      type: 'done',
      threadId: THREAD,
      turnId: TURN,
      usesBsb: true,
    });
  });

  it('does not accept a done without usesBsb as a save receipt (the schema requires it)', async () => {
    const frames = await collect([frame({ type: 'done', threadId: THREAD, turnId: TURN })]);
    // Not a v2 event, so it can never be a save receipt (at most a v1 frame, which the client
    // ignores once a response speaks v2).
    expect(frames.some((item) => item.protocol === 2)).toBe(false);
  });

  it('reads v1 frames, including the ones that share a type with a v2 event', async () => {
    const frames = await collect([
      frame({ type: 'unified_context', context: 'knowledge' }),
      frame({
        type: 'sources',
        sources: [
          { id: 1, sourceName: 'Leave policy', exactQuote: 'Ten days', context: 'knowledge' },
        ],
      }),
      frame({ type: 'content', text: 'Ten days [1].' }),
      frame({ type: 'done', threadId: THREAD, conversationId: THREAD, context: 'unified' }),
      frame({ type: 'error', message: 'The AI could not answer.' }),
    ]);
    expect(frames.every((item) => item.protocol === 1)).toBe(true);
    const sources = frames[1];
    expect(
      sources?.protocol === 1 && sources.frame.type === 'sources' && sources.frame.sources
    ).toEqual([
      { id: 1, sourceName: 'Leave policy', exactQuote: 'Ten days', context: 'knowledge' },
    ]);
    const error = frames[4];
    expect(error?.protocol === 1 && error.frame.type === 'error' && error.frame.message).toBe(
      'The AI could not answer.'
    );
  });

  it('reads a stream that mixes both protocols (a client in the middle of the rollout)', async () => {
    const frames = await collect([
      frame({ type: 'content', text: 'Old.' }),
      v2({ type: 'delta', text: 'New.' }),
    ]);
    expect(frames.map((item) => item.protocol)).toEqual([1, 2]);
  });

  it('reassembles frames split at any byte, including inside a multi-byte character', async () => {
    const encoded = new TextEncoder().encode(v2({ type: 'delta', text: 'café ☕ ready' }));
    const chunks: Uint8Array[] = [];
    for (let index = 0; index < encoded.length; index += 3) {
      chunks.push(encoded.slice(index, index + 3));
    }
    const frames = await collect(chunks);
    expect(frames).toHaveLength(1);
    const only = frames[0];
    expect(only?.protocol === 2 && only.event.type === 'delta' && only.event.text).toBe(
      'café ☕ ready'
    );
  });

  it('reads two frames that arrive in one chunk', async () => {
    const frames = await collect([
      `${v2({ type: 'delta', text: 'a' })}${v2({ type: 'delta', text: 'b' })}`,
    ]);
    expect(frames).toHaveLength(2);
  });

  it('skips frames that are not valid JSON, not an object, or neither protocol', async () => {
    const frames = await collect([
      'data: {not json\n\n',
      ': keep-alive comment\n\n',
      'data: [1,2]\n\n',
      'data: "text"\n\n',
      frame({ no: 'type' }),
      // a delta whose text is not a string is neither a v2 event nor a valid v1 frame
      frame({ type: 'delta', text: 42 }),
      v2({ type: 'delta', text: 'ok' }),
    ]);
    expect(frames.map((item) => item.protocol)).toEqual([2]);
  });

  it('rejects an unknown field on a v2 event instead of trusting it (strict schemas)', async () => {
    // Not a v2 event, and `delta` is not a v1 frame type either, so it is skipped.
    expect(await collect([frame({ type: 'delta', text: 'x', extra: true })])).toHaveLength(0);
  });

  it('checks each v1 frame against its real shape', async () => {
    const frames = await collect([
      frame({ type: 'content' }),
      frame({ type: 'content', text: 7 }),
      frame({ type: 'sources', sources: 'none' }),
      frame({ type: 'unified_context' }),
      frame({ type: 'unified_conversation', context: 'unified' }),
      frame({ type: 'who-knows', text: 'x' }),
      frame({ type: 'content', text: 'real' }),
    ]);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.protocol === 1 && frames[0].frame.type).toBe('content');
  });

  it('does not let an empty sources list decide the protocol', async () => {
    const frames = await collect([frame({ type: 'sources', sources: [] })]);
    expect(frames).toEqual([{ protocol: null }]);
  });

  it('keeps a trailing frame that has no blank line after it', async () => {
    const frames = await collect([`data: ${JSON.stringify({ type: 'delta', text: 'last' })}`]);
    expect(frames).toHaveLength(1);
  });

  it('stops reading when the stream errors (an aborted request)', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(v2({ type: 'delta', text: 'a' })));
        controller.error(new DOMException('The operation was aborted.', 'AbortError'));
      },
    });
    const seen: ChatFrame[] = [];
    await expect(
      (async () => {
        for await (const item of readChatFrames(body)) seen.push(item);
      })()
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(seen.length).toBeLessThanOrEqual(1);
  });
});
