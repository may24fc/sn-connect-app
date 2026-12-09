import { randomUUID } from 'node:crypto';
import { buildRecordStorageKey, isRecordStorageKey } from '@/lib/storage/record-storage-key';
import {
  removeRecordFile,
  signRecordFile,
  uploadRecordFile,
} from '@/lib/storage/record-storage.server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/server', () => ({}));

const RECORD = randomUUID();
const OTHER_RECORD = randomUUID();
const OWNER = randomUUID();
const FILE_ID = randomUUID();

describe('buildRecordStorageKey', () => {
  it('places a sanitized name under the record prefix', () => {
    expect(buildRecordStorageKey([RECORD], 'My report (final).pdf', FILE_ID)).toBe(
      `${RECORD}/${FILE_ID}-My_report__final_.pdf`
    );
  });

  it('keeps traversal input inside one file segment that passes its own check', () => {
    const key = buildRecordStorageKey([OWNER, RECORD], '../..//notes..pdf');
    expect(key.split('/')).toHaveLength(3);
    expect(isRecordStorageKey(key, [OWNER, RECORD])).toBe(true);
  });

  it('rejects an unsafe prefix', () => {
    expect(() => buildRecordStorageKey([], 'a.pdf')).toThrow();
    expect(() => buildRecordStorageKey(['a/b'], 'a.pdf')).toThrow();
    expect(() => buildRecordStorageKey(['..'], 'a.pdf')).toThrow();
  });
});

describe('isRecordStorageKey', () => {
  it('accepts keys the server builds and existing record-scoped keys', () => {
    expect(isRecordStorageKey(buildRecordStorageKey([RECORD], 'a.pdf'), [RECORD])).toBe(true);
    expect(isRecordStorageKey(`${RECORD}/${FILE_ID}-scan.final.png`, [RECORD])).toBe(true);
    expect(isRecordStorageKey(`${OWNER}/${RECORD}/1714000000000_report.pdf`, [OWNER, RECORD])).toBe(
      true
    );
  });

  it('accepts legacy names with dot runs inside the file segment', () => {
    expect(isRecordStorageKey(`${RECORD}/${FILE_ID}-a..pdf`, [RECORD])).toBe(true);
    expect(
      isRecordStorageKey(`${OWNER}/${RECORD}/1714000000000_report..v2.pdf`, [OWNER, RECORD])
    ).toBe(true);
  });

  it('rejects keys outside the record prefix', () => {
    expect(isRecordStorageKey(`${OTHER_RECORD}/${FILE_ID}-a.pdf`, [RECORD])).toBe(false);
    expect(isRecordStorageKey(`${OWNER}/${FILE_ID}-a.pdf`, [OWNER, RECORD])).toBe(false);
    expect(isRecordStorageKey(`${OWNER}/${OTHER_RECORD}/a.pdf`, [OWNER, RECORD])).toBe(false);
    expect(isRecordStorageKey(`${RECORD}x/a.pdf`, [RECORD])).toBe(false);
  });

  it('rejects wrong depth, empty segments and unsafe characters', () => {
    const unsafe = [
      `${RECORD}`,
      `${RECORD}/`,
      `${RECORD}/sub/a.pdf`,
      `/${RECORD}/a.pdf`,
      `${RECORD}//a.pdf`,
      `${RECORD}/../a.pdf`,
      `${RECORD}/.`,
      `${RECORD}/...`,
      `${RECORD}/a%2e.pdf`,
      `${RECORD}/a\\b.pdf`,
      `${RECORD}/a b.pdf`,
      `${RECORD}/a?.pdf`,
    ];
    for (const key of unsafe) expect(isRecordStorageKey(key, [RECORD])).toBe(false);
  });

  it('rejects non-strings and an empty or unsafe prefix', () => {
    expect(isRecordStorageKey(null, [RECORD])).toBe(false);
    expect(isRecordStorageKey(42, [RECORD])).toBe(false);
    expect(isRecordStorageKey('a.pdf', [])).toBe(false);
    expect(isRecordStorageKey('../a.pdf', ['..'])).toBe(false);
    expect(isRecordStorageKey('/a.pdf', [''])).toBe(false);
  });
});

describe('record storage operations', () => {
  const upload = vi.fn();
  const createSignedUrl = vi.fn();
  const remove = vi.fn();
  const bucket = { upload, createSignedUrl, remove } as unknown as Parameters<
    typeof signRecordFile
  >[0];

  /** Admin client stub: `from(table)` resolves the reference count; storage goes to `remove`. */
  const referenceCount = vi.fn();
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    neq: vi.fn(() => referenceCount()),
  };
  const admin = {
    from: vi.fn(() => query),
    storage: { from: vi.fn(() => ({ remove })) },
  } as unknown as Parameters<typeof removeRecordFile>[0]['admin'];

  const removeParams = (key: unknown) => ({
    admin,
    bucket: 'bucket',
    table: 'records',
    keyColumn: 'storage_path',
    rowId: FILE_ID,
    key,
    prefix: [RECORD],
  });

  beforeEach(() => {
    upload.mockReset().mockResolvedValue({ data: {}, error: null });
    createSignedUrl.mockReset().mockResolvedValue({ data: { signedUrl: 'signed' }, error: null });
    remove.mockReset().mockResolvedValue({ data: [], error: null });
    referenceCount.mockReset().mockResolvedValue({ count: 0, error: null });
  });

  it('uploads under a server-generated key', async () => {
    const key = await uploadRecordFile(
      bucket,
      [RECORD],
      new File(['x'], 'a.pdf', { type: 'application/pdf' })
    );
    expect(isRecordStorageKey(key, [RECORD])).toBe(true);
    expect(upload).toHaveBeenCalledWith(key, expect.any(File), {
      contentType: 'application/pdf',
      upsert: false,
    });
  });

  it('returns null when the upload fails', async () => {
    upload.mockResolvedValue({ data: null, error: { message: 'failed' } });
    expect(await uploadRecordFile(bucket, [RECORD], new File(['x'], 'a.pdf'))).toBeNull();
  });

  it('signs only record-scoped keys', async () => {
    expect(await signRecordFile(bucket, `${RECORD}/${FILE_ID}-a.pdf`, [RECORD], 60)).toBe('signed');
    expect(
      await signRecordFile(bucket, `${OTHER_RECORD}/${FILE_ID}-a.pdf`, [RECORD], 60)
    ).toBeNull();
    expect(await signRecordFile(bucket, null, [RECORD], 60)).toBeNull();
    expect(createSignedUrl).toHaveBeenCalledTimes(1);
  });

  it('removes only record-scoped keys', async () => {
    expect(await removeRecordFile(removeParams(`${OTHER_RECORD}/${FILE_ID}-a.pdf`))).toEqual({
      removed: false,
      error: null,
    });
    expect(referenceCount).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();

    expect(await removeRecordFile(removeParams(`${RECORD}/${FILE_ID}-a.pdf`))).toEqual({
      removed: true,
      error: null,
    });
    expect(query.eq).toHaveBeenCalledWith('storage_path', `${RECORD}/${FILE_ID}-a.pdf`);
    expect(query.neq).toHaveBeenCalledWith('id', FILE_ID);
    expect(remove).toHaveBeenCalledWith([`${RECORD}/${FILE_ID}-a.pdf`]);
  });

  it('keeps an object that another row still references', async () => {
    referenceCount.mockResolvedValue({ count: 1, error: null });
    expect(await removeRecordFile(removeParams(`${RECORD}/${FILE_ID}-a.pdf`))).toEqual({
      removed: false,
      error: null,
    });
    expect(remove).not.toHaveBeenCalled();
  });

  it('keeps the object when the reference check fails', async () => {
    referenceCount.mockResolvedValue({ count: null, error: { message: 'failed' } });
    expect(await removeRecordFile(removeParams(`${RECORD}/${FILE_ID}-a.pdf`))).toEqual({
      removed: false,
      error: 'failed',
    });
    expect(remove).not.toHaveBeenCalled();
  });
});
