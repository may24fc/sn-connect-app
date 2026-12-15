import { beforeEach, describe, expect, it, vi } from 'vitest';

const { watchMock, stopMock, updateMock, rpcMock, storedRows } = vi.hoisted(() => ({
  watchMock: vi.fn(),
  stopMock: vi.fn(),
  updateMock: vi.fn(),
  rpcMock: vi.fn(),
  storedRows: { value: [] as Array<{ file_id: string }> },
}));

vi.mock('googleapis', () => ({
  google: {
    auth: {
      GoogleAuth: vi.fn(() => ({})),
    },
    drive: vi.fn(() => ({
      files: { watch: watchMock },
      channels: { stop: stopMock },
    })),
  },
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: vi.fn(() => ({
    rpc: rpcMock,
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn((_column: string, fileId: string) => ({
          maybeSingle: vi.fn(async () => ({
            data: storedRows.value.find((row) => row.file_id === fileId) ?? null,
            error: null,
          })),
        })),
      })),
      update: vi.fn((values: unknown) => ({
        eq: vi.fn(async () => updateMock(values)),
      })),
    })),
  })),
}));

import { GET } from '@/app/api/internal/renew-drive-watches/route';

const FILE_A = 'fileAaaaaaaaaaaa';
const FILE_B = 'fileBbbbbbbbbbbb';

describe('/api/internal/renew-drive-watches route', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    process.env.GOOGLE_DRIVE_WATCH_RENEW_SECRET = 'renew-secret';
    process.env.GOOGLE_DRIVE_WATCH_FILE_IDS = `${FILE_A},${FILE_B}`;
    process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = 'service@example.com';
    process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY = 'PRIVATE_KEY_MARKER';
    process.env.GOOGLE_DRIVE_WEBHOOK_TOKEN = 'drive-token';
    process.env.WEBHOOK_BASE_URL = 'https://hub.fictional.example';
    storedRows.value = [];
    updateMock.mockReturnValue({ error: null });
    rpcMock.mockResolvedValue({ data: true, error: null });
    stopMock.mockResolvedValue({});
  });

  it('returns 401 when the bearer token is missing', async () => {
    const response = await GET(
      new Request('http://localhost/api/internal/renew-drive-watches') as never
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
  });

  it('registers and stores a channel for each configured Doc without one', async () => {
    watchMock
      .mockResolvedValueOnce({
        data: { resourceId: 'resource-a', expiration: String(Date.now() + 86_400_000) },
      })
      .mockResolvedValueOnce({
        data: { resourceId: 'resource-b', expiration: String(Date.now() + 86_400_000) },
      });

    const response = await GET(
      new Request('http://localhost/api/internal/renew-drive-watches', {
        headers: { authorization: 'Bearer renew-secret' },
      }) as never
    );

    expect(response.status).toBe(200);
    expect(watchMock).toHaveBeenCalledTimes(2);
    expect(watchMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        fileId: FILE_A,
        requestBody: expect.objectContaining({
          address: 'https://hub.fictional.example/api/webhooks/drive',
          token: 'drive-token',
          type: 'web_hook',
        }),
      }),
      expect.anything()
    );
    expect(rpcMock).toHaveBeenCalledWith('claim_drive_channel_renewal', {
      p_file_id: FILE_A,
      p_lease_seconds: 120,
    });
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ resource_id: 'resource-a', last_message_number: 0 })
    );
    expect(stopMock).not.toHaveBeenCalled();

    const json = await response.json();
    expect(json).toMatchObject({ ok: true, renewed: 2, kept: 0, failed: 0 });
  });

  it('keeps channels that are not near expiry', async () => {
    const expiresAt = new Date(Date.now() + 20 * 3_600_000).toISOString();
    storedRows.value = [FILE_A, FILE_B].map((fileId) => ({
      file_id: fileId,
      channel_id: `dw-${fileId}`,
      resource_id: `res-${fileId}`,
      expires_at: expiresAt,
    }));

    const response = await GET(
      new Request('http://localhost/api/internal/renew-drive-watches', {
        headers: { authorization: 'Bearer renew-secret' },
      }) as never
    );

    expect(watchMock).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({ renewed: 0, kept: 2 });
  });

  it('reports a file whose renewal lease is held elsewhere as busy', async () => {
    rpcMock.mockResolvedValue({ data: false, error: null });
    const response = await GET(
      new Request('http://localhost/api/internal/renew-drive-watches?force=1', {
        headers: { authorization: 'Bearer renew-secret' },
      }) as never
    );
    expect(watchMock).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({ renewed: 0, busy: 2, failed: 0 });
  });

  it('rejects an invalid force value', async () => {
    const response = await GET(
      new Request('http://localhost/api/internal/renew-drive-watches?force=maybe', {
        headers: { authorization: 'Bearer renew-secret' },
      }) as never
    );
    expect(response.status).toBe(400);
  });
});
