import { sendCommunityTelegramMessage, sendTelegramMessage } from '@/lib/telegram';
// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TOKEN = 'plain-words-community-bot-token_MARKER';
const PERSONAL_TOKEN = 'plain-words-personal-bot-token_MARKER';
const CHAT_ID = '-1009999999999';
const UPSTREAM_BODY = `{"ok":false,"description":"Bad Request: chat ${CHAT_ID} not found for Jordan Blake"}`;

const message = { chatId: CHAT_ID, text: 'Ticket AB12CD34 — In progress', messageThreadId: 42 };

/** Every console call the real sender made, serialized with Error messages and stacks. */
function loggedText(spies: Array<ReturnType<typeof vi.spyOn>>): string {
  return JSON.stringify(
    spies.flatMap((spy) => spy.mock.calls),
    (_key, value: unknown) =>
      value instanceof Error ? `${value.name}: ${value.message}\n${value.stack ?? ''}` : value
  );
}

describe('Telegram sender: fixed codes, redacted logs', () => {
  let spies: Array<ReturnType<typeof vi.spyOn>>;
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubEnv('TELEGRAM_COMMUNITY_BOT_TOKEN', TOKEN);
    vi.stubEnv('TELEGRAM_BOT_TOKEN', PERSONAL_TOKEN);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    spies = (['error', 'warn', 'info', 'log', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {})
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function expectNothingSensitiveLogged() {
    const text = loggedText(spies);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(PERSONAL_TOKEN);
    expect(text).not.toContain('_MARKER');
    expect(text).not.toContain('api.telegram.org');
    expect(text).not.toContain(CHAT_ID);
    expect(text).not.toContain('Jordan Blake');
    expect(text).not.toContain('Bad Request');
  }

  it.each([
    [400, 'telegram_http_4xx'],
    [403, 'telegram_http_4xx'],
    [429, 'telegram_rate_limited'],
    [502, 'telegram_http_5xx'],
  ])('maps HTTP %i to %s and never logs or returns the body', async (status, code) => {
    fetchMock.mockResolvedValue(new Response(UPSTREAM_BODY, { status }));

    const result = await sendCommunityTelegramMessage(message);

    expect(result).toEqual({ sent: false, error: code });
    expect(console.error).toHaveBeenCalledWith('[Telegram] Send failed', { status, code });
    expectNothingSensitiveLogged();
  });

  it('reads only retry_after from a 429 body and never logs the body', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: false,
          error_code: 429,
          description: `Too Many Requests: retry after 7 in chat ${CHAT_ID} (Jordan Blake)`,
          parameters: { retry_after: 7 },
        }),
        { status: 429 }
      )
    );

    const result = await sendCommunityTelegramMessage(message);

    expect(result).toEqual({ sent: false, error: 'telegram_rate_limited', retryAfterSeconds: 7 });
    expect(console.error).toHaveBeenCalledWith('[Telegram] Send failed', {
      status: 429,
      code: 'telegram_rate_limited',
      retryAfterSeconds: 7,
    });
    expectNothingSensitiveLogged();
  });

  it.each([
    ['a string', { parameters: { retry_after: '7' } }],
    ['a negative number', { parameters: { retry_after: -1 } }],
    ['missing parameters', { ok: false }],
  ])('ignores retry_after when it is %s', async (_label, body) => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status: 429 }));

    expect(await sendCommunityTelegramMessage(message)).toEqual({
      sent: false,
      error: 'telegram_rate_limited',
    });
  });

  it('logs a network error by code only, never its message or the token-bearing URL', async () => {
    fetchMock.mockRejectedValue(
      new TypeError(`fetch failed: https://api.telegram.org/bot${TOKEN}/sendMessage`)
    );

    const result = await sendCommunityTelegramMessage(message);

    expect(result).toEqual({ sent: false, error: 'telegram_network' });
    expect(console.error).toHaveBeenCalledWith('[Telegram] Send failed', {
      code: 'telegram_network',
    });
    expectNothingSensitiveLogged();
  });

  it('aborts a hung request after timeoutMs and reports telegram_timeout', async () => {
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })
    );

    const result = await sendCommunityTelegramMessage(message, { timeoutMs: 20 });

    expect(result).toEqual({ sent: false, error: 'telegram_timeout' });
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expectNothingSensitiveLogged();
  });

  it('sends no abort signal when no timeout is asked for (other callers unchanged)', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), { status: 200 })
    );

    expect(await sendTelegramMessage(message)).toEqual({ sent: true, messageId: 77 });
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeUndefined();
    expect(fetchMock.mock.calls[0]?.[0]).toContain(PERSONAL_TOKEN);
  });

  it('counts a 2xx with an unreadable body as sent', async () => {
    fetchMock.mockResolvedValue(new Response('not json', { status: 200 }));

    expect(await sendCommunityTelegramMessage(message)).toEqual({ sent: true });
  });

  it('returns a fixed code when the bot token is missing', async () => {
    vi.stubEnv('TELEGRAM_COMMUNITY_BOT_TOKEN', '');

    expect(await sendCommunityTelegramMessage(message)).toEqual({
      sent: false,
      error: 'telegram_not_configured',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
