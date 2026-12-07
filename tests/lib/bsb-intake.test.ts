import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/server', () => ({ createSupabaseAdminClient: vi.fn() }));
vi.mock('@/lib/bsb/drive', () => ({
  readExactDoc: vi.fn(),
  readDocVersion: vi.fn(),
  hasCurrentDirectAccess: vi.fn(),
}));

import { hasCurrentDirectAccess, readDocVersion, readExactDoc } from '@/lib/bsb/drive';
import { intakeErrorCode, intakeErrorDetail, syncIntakeDoc } from '@/lib/bsb/intake';
import { createSupabaseAdminClient } from '@/lib/supabase/server';

const FOLDER = '1tzyeKvD-OCVlYdoTFaGI6SWvT9z8I454';
const DOC = '1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-xy';
const VERSION = '2026-12-01T00:00:00.000Z';
const TEXT = 'The approved meeting note records a concrete decision and action.';

describe('BSB intake diagnostics', () => {
  it('classifies parser length and passage limits with a safe specific detail', () => {
    const cases = [
      'Doc has fewer than 20 readable characters',
      'Doc has 200,001 characters; limit is 200,000',
      'Doc produces 301 passages; limit is 300',
      'Doc exceeds the 300 passage limit',
    ];
    for (const message of cases) {
      expect(intakeErrorCode(new Error(message))).toBe('unsupported_content');
      expect(intakeErrorDetail(new Error(message))).toBe(message);
    }
    expect(intakeErrorDetail(new Error('Google service account needs direct access'))).toBeNull();
  });
});

function mockDatabase(existing: Record<string, unknown> | null = null) {
  const inserted = vi.fn().mockResolvedValue({ error: null });
  const updated = vi.fn();
  const audited = vi.fn().mockResolvedValue({ error: null });
  const lookup: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const method of ['select', 'eq', 'neq']) lookup[method] = vi.fn(() => lookup);
  lookup.maybeSingle = vi
    .fn()
    .mockResolvedValueOnce({ data: existing, error: null })
    .mockResolvedValueOnce({ data: { id: existing?.id }, error: null });
  lookup.insert = vi.fn((value) => inserted(value));
  lookup.update = vi.fn((value) => {
    updated(value);
    return lookup;
  });
  vi.mocked(createSupabaseAdminClient).mockReturnValue({
    from: vi.fn((table: string) => (table === 'audit_logs' ? { insert: audited } : lookup)),
  } as unknown as ReturnType<typeof createSupabaseAdminClient>);
  return { inserted, updated, audited };
}

describe('BSB private automatic intake', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.BSB_INTAKE_FOLDER_IDS = FOLDER;
    process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = 'drive-sync-bot@example.com';
    vi.mocked(readExactDoc).mockResolvedValue({
      title: 'Meeting note',
      text: TEXT,
      modifiedAt: VERSION,
      ownerEmail: 'owner@example.com',
    });
    vi.mocked(readDocVersion).mockResolvedValue(VERSION);
    vi.mocked(hasCurrentDirectAccess).mockResolvedValue(true);
  });

  it('creates an approved source using only the service account grant', async () => {
    const db = mockDatabase();
    expect(await syncIntakeDoc(DOC, [FOLDER])).toBe('created');
    expect(db.inserted).toHaveBeenCalledWith(
      expect.objectContaining({
        drive_file_id: DOC,
        imported_by: null,
        import_source: 'auto',
        approval_origin: 'auto',
        decision: 'approved',
        processor: 'openai',
        classification: 'Imported Google Doc',
        retention_rule: 'never',
        reviewer_id: null,
        okf: expect.objectContaining({ version: '0.2', sourceText: TEXT }),
      })
    );
    expect(hasCurrentDirectAccess).toHaveBeenCalledWith(DOC, 'drive-sync-bot@example.com');
    expect(db.audited).not.toHaveBeenCalled();
  });

  it('refreshes a changed approved Doc into a new approved version', async () => {
    const db = mockDatabase({
      id: 'row-1',
      decision: 'approved',
      source_modified_at: '2026-11-30T00:00:00Z',
      updated_at: '2026-11-30T00:00:00Z',
    });
    expect(await syncIntakeDoc(DOC, [FOLDER])).toBe('refreshed');
    expect(db.updated).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: 'approved',
        approval_origin: 'auto',
        allowed_principals: [],
        reviewer_id: null,
        imported_by: null,
        import_source: 'auto',
        source_modified_at: VERSION,
      })
    );
    expect(db.audited).not.toHaveBeenCalled(); // Database trigger audits the committed transition.
  });

  it('publishes a previously imported draft even when its source version is unchanged', async () => {
    const db = mockDatabase({
      id: 'row-1',
      decision: 'draft',
      source_modified_at: VERSION,
      updated_at: '2026-11-30T00:00:00Z',
    });
    expect(await syncIntakeDoc(DOC, [FOLDER])).toBe('refreshed');
    expect(db.updated).toHaveBeenCalledWith(expect.objectContaining({ decision: 'approved' }));
  });

  it('fails closed when the service account lacks a direct grant', async () => {
    const db = mockDatabase();
    vi.mocked(hasCurrentDirectAccess).mockResolvedValue(false);
    await expect(syncIntakeDoc(DOC, [FOLDER])).rejects.toThrow('direct access');
    expect(db.inserted).not.toHaveBeenCalled();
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
