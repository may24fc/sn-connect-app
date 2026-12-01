import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/server', () => ({ createSupabaseAdminClient: vi.fn() }));
vi.mock('@/lib/bsb/drive', () => ({ readExactDoc: vi.fn(), readDocVersion: vi.fn() }));

import { syncIntakeDoc } from '@/lib/bsb/intake';
import { readDocVersion, readExactDoc } from '@/lib/bsb/drive';
import { createSupabaseAdminClient } from '@/lib/supabase/server';

const FOLDER = '1tzyeKvD-OCVlYdoTFaGI6SWvT9z8I454';
const DOC = '1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-xy';
const VERSION = '2026-12-01T00:00:00.000Z';
const TEXT = 'The approved meeting note records a concrete decision and action.';

function mockDatabase(existing: Record<string, unknown> | null = null) {
  const inserted = vi.fn().mockResolvedValue({ error: null });
  const updated = vi.fn();
  const audited = vi.fn().mockResolvedValue({ error: null });
  const lookup: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const method of ['select', 'eq', 'neq']) lookup[method] = vi.fn(() => lookup);
  lookup.maybeSingle = vi.fn()
    .mockResolvedValueOnce({ data: existing, error: null })
    .mockResolvedValueOnce({ data: { id: existing?.id }, error: null });
  lookup.insert = vi.fn((value) => inserted(value));
  lookup.update = vi.fn((value) => { updated(value); return lookup; });
  vi.mocked(createSupabaseAdminClient).mockReturnValue({
    from: vi.fn((table: string) => table === 'audit_logs' ? { insert: audited } : lookup),
  } as unknown as ReturnType<typeof createSupabaseAdminClient>);
  return { inserted, updated, audited };
}

describe('BSB private automatic intake', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.BSB_INTAKE_FOLDER_IDS = FOLDER;
    vi.mocked(readExactDoc).mockResolvedValue({
      title: 'Meeting note', text: TEXT, modifiedAt: VERSION, ownerEmail: 'owner@example.com',
    });
    vi.mocked(readDocVersion).mockResolvedValue(VERSION);
  });

  it('creates a private draft with an explicit automatic importer', async () => {
    const db = mockDatabase();
    expect(await syncIntakeDoc(DOC, [FOLDER])).toBe('created');
    expect(db.inserted).toHaveBeenCalledWith(expect.objectContaining({
      drive_file_id: DOC, imported_by: null, import_source: 'auto',
      okf: expect.objectContaining({ version: '0.2', sourceText: TEXT }),
    }));
    expect(db.inserted.mock.calls[0]?.[0]).not.toHaveProperty('decision');
    expect(db.audited).not.toHaveBeenCalled();
  });

  it('returns a changed approved Doc to draft and records that publication stopped', async () => {
    const db = mockDatabase({ id: 'row-1', decision: 'approved',
      source_modified_at: '2026-11-30T00:00:00Z', updated_at: '2026-11-30T00:00:00Z' });
    expect(await syncIntakeDoc(DOC, [FOLDER])).toBe('refreshed');
    expect(db.updated).toHaveBeenCalledWith(expect.objectContaining({
      decision: 'draft', allowed_principals: [], reviewer_id: null,
      imported_by: null, import_source: 'auto', source_modified_at: VERSION,
    }));
    expect(db.audited).toHaveBeenCalledWith(expect.objectContaining({
      action: 'bsb_auto_reimported_to_draft', record_id: 'row-1',
    }));
  });

  it('does not restore revoked Docs or import a moved Doc from a stale event', async () => {
    const db = mockDatabase({ id: 'row-1', decision: 'revoked', source_modified_at: VERSION });
    expect(await syncIntakeDoc(DOC, [FOLDER])).toBe('revoked');
    expect(readExactDoc).not.toHaveBeenCalled();
    expect(db.updated).not.toHaveBeenCalled();
    vi.mocked(readExactDoc).mockRejectedValue(new Error('The configured source is unavailable'));
    mockDatabase();
    expect(await syncIntakeDoc(DOC, [FOLDER])).toBe('outside_folder');
  });

  it('refuses an unconfigured folder and retries if the Doc changed during export', async () => {
    await expect(syncIntakeDoc(DOC, ['other-folder'])).rejects.toThrow('Invalid BSB intake target');
    mockDatabase();
    vi.mocked(readDocVersion).mockResolvedValue('2026-12-01T00:01:00Z');
    await expect(syncIntakeDoc(DOC, [FOLDER])).rejects.toThrow('changed during BSB intake');
  });
});
