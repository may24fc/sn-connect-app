import { randomUUID } from 'node:crypto';
import { logEvent } from '@/lib/observability/logger';
import { appendServerTiming } from '@/lib/observability/timing';
import { type NextRequest, NextResponse } from 'next/server';
import type { z } from 'zod';

const REQUEST_ID_HEADER = 'x-request-id';
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/** Throw from a `withRoute` handler to answer with `{ error, details? }` and a specific status. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/** The `{ ok, context } | { ok, status, error }` shape returned by the domain `_lib.ts` helpers. */
export type RouteAuthResult<TAuth> =
  | { ok: true; context: TAuth }
  | { ok: false; status: number; error: string };

type Schema = z.ZodTypeAny;
type Parsed<S> = S extends Schema ? z.output<S> : undefined;
/** What Next.js passes as `params` for the route: the params schema's input, or no segments. */
type SegmentOf<S> = S extends Schema ? z.input<S> : Record<string, never>;

export interface RouteContext<TAuth, TParams, TQuery, TBody> {
  request: NextRequest;
  requestId: string;
  auth: TAuth;
  params: TParams;
  query: TQuery;
  body: TBody;
}

export interface RouteOptions<TAuth, P, Q, B> {
  /** Method and route template for logs, e.g. `GET /api/tickets`; never a URL with IDs or values. */
  name: string;
  /** Runs first; a failure is returned as `{ error }` with its status. */
  auth?: () => Promise<RouteAuthResult<TAuth>>;
  params?: P;
  /** Response for params that fail validation; defaults to 400. Use 404 where a bad ID means "not found". */
  invalidParams?: { status: number; error: string };
  query?: Q;
  /** Validates the JSON body; a body that is not valid JSON is a 400, not a 500. */
  body?: B;
}

function errorResponse(status: number, error: string, details?: unknown): NextResponse {
  return NextResponse.json(details === undefined ? { error } : { error, details }, { status });
}

function describeError(error: unknown): Record<string, string> {
  if (typeof error !== 'object' || error === null) return { message: String(error) };
  const fields: Record<string, string> = {};
  const { name, code, message } = error as Record<string, unknown>;
  if (typeof name === 'string') fields.errorName = name;
  if (typeof code === 'string') fields.code = code;
  if (typeof message === 'string') fields.message = message;
  return fields;
}

async function parsePart(
  schema: Schema | undefined,
  read: () => unknown | Promise<unknown>,
  label: string
): Promise<{ ok: true; value: unknown } | { ok: false; response: NextResponse }> {
  if (!schema) return { ok: true, value: undefined };
  const parsed = schema.safeParse(await read());
  if (parsed.success) return { ok: true, value: parsed.data };
  return { ok: false, response: errorResponse(400, `Invalid ${label}`, parsed.error.flatten()) };
}

/**
 * Wraps a Route Handler with the API conventions: request ID, authentication through a
 * domain helper, Zod validation of params/query/body (400), `HttpError` mapping, a generic
 * logged 500 for anything unexpected, a `Server-Timing` metric, and one structured log line.
 *
 * For dynamic routes, pass a `params` schema (e.g. `z.object({ id: z.string().uuid() })` for
 * `[id]`); its input type becomes the segment type Next.js checks the handler against.
 */
export function withRoute<
  TAuth = undefined,
  P extends Schema | undefined = undefined,
  Q extends Schema | undefined = undefined,
  B extends Schema | undefined = undefined,
>(
  options: RouteOptions<TAuth, P, Q, B>,
  handler: (context: RouteContext<TAuth, Parsed<P>, Parsed<Q>, Parsed<B>>) => Promise<Response>
) {
  return async (
    request: NextRequest,
    segment: { params: Promise<SegmentOf<P>> }
  ): Promise<Response> => {
    const startedAt = performance.now();
    const incomingId = request.headers.get(REQUEST_ID_HEADER);
    const requestId = incomingId && REQUEST_ID_PATTERN.test(incomingId) ? incomingId : randomUUID();

    let response: Response;
    try {
      response = await run();
    } catch (error) {
      if (error instanceof HttpError) {
        response = errorResponse(error.status, error.message, error.details);
      } else {
        logEvent('error', 'api_unhandled_error', {
          route: options.name,
          requestId,
          ...describeError(error),
        });
        response = errorResponse(500, 'Something went wrong. Please try again.');
      }
    }

    const durationMs = performance.now() - startedAt;
    try {
      response.headers.set('X-Request-Id', requestId);
      appendServerTiming(response.headers, 'route', durationMs, 'Route handler');
    } catch {
      // Some responses (e.g. redirects) have immutable headers.
    }
    logEvent(response.status >= 500 ? 'error' : 'info', 'api_request', {
      route: options.name,
      status: response.status,
      durationMs: Math.round(durationMs),
      requestId,
    });
    return response;

    async function run(): Promise<Response> {
      let auth = undefined as TAuth;
      if (options.auth) {
        const result = await options.auth();
        if (!result.ok) return errorResponse(result.status, result.error);
        auth = result.context;
      }

      const params = await parsePart(
        options.params,
        async () => (await segment?.params) ?? {},
        'route parameters'
      );
      if (!params.ok) {
        return options.invalidParams
          ? errorResponse(options.invalidParams.status, options.invalidParams.error)
          : params.response;
      }
      const query = await parsePart(
        options.query,
        () => Object.fromEntries(request.nextUrl.searchParams),
        'query parameters'
      );
      if (!query.ok) return query.response;
      const body = await parsePart(
        options.body,
        () => request.json().catch(() => null),
        'request body'
      );
      if (!body.ok) return body.response;

      return handler({
        request,
        requestId,
        auth,
        params: params.value as Parsed<P>,
        query: query.value as Parsed<Q>,
        body: body.value as Parsed<B>,
      });
    }
  };
}
