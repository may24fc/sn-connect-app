import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  logActivity: vi.fn(),
  from: vi.fn(),
}));

vi.mock('@/lib/audit', () => ({ logActivity: mocks.logActivity }));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: () => ({ from: mocks.from }),
}));

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const PAYMENT_ID = '33333333-3333-4333-8333-333333333333';

function signedRequest(): NextRequest {
  const body = JSON.stringify({
    event_type: 'transfers#state-change',
    data: {
      resource: { id: 42, profile_id: 1, type: 'transfer' },
      current_state: 'processing',
      previous_state: 'incoming_payment_waiting',
      occurred_at: '2026-12-09T00:00:00Z',
    },
    subscription_id: 's',
    schema_version: '2.0.0',
    sent_at: '2026-12-09T00:00:00Z',
  });
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(body);
  signer.end();
  return new NextRequest('http://localhost:3001/api/webhooks/wise', {
    method: 'POST',
    headers: { 'X-Signature-SHA256': signer.sign(privateKey, 'base64') },
    body,
  });
}

describe('POST /api/webhooks/wise audit call', () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.logActivity.mockReset();
    process.env.WISE_WEBHOOK_PUBLIC_KEY = publicKey;

    const single = vi.fn().mockResolvedValue({
      data: { id: PAYMENT_ID, invoice_id: 'inv-1', payment_status: 'pending' },
      error: null,
    });
    mocks.from.mockImplementation((table: string) => {
      if (table === 'wise_payments') {
        return {
          select: () => ({ eq: () => ({ single }) }),
          update: () => ({ eq: vi.fn().mockResolvedValue({ error: null }) }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });
  });

  it('audits with a null actor and metadata.actor = wise_webhook', async () => {
    const { POST } = await import('@/app/api/webhooks/wise/route');
    const response = await POST(signedRequest());

    expect(response.status).toBe(200);
    expect(mocks.logActivity).toHaveBeenCalledTimes(1);
    const params = mocks.logActivity.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(params.userId).toBeNull();
    expect(params).toMatchObject({
      action: 'WISE_WEBHOOK_PROCESSING',
      tableName: 'wise_payments',
      recordId: PAYMENT_ID,
    });
    expect(params.metadata).toMatchObject({ actor: 'wise_webhook' });
  });
});
