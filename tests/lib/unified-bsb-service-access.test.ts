import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/bsb/drive', () => ({ readDocVersion: vi.fn() }));

import { rehydrateBsbReference } from '@/lib/ai/unified-bsb';
import { readDocVersion } from '@/lib/bsb/drive';
import { parseOkfV02 } from '@/lib/bsb/okf';
import type { SupabaseClient } from '@supabase/supabase-js';

const version = '2026-12-04T00:00:00.000Z';
const okf = parseOkfV02('The project meeting approved automatic intake of Google Docs.');
const row = {
  id: '11111111-1111-4111-8111-111111111111',
  title: 'Meeting note',
  drive_file_id: 'doc-123',
  source_modified_at: version,
  decision: 'approved',
  source_owner_email: 'owner@example.com',
  classification: 'Imported Google Doc',
  retention_rule: 'never',
  processor: 'openai',
  acl_checked_at: version,
  expires_at: null,
  okf,
};

function adminClient(source: Record<string, unknown> | null) {
  const chain: Record<string, unknown> = {};
  chain.select = vi.fn(() => chain);
  chain.eq = vi.fn(() => chain);
  chain.is = vi.fn(() => chain);
  chain.maybeSingle = vi.fn().mockResolvedValue({ data: source, error: null });
  return { from: vi.fn(() => chain) } as unknown as SupabaseClient;
}

describe('approved-note history via service account', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(readDocVersion).mockResolvedValue(version);
  });

  it('rehydrates an approved quote without a user Google permission check', async () => {
    const result = await rehydrateBsbReference(adminClient(row), row.id, okf.facts[0]!.id);
    expect(result?.text).toContain(okf.facts[0]!.exactQuote);
    expect(readDocVersion).toHaveBeenCalledWith(row.drive_file_id);
  });

  it('withholds a quote when the service account sees a changed Doc', async () => {
    vi.mocked(readDocVersion).mockResolvedValue('2026-12-04T00:01:00.000Z');
    expect(await rehydrateBsbReference(adminClient(row), row.id, okf.facts[0]!.id)).toBeNull();
  });

  it('withholds a revoked source even while Google is reachable', async () => {
    expect(await rehydrateBsbReference(adminClient(null), row.id, okf.facts[0]!.id)).toBeNull();
    expect(readDocVersion).not.toHaveBeenCalled();
  });
});
