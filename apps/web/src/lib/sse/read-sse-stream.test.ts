import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { readSseStream } from './read-sse-stream';

const schema = z.object({ n: z.number() });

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

async function read(chunks: Array<string | Uint8Array>): Promise<number[]> {
  const seen: number[] = [];
  for await (const item of readSseStream(bodyOf(chunks), schema)) seen.push(item.n);
  return seen;
}

describe('readSseStream line endings', () => {
  it('reads LF-delimited events', async () => {
    expect(await read(['data: {"n":1}\n\ndata: {"n":2}\n\n'])).toEqual([1, 2]);
  });

  it('reads CRLF-delimited events', async () => {
    expect(await read(['data: {"n":1}\r\n\r\ndata: {"n":2}\r\n\r\n'])).toEqual([1, 2]);
  });

  it('reads CR-delimited events', async () => {
    expect(await read(['data: {"n":1}\r\rdata: {"n":2}\r\r'])).toEqual([1, 2]);
  });

  it('reads a CRLF delimiter split between chunks, at every position', async () => {
    const whole = 'data: {"n":1}\r\n\r\ndata: {"n":2}\r\n\r\n';
    for (let at = 1; at < whole.length; at += 1) {
      expect(await read([whole.slice(0, at), whole.slice(at)])).toEqual([1, 2]);
    }
  });

  it('reads a CR at the end of one chunk and the LF that completes it at the start of the next', async () => {
    expect(await read(['data: {"n":1}\r\n\r', '\ndata: {"n":2}\r\n\r\n'])).toEqual([1, 2]);
  });

  it('does not read a CRLF as two line breaks (no phantom event boundary)', async () => {
    expect(await read(['data: {"n":1}\r\ndata: {"n":2}\r\n\r\n'])).toEqual([]);
  });

  it('reads a multibyte character split across chunks', async () => {
    const encoded = new TextEncoder().encode('data: {"n":3,"t":"☕"}\r\n\r\n');
    const split = encoded.indexOf(0xe2) + 1; // inside the three-byte character
    const seen: unknown[] = [];
    const loose = z.object({ n: z.number(), t: z.string() });
    for await (const item of readSseStream(
      bodyOf([encoded.slice(0, split), encoded.slice(split)]),
      loose
    )) {
      seen.push(item.t);
    }
    expect(seen).toEqual(['☕']);
  });

  it('keeps a trailing event that has no blank line after it', async () => {
    expect(await read(['data: {"n":1}\r\n\r\ndata: {"n":2}'])).toEqual([1, 2]);
  });
});
