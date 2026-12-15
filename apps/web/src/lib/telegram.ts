function getTelegramBotToken(variable: 'TELEGRAM_BOT_TOKEN' | 'TELEGRAM_COMMUNITY_BOT_TOKEN') {
  const token = process.env[variable]?.trim();
  return token || null;
}

export interface SendTelegramMessageInput {
  chatId: string;
  text: string;
  messageThreadId?: number;
  replyToMessageId?: number;
}

/**
 * Fixed failure codes returned as `error` and safe to store. Logs and results never carry the
 * upstream response body, the request URL (it contains the bot token) or an exception message.
 */
export type TelegramSendErrorCode =
  | 'telegram_not_configured'
  | 'telegram_rate_limited'
  | 'telegram_http_4xx'
  | 'telegram_http_5xx'
  | 'telegram_timeout'
  | 'telegram_network';

export interface TelegramSendResult {
  sent: boolean;
  messageId?: number;
  error?: TelegramSendErrorCode;
  /** On a 429: Telegram's `parameters.retry_after`, in seconds, when it is a sane number. */
  retryAfterSeconds?: number;
}

/** Reads only `parameters.retry_after` from a 429 body; nothing else from the body is kept. */
async function readRetryAfter(response: Response): Promise<number | undefined> {
  try {
    const body: unknown = await response.json();
    if (typeof body !== 'object' || body === null || !('parameters' in body)) return undefined;
    const parameters: unknown = body.parameters;
    if (typeof parameters !== 'object' || parameters === null) return undefined;
    const retryAfter: unknown = 'retry_after' in parameters ? parameters.retry_after : undefined;
    return typeof retryAfter === 'number' &&
      Number.isFinite(retryAfter) &&
      retryAfter >= 0 &&
      retryAfter <= 86_400
      ? retryAfter
      : undefined;
  } catch {
    return undefined;
  }
}

function httpErrorCode(status: number): TelegramSendErrorCode {
  if (status === 429) return 'telegram_rate_limited';
  return status >= 500 ? 'telegram_http_5xx' : 'telegram_http_4xx';
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  );
}

async function sendTelegramMessageWithToken(
  { chatId, text, messageThreadId, replyToMessageId }: SendTelegramMessageInput,
  tokenVariable: 'TELEGRAM_BOT_TOKEN' | 'TELEGRAM_COMMUNITY_BOT_TOKEN',
  timeoutMs?: number
): Promise<TelegramSendResult> {
  const token = getTelegramBotToken(tokenVariable);

  if (!token) {
    return { sent: false, error: 'telegram_not_configured' };
  }

  let response: Response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
        ...(messageThreadId ? { message_thread_id: messageThreadId } : {}),
        ...(replyToMessageId
          ? {
              reply_parameters: { message_id: replyToMessageId, allow_sending_without_reply: true },
            }
          : {}),
      }),
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
  } catch (error) {
    const code: TelegramSendErrorCode = isAbortError(error)
      ? 'telegram_timeout'
      : 'telegram_network';
    console.error('[Telegram] Send failed', { code });
    return { sent: false, error: code };
  }

  if (!response.ok) {
    const code = httpErrorCode(response.status);
    if (code === 'telegram_rate_limited') {
      const retryAfterSeconds = await readRetryAfter(response);
      console.error('[Telegram] Send failed', {
        status: response.status,
        code,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      });
      return retryAfterSeconds !== undefined
        ? { sent: false, error: code, retryAfterSeconds }
        : { sent: false, error: code };
    }
    // The body can echo chat ids or message text, so it is discarded unread.
    await response.body?.cancel().catch(() => undefined);
    console.error('[Telegram] Send failed', { status: response.status, code });
    return { sent: false, error: code };
  }

  try {
    const payload = (await response.json()) as { result?: { message_id?: number } };
    return payload.result?.message_id
      ? { sent: true, messageId: payload.result.message_id }
      : { sent: true };
  } catch {
    // Telegram answered 2xx, so the message was posted even though its id is unreadable.
    return { sent: true };
  }
}

export async function sendTelegramMessage({
  chatId,
  text,
  messageThreadId,
  replyToMessageId,
}: SendTelegramMessageInput): Promise<TelegramSendResult> {
  return sendTelegramMessageWithToken(
    {
      chatId,
      text,
      ...(messageThreadId ? { messageThreadId } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
    },
    'TELEGRAM_BOT_TOKEN'
  );
}

/** `timeoutMs` aborts a hung request so it resolves as `{ sent: false }` instead of hanging. */
export async function sendCommunityTelegramMessage(
  input: SendTelegramMessageInput,
  options: { timeoutMs?: number } = {}
): Promise<TelegramSendResult> {
  return sendTelegramMessageWithToken(input, 'TELEGRAM_COMMUNITY_BOT_TOKEN', options.timeoutMs);
}
