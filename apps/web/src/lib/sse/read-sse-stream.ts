import type { z } from 'zod';

/**
 * Reads a `text/event-stream` body of `data: {json}` frames (separated by a blank line; LF, CRLF and CR line endings are all accepted), validating
 * each payload against `schema`. Frames that fail validation are skipped.
 * The schema's input is `unknown` (the parsed JSON), so it may transform its output.
 */
export async function* readSseStream<T>(
  body: ReadableStream<Uint8Array>,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>
): AsyncGenerator<T> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const parseFrame = (frame: string): T | null => {
    const data = frame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!data) return null;

    try {
      const parsed = schema.safeParse(JSON.parse(data) as unknown);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  };

  // Line endings are LF, CRLF or a lone CR (SSE spec). They are normalized to LF as text arrives;
  // a chunk that ends in CR may be the first half of a CRLF, so a LF that opens the next chunk is
  // dropped.
  let afterCr = false;
  const normalize = (text: string): string => {
    let value = text;
    if (afterCr && value.startsWith('\n')) value = value.slice(1);
    afterCr = value.endsWith('\r');
    return value.replace(/\r\n|\r/g, '\n');
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      const text = decoder.decode(value, { stream: !done });
      if (text) buffer += normalize(text);

      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const event = parseFrame(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        if (event !== null) yield event;
        boundary = buffer.indexOf('\n\n');
      }

      if (done) break;
    }

    const trailing = parseFrame(buffer);
    if (trailing !== null) yield trailing;
  } finally {
    reader.releaseLock();
  }
}
