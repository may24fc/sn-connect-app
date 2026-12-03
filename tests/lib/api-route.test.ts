import { HttpError, withRoute } from '@/lib/api/route';
import { NextRequest, NextResponse } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const noSegment = { params: Promise.resolve({}) };

function post(body: string, headers: Record<string, string> = {}) {
  return new NextRequest('http://localhost/api/example?limit=5', { method: 'POST', body, headers });
}

describe('withRoute', () => {
  afterEach(() => vi.restoreAllMocks());

  it('passes the auth context and validated input, and tags the response', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const route = withRoute(
      {
        name: 'POST /api/example',
        auth: async () => ({ ok: true as const, context: { userId: 'user-1' } }),
        query: z.object({ limit: z.coerce.number().int() }),
        body: z.object({ title: z.string().min(1) }),
      },
      async ({ auth, query, body }) =>
        NextResponse.json({ userId: auth.userId, limit: query.limit, title: body.title })
    );

    const response = await route(
      post('{"title":"Hello"}', { 'x-request-id': 'req_abcdefgh' }),
      noSegment
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ userId: 'user-1', limit: 5, title: 'Hello' });
    expect(response.headers.get('X-Request-Id')).toBe('req_abcdefgh');
    expect(response.headers.get('Server-Timing')).toMatch(/^route;dur=/);
  });

  it('returns the auth helper failure without running the handler', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const handler = vi.fn();
    const route = withRoute(
      {
        name: 'GET /api/example',
        auth: async () => ({ ok: false as const, status: 401, error: 'Unauthorized' }),
      },
      handler
    );

    const response = await route(new NextRequest('http://localhost/api/example'), noSegment);

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('validates dynamic route parameters before the handler runs', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const handler = vi.fn(async () => NextResponse.json({}));
    const route = withRoute(
      { name: 'GET /api/example/[id]', params: z.object({ id: z.string().uuid() }) },
      handler
    );

    const response = await route(new NextRequest('http://localhost/api/example/nope'), {
      params: Promise.resolve({ id: 'nope' }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'Invalid route parameters' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('answers malformed JSON with 400 validation details', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const route = withRoute(
      { name: 'POST /api/example', body: z.object({ title: z.string() }) },
      async () => NextResponse.json({})
    );

    const response = await route(post('{"title": '), noSegment);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'Invalid request body' });
  });

  it('maps HttpError and hides unexpected errors behind a logged generic 500', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const forbidden = withRoute({ name: 'GET /api/a' }, async () => {
      throw new HttpError(403, 'Forbidden');
    });
    const broken = withRoute({ name: 'GET /api/b' }, async () => {
      throw Object.assign(new Error('relation "secret_table" does not exist'), { code: '42P01' });
    });

    const forbiddenResponse = await forbidden(new NextRequest('http://localhost/api/a'), noSegment);
    const brokenResponse = await broken(new NextRequest('http://localhost/api/b'), noSegment);

    expect(forbiddenResponse.status).toBe(403);
    await expect(forbiddenResponse.json()).resolves.toEqual({ error: 'Forbidden' });
    expect(brokenResponse.status).toBe(500);
    await expect(brokenResponse.json()).resolves.toEqual({
      error: 'Something went wrong. Please try again.',
    });
    const logged = log.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(logged).toContainEqual(
      expect.objectContaining({ event: 'api_unhandled_error', route: 'GET /api/b', code: '42P01' })
    );
    expect(brokenResponse.headers.get('X-Request-Id')).toMatch(/^[0-9a-f-]{36}$/);
  });
});
