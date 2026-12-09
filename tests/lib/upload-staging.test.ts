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

import { STAGED_FIELD_PREFIX } from '@/lib/storage/upload-staging';
import { resolveStagedFormData } from '@/lib/storage/upload-staging.server';

const UID = '3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6b';
const OTHER_UID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const FILE_ID = '0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
const FILE_ID_2 = '7e6d5c4b-3a29-4180-9f7e-6d5c4b3a2918';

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
    expect(remove).toHaveBeenCalledWith([`${UID}/${FILE_ID}-receipt.pdf`, `${UID}/${FILE_ID_2}-shot.png`]);
  });

  it('resolves unscoped and uhp-scoped keys issued by the staging route', async () => {
    for (const path of [`${UID}/${FILE_ID}-name.pdf`, `${UID}/uhp/${FILE_ID}-name.pdf`]) {
      const formData = new FormData();
      formData.append(`${STAGED_FIELD_PREFIX}file`, stagedRef(path));
      const resolved = await resolveStagedFormData(formData);
      expect((resolved.get('file') as File).name).toBe('receipt.pdf');
      expect(remove).toHaveBeenLastCalledWith([path]);
    }
  });

  describe('rejects keys the staging route never issues', () => {
    const longName = `${'a'.repeat(121)}.pdf`;
    const invalid: Array<[string, string]> = [
      ["another user's uid", `${OTHER_UID}/${FILE_ID}-secret.pdf`],
      ['uid with changed case', `${UID.toUpperCase()}/${FILE_ID}-name.pdf`],
      ['non-UUID file id', `${UID}/not-a-uuid-name.pdf`],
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

  it('accepts a 120 character name (the sanitizer maximum)', async () => {
    const path = `${UID}/${FILE_ID}-${'a'.repeat(116)}.pdf`;
    const formData = new FormData();
    formData.append(`${STAGED_FIELD_PREFIX}file`, stagedRef(path));
    await resolveStagedFormData(formData);
    expect(download).toHaveBeenCalledWith(path);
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
