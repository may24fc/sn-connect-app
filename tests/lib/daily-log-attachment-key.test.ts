import { randomUUID } from 'node:crypto';
import {
  removeDailyLogAttachments,
  signDailyLogAttachments,
} from '@/app/api/internships/[id]/logs/_lib';
import { isDailyLogAttachmentKey, isDailyLogLinkPath } from '@/lib/daily-log-attachments';
import type { DailyLogAttachment } from '@hr-portal/ui';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/server', () => ({}));

const INTERNSHIP = randomUUID();
const OTHER_INTERNSHIP = randomUUID();
const LOG = randomUUID();
const OTHER_LOG = randomUUID();

const ownKey = (logId = LOG) => `${INTERNSHIP}/${logId}/${randomUUID()}-proof.pdf`;

const attachment = (filePath: string, mimeType = 'application/pdf'): DailyLogAttachment => ({
  id: randomUUID(),
  fileName: 'proof.pdf',
  filePath,
  fileSize: 1,
  mimeType,
});

describe('isDailyLogAttachmentKey', () => {
  it('accepts keys in the shape the log routes issue', () => {
    expect(isDailyLogAttachmentKey(ownKey(), INTERNSHIP)).toBe(true);
    expect(isDailyLogAttachmentKey(ownKey(OTHER_LOG), INTERNSHIP)).toBe(true);
  });

  it('rejects keys outside the internship folder or in another shape', () => {
    expect(isDailyLogAttachmentKey(`${OTHER_INTERNSHIP}/${LOG}/a.pdf`, INTERNSHIP)).toBe(false);
    expect(isDailyLogAttachmentKey(`${INTERNSHIP}/a.pdf`, INTERNSHIP)).toBe(false);
    expect(isDailyLogAttachmentKey(`${INTERNSHIP}/not-a-log/a.pdf`, INTERNSHIP)).toBe(false);
    expect(isDailyLogAttachmentKey(`${INTERNSHIP}/${LOG}/x/a.pdf`, INTERNSHIP)).toBe(false);
    expect(isDailyLogAttachmentKey(`${INTERNSHIP}/${LOG}/..`, INTERNSHIP)).toBe(false);
    expect(isDailyLogAttachmentKey(`${INTERNSHIP}/${LOG}/a%2F.pdf`, INTERNSHIP)).toBe(false);
    expect(isDailyLogAttachmentKey(undefined, INTERNSHIP)).toBe(false);
  });

  it('recognises only http(s) values as links', () => {
    expect(isDailyLogLinkPath('https://example.test/page')).toBe(true);
    expect(isDailyLogLinkPath('ftp://example.test/file')).toBe(false);
    expect(isDailyLogLinkPath(ownKey())).toBe(false);
    expect(isDailyLogLinkPath(`${OTHER_INTERNSHIP}/${LOG}/a.pdf`)).toBe(false);
  });
});

describe('daily log attachment storage operations', () => {
  const createSignedUrl = vi.fn();
  const remove = vi.fn();
  const referenceCount = vi.fn();
  const contains = vi.fn();
  const query = {
    select: vi.fn(() => query),
    contains: vi.fn((...args: Array<unknown>) => {
      contains(...args);
      return query;
    }),
    eq: vi.fn(() => query),
    neq: vi.fn(() => referenceCount()),
  };
  const admin = {
    from: vi.fn(() => query),
    storage: { from: vi.fn(() => ({ createSignedUrl, remove })) },
  } as unknown as Parameters<typeof signDailyLogAttachments>[0];

  beforeEach(() => {
    createSignedUrl.mockReset().mockResolvedValue({ data: { signedUrl: 'signed' }, error: null });
    remove.mockReset().mockResolvedValue({ data: [], error: null });
    referenceCount.mockReset().mockResolvedValue({ count: 0, error: null });
    contains.mockReset();
  });

  it('signs own keys, passes links through, and leaves other keys unsigned', async () => {
    const own = ownKey();
    const signed = await signDailyLogAttachments(
      admin,
      [
        attachment(own),
        attachment('https://example.test/page', 'text/uri-list'),
        attachment(`${OTHER_INTERNSHIP}/${LOG}/a.pdf`),
        attachment(`${OTHER_INTERNSHIP}/${LOG}/a.pdf`, 'text/uri-list'),
      ],
      INTERNSHIP
    );
    expect(signed.map((item) => item.signedUrl)).toEqual([
      'signed',
      'https://example.test/page',
      null,
      null,
    ]);
    expect(createSignedUrl).toHaveBeenCalledTimes(1);
    expect(createSignedUrl).toHaveBeenCalledWith(own, expect.any(Number));
  });

  it('removes an own file that no other log lists', async () => {
    const own = ownKey();
    await removeDailyLogAttachments(admin, [attachment(own)], INTERNSHIP, LOG);
    expect(contains).toHaveBeenCalledWith('attachments', JSON.stringify([{ filePath: own }]));
    expect(remove).toHaveBeenCalledWith([own]);
  });

  it('keeps a file that another log still lists', async () => {
    referenceCount.mockResolvedValue({ count: 1, error: null });
    await removeDailyLogAttachments(admin, [attachment(ownKey())], INTERNSHIP, LOG);
    expect(remove).not.toHaveBeenCalled();
  });

  it('never removes links or keys outside this log folder', async () => {
    await removeDailyLogAttachments(
      admin,
      [
        attachment('https://example.test/page', 'text/uri-list'),
        attachment(ownKey(OTHER_LOG)),
        attachment(`${OTHER_INTERNSHIP}/${LOG}/a.pdf`),
        attachment(`${INTERNSHIP}/a.pdf`),
      ],
      INTERNSHIP,
      LOG
    );
    expect(referenceCount).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
});
