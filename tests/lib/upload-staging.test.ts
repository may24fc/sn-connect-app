import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const getUser = vi.fn();
const download = vi.fn();
const remove = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: vi.fn(async () => ({ auth: { getUser } })),
  createSupabaseAdminClient: vi.fn(() => ({
    storage: { from: vi.fn(() => ({ download, remove })) },
  })),
}));

import {
  STAGED_FIELD_PREFIX,
  STAGED_FILE_NAME_MAX_LENGTH,
  buildStagedKey,
  isIssuedStagedKey,
} from '@/lib/storage/upload-staging';
import { resolveStagedFormData } from '@/lib/storage/upload-staging.server';

const UID = randomUUID();
const OTHER_UID = randomUUID();
const FILE_ID = randomUUID();
const FILE_ID_2 = randomUUID();
// Well-formed lowercase UUID, but version 1 / variant c: the issuer only ever produces v4.
const NON_V4_ID = 'a1b2c3d4-e5f6-1a7b-c8d9-0e1f2a3b4c5d';

function stagedRef(path: string, name = 'receipt.pdf', type = 'application/pdf'): string {
  return JSON.stringify({ path, name, type });
}

describe('resolveStagedFormData', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getUser.mockResolvedValue({ data: { user: { id: UID } } });
    download.mockResolvedValue({ data: new Blob(['%PDF-1.4']), error: null });
    remove.mockResolvedValue({ data: [], error: null });
  });

  it('returns the original FormData when nothing is staged', async () => {
    const formData = new FormData();
    formData.append('file', new File(['x'], 'a.txt', { type: 'text/plain' }));

    expect(await resolveStagedFormData(formData)).toBe(formData);
    expect(getUser).not.toHaveBeenCalled();
  });

  it('swaps staged references for Files in their original order and deletes the staged objects', async () => {
    const formData = new FormData();
    formData.append('title', 'first');
    formData.append(`${STAGED_FIELD_PREFIX}files`, stagedRef(`${UID}/${FILE_ID}-receipt.pdf`));
    formData.append('title', 'second');
    formData.append(
      `${STAGED_FIELD_PREFIX}files`,
      stagedRef(`${UID}/${FILE_ID_2}-shot.png`, 'shot.png', 'image/png')
    );

    const resolved = await resolveStagedFormData(formData);
    const files = resolved.getAll('files') as Array<File>;

    expect(Array.from(resolved.keys())).toEqual(['title', 'files', 'title', 'files']);
    expect(files.map((file) => [file.name, file.type])).toEqual([
      ['receipt.pdf', 'application/pdf'],
      ['shot.png', 'image/png'],
    ]);
    expect(remove).toHaveBeenCalledWith([
      `${UID}/${FILE_ID}-receipt.pdf`,
      `${UID}/${FILE_ID_2}-shot.png`,
    ]);
  });

  describe('resolves keys produced by buildStagedKey', () => {
    const cases: Array<[string, 'uhp' | undefined, string]> = [
      ['unscoped', undefined, 'name.pdf'],
      ['uhp scoped', 'uhp', 'name.pdf'],
      ['dot-collapsing in the middle', undefined, 'a..b.pdf'],
      ['dot-collapsing leading dots', 'uhp', '...hidden'],
      ['disallowed characters', undefined, 'my receipt (1) é.pdf'],
      ['name over 120 chars after sanitising', undefined, `${'x'.repeat(200)}.pdf`],
      ['scoped name over 120 chars', 'uhp', `${'y y'.repeat(60)}.pdf`],
    ];

    it.each(cases)('%s', async (_label, scope, fileName) => {
      const key = buildStagedKey(UID, scope, randomUUID(), fileName);
      expect(isIssuedStagedKey(key, UID)).toBe(true);

      const formData = new FormData();
      formData.append(`${STAGED_FIELD_PREFIX}file`, stagedRef(key));
      const resolved = await resolveStagedFormData(formData);

      expect(download).toHaveBeenCalledTimes(1);
      expect(download).toHaveBeenCalledWith(key);
      expect(remove).toHaveBeenCalledWith([key]);
      expect(resolved.get('file')).toBeInstanceOf(File);
    });

    it('keeps the sanitised name within the limit when truncating', () => {
      const key = buildStagedKey(UID, undefined, randomUUID(), `${'x'.repeat(200)}.pdf`);
      const name = key.slice(`${UID}/`.length + 37);
      expect(name).toHaveLength(STAGED_FILE_NAME_MAX_LENGTH);
    });
  });

  describe('rejects keys the staging route never issues', () => {
    const longName = `${'a'.repeat(121)}.pdf`;
    const invalid: Array<[string, string]> = [
      ["another user's uid", `${OTHER_UID}/${FILE_ID}-secret.pdf`],
      ['uid with changed case', `${UID.toUpperCase()}/${FILE_ID}-name.pdf`],
      ['non-UUID file id', `${UID}/not-a-uuid-name.pdf`],
      ['non-v4 uuid (version 1, variant c)', `${UID}/${NON_V4_ID}-name.pdf`],
      ['uppercase file id', `${UID}/${FILE_ID.toUpperCase()}-name.pdf`],
      ['mangled file id', `${UID}/${FILE_ID.slice(0, -1)}-name.pdf`],
      ['percent sign', `${UID}/${FILE_ID}-na%2Eme.pdf`],
      ['encoded traversal', `${UID}/%2e%2e/${OTHER_UID}/${FILE_ID}-x.pdf`],
      ['mixed encoded traversal', `${UID}/./%2e%2e/${OTHER_UID}/${FILE_ID}-x.pdf`],
      ['backslash', `${UID}\\${FILE_ID}-name.pdf`],
      ['dot dot', `${UID}/../${OTHER_UID}/${FILE_ID}-x.pdf`],
      ['slash-dot-dot in name', `${UID}/${FILE_ID}-a/../b.pdf`],
      ['empty segment', `${UID}//${FILE_ID}-name.pdf`],
      ['trailing slash', `${UID}/${FILE_ID}-name.pdf/`],
      ['dot segment', `${UID}/./${FILE_ID}-name.pdf`],
      ['unknown scope', `${UID}/other/${FILE_ID}-x.pdf`],
      ['nested scope', `${UID}/uhp/uhp/${FILE_ID}-x.pdf`],
      ['name with disallowed chars', `${UID}/${FILE_ID}-na me.pdf`],
      ['name with slash', `${UID}/${FILE_ID}-na/me.pdf`],
      ['name over 120 chars', `${UID}/${FILE_ID}-${longName}`],
      ['empty name', `${UID}/${FILE_ID}-`],
      ['no name separator', `${UID}/${FILE_ID}`],
      ['empty path', ''],
      ['uid only', `${UID}/`],
    ];

    it.each(invalid)('%s', async (_label, path) => {
      const formData = new FormData();
      formData.append(`${STAGED_FIELD_PREFIX}file`, stagedRef(path));

      await expect(resolveStagedFormData(formData)).rejects.toThrow(
        'Invalid staged upload reference'
      );
      expect(download).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    });
  });

  it('rejects a batch with an invalid reference after a valid one, before any download or delete', async () => {
    const formData = new FormData();
    formData.append(
      `${STAGED_FIELD_PREFIX}files`,
      stagedRef(buildStagedKey(UID, undefined, randomUUID(), 'ok.pdf'))
    );
    formData.append(
      `${STAGED_FIELD_PREFIX}files`,
      stagedRef(`${UID}/%2e%2e/${OTHER_UID}/${FILE_ID}-x.pdf`)
    );

    await expect(resolveStagedFormData(formData)).rejects.toThrow(
      'Invalid staged upload reference'
    );
    expect(download).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('does not put the caller-supplied file name in the error when a download fails', async () => {
    download.mockResolvedValue({ data: null, error: { message: 'object not found' } });
    const formData = new FormData();
    formData.append(
      `${STAGED_FIELD_PREFIX}file`,
      stagedRef(`${UID}/${FILE_ID}-a.pdf`, 'payroll-q4-private.pdf')
    );

    const failure = await resolveStagedFormData(formData).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('Staged upload could not be read');
    expect((failure as Error).message).not.toContain('payroll-q4-private');
    expect(remove).toHaveBeenCalledOnce();
  });

  it('drops staged references when there is no session so the route returns 401', async () => {
    getUser.mockResolvedValue({ data: { user: null } });
    const formData = new FormData();
    formData.append('label', 'x');
    formData.append(`${STAGED_FIELD_PREFIX}file`, stagedRef(`${UID}/${FILE_ID}-a.pdf`));

    const resolved = await resolveStagedFormData(formData);

    expect(resolved.get('file')).toBeNull();
    expect(resolved.get('label')).toBe('x');
  });
});
