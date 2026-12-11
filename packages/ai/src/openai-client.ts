import OpenAI, { type ClientOptions } from 'openai';

/**
 * The one way this package constructs an OpenAI client.
 *
 * The installed SDK (v4) has no per-client log level: it logs every request and response,
 * bodies included, whenever `DEBUG=true` is set in the environment. Request bodies carry
 * meeting-note text, knowledge chunks and user questions, so a client is refused while that
 * switch is on. (SDK v5 adds a `logLevel` option; pin it to 'off' here when upgrading.)
 */
export class OpenAIDebugLoggingError extends Error {
  constructor() {
    super('OpenAI client refused: DEBUG=true would make the SDK log request and response bodies');
    this.name = 'OpenAIDebugLoggingError';
  }
}

export function createOpenAIClient(options: ClientOptions = {}): OpenAI {
  if (process.env.DEBUG === 'true') throw new OpenAIDebugLoggingError();
  return new OpenAI(options);
}
