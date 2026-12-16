import { AccessConflictError } from '@/components/access/access-manager-model';
import {
  useAiSpendingAccessGrants,
  useGrantAiSpendingAccess,
  useRevokeAiSpendingAccess,
} from '@/hooks/useAiSpendingAccess';
import { useAtsAccessGrants, useGrantAtsAccess, useRevokeAtsAccess } from '@/hooks/useAtsAccess';
import {
  useGrantRevenueForecastAccess,
  useRevenueForecastAccessGrants,
  useRevokeRevenueForecastAccess,
} from '@/hooks/useRevenueForecastAccess';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The real grant and revoke hooks (no mocked mutation), with a fetch whose grants reads are held
 * open by the test, to prove a row stays pending until a read that follows its own write lands.
 */

const ALEX = '11111111-1111-4111-8111-111111111111';
const JORDAN = '22222222-2222-4222-8222-222222222222';

const FEATURES = [
  {
    name: 'ATS',
    url: '/api/ats/access-grants',
    useGrants: useAtsAccessGrants,
    useGrant: useGrantAtsAccess,
    useRevoke: useRevokeAtsAccess,
  },
  {
    name: 'Revenue Forecast',
    url: '/api/revenue-forecast/access-grants',
    useGrants: useRevenueForecastAccessGrants,
    useGrant: useGrantRevenueForecastAccess,
    useRevoke: useRevokeRevenueForecastAccess,
  },
  {
    name: 'AI Spending',
    url: '/api/ai-expenses/access-grants',
    useGrants: useAiSpendingAccessGrants,
    useGrant: useGrantAiSpendingAccess,
    useRevoke: useRevokeAiSpendingAccess,
  },
] as const;

interface Held {
  release: (userIds: Array<string>) => void;
}

const fetchMock = vi.fn();
global.fetch = fetchMock as unknown as typeof fetch;

function reply(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

/** Grants reads are held until released; writes answer with the next queued status. */
function scriptFetch(url: string, writeStatuses: Array<number>) {
  const reads: Array<Held> = [];
  const writes: Array<{ method: string; userId: string }> = [];
  let readCount = 0;
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    if (input.startsWith('/api/') && !input.startsWith(url)) {
      return reply(200, { data: { canAccess: true, hasGrant: true, role: 'employee' } });
    }
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      readCount += 1;
      return new Promise<Response>((resolve) => {
        reads.push({
          release: (userIds) =>
            resolve(reply(200, { data: userIds.map((userId) => ({ userId })) })),
        });
      });
    }
    writes.push({ method, userId: JSON.parse(String(init?.body)).userId });
    const status = writeStatuses.shift() ?? 200;
    return reply(status, status < 300 ? { data: [] } : { error: `write failed ${status}` });
  });
  return { reads, writes, readCount: () => readCount };
}

function setup(feature: (typeof FEATURES)[number], writeStatuses: Array<number>) {
  const script = scriptFetch(feature.url, writeStatuses);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 60_000 }, mutations: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(
    () => ({
      grants: feature.useGrants(true),
      grant: feature.useGrant(),
      revoke: feature.useRevoke(),
    }),
    { wrapper }
  );
  return { script, hook };
}

function track<T>(promise: Promise<T>) {
  const state: { settled: boolean; value?: T; error?: unknown } = { settled: false };
  promise.then(
    (value) => {
      state.settled = true;
      state.value = value;
    },
    (error: unknown) => {
      state.settled = true;
      state.error = error;
    }
  );
  return state;
}

const idsOf = (hook: ReturnType<typeof setup>['hook']) =>
  (hook.result.current.grants.data?.data ?? []).map((grant) => grant.userId);

beforeEach(() => {
  fetchMock.mockReset();
});

describe.each(FEATURES)(
  '$name grant and revoke hooks (real hooks, held grants reads)',
  (feature) => {
    async function loaded(writeStatuses: Array<number>) {
      const ctx = setup(feature, writeStatuses);
      await waitFor(() => expect(ctx.script.reads).toHaveLength(1));
      ctx.script.reads[0]?.release([ALEX, JORDAN]);
      await waitFor(() => expect(idsOf(ctx.hook)).toEqual([ALEX, JORDAN]));
      return ctx;
    }

    it('keeps a revoke pending until the list read that follows it has landed', async () => {
      const { script, hook } = await loaded([200]);

      let outcome!: ReturnType<typeof track<unknown>>;
      act(() => {
        outcome = track(hook.result.current.revoke.mutateAsync(ALEX));
      });

      // The DELETE has been answered and the read that follows it is open, not yet answered.
      await waitFor(() => expect(script.reads).toHaveLength(2));
      expect(script.writes).toEqual([{ method: 'DELETE', userId: ALEX }]);
      expect(outcome.settled).toBe(false);
      expect(idsOf(hook)).toEqual([ALEX, JORDAN]);

      await act(async () => {
        script.reads[1]?.release([JORDAN]);
      });
      await waitFor(() => expect(outcome.settled).toBe(true));
      expect(outcome.error).toBeUndefined();
      expect(idsOf(hook)).toEqual([JORDAN]);
    });

    it('after a 500 on revoke it still waits for the list read, then rejects with the list corrected', async () => {
      const { script, hook } = await loaded([500]);

      let outcome!: ReturnType<typeof track<unknown>>;
      act(() => {
        outcome = track(hook.result.current.revoke.mutateAsync(ALEX));
      });

      await waitFor(() => expect(script.reads).toHaveLength(2));
      expect(outcome.settled).toBe(false);
      expect(idsOf(hook)).toEqual([ALEX, JORDAN]);

      // The grant was already gone: the server's list no longer has Alex.
      await act(async () => {
        script.reads[1]?.release([JORDAN]);
      });
      await waitFor(() => expect(outcome.settled).toBe(true));
      expect((outcome.error as Error).message).toContain('write failed 500');
      expect(idsOf(hook)).toEqual([JORDAN]);
    });

    it('with two overlapping writes, the first settles on a read after its write, the second waits for one after its own', async () => {
      const { script, hook } = await loaded([200, 200]);

      let first!: ReturnType<typeof track<unknown>>;
      act(() => {
        first = track(hook.result.current.revoke.mutateAsync(ALEX));
      });
      await waitFor(() => expect(script.reads).toHaveLength(2));

      let second!: ReturnType<typeof track<unknown>>;
      act(() => {
        second = track(hook.result.current.revoke.mutateAsync(JORDAN));
      });
      await waitFor(() => expect(script.writes).toHaveLength(2));

      // The read in flight started before the second write; it is neither cancelled nor
      // counted for the second write.
      await act(async () => {
        script.reads[1]?.release([JORDAN]);
      });
      await waitFor(() => expect(first.settled).toBe(true));
      expect(second.settled).toBe(false);

      await waitFor(() => expect(script.reads).toHaveLength(3));
      await act(async () => {
        script.reads[2]?.release([]);
      });
      await waitFor(() => expect(second.settled).toBe(true));
      expect(first.error).toBeUndefined();
      expect(second.error).toBeUndefined();
      expect(idsOf(hook)).toEqual([]);
    });

    it('turns a 409 on grant into a conflict that reuses its own read (no second reload)', async () => {
      const { script, hook } = await loaded([409]);
      const readsBefore = script.readCount();

      let outcome!: ReturnType<typeof track<unknown>>;
      act(() => {
        outcome = track(hook.result.current.grant.mutateAsync(ALEX));
      });
      await waitFor(() => expect(script.reads).toHaveLength(readsBefore + 1));
      expect(outcome.settled).toBe(false);

      await act(async () => {
        script.reads[readsBefore]?.release([ALEX, JORDAN]);
      });
      await waitFor(() => expect(outcome.settled).toBe(true));
      expect(outcome.error).toBeInstanceOf(AccessConflictError);
      expect((outcome.error as AccessConflictError).refreshed).toBe(true);
      // Exactly one read followed the 409.
      expect(script.readCount()).toBe(readsBefore + 1);
    });
  }
);
