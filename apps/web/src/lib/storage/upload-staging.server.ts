import { createSupabaseAdminClient, createSupabaseServerClient } from '@/lib/supabase/server';
import {
  STAGED_FIELD_PREFIX,
  type StagedFileReference,
  UPLOAD_STAGING_BUCKET,
  isIssuedStagedKey,
} from './upload-staging';

function parseStagedReference(value: string): StagedFileReference | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as StagedFileReference).path === 'string' &&
      typeof (parsed as StagedFileReference).name === 'string' &&
      typeof (parsed as StagedFileReference).type === 'string'
    ) {
      return parsed as StagedFileReference;
    }
  } catch {
    // fall through
  }
  return null;
}

type PlannedEntry =
  | { kind: 'field'; key: string; value: FormDataEntryValue }
  | { kind: 'staged'; key: string; reference: StagedFileReference };

/**
 * Validates every reference before any storage call, so one bad reference in a multi-file post
 * downloads and removes nothing. Only keys the staging route could have issued to this caller are
 * accepted.
 */
function planEntries(
  entries: Array<[string, FormDataEntryValue]>,
  userId: string
): Array<PlannedEntry> {
  return entries.map(([key, value]): PlannedEntry => {
    if (!key.startsWith(STAGED_FIELD_PREFIX)) {
      return { kind: 'field', key, value };
    }
    const reference = typeof value === 'string' ? parseStagedReference(value) : null;
    if (!(reference && isIssuedStagedKey(reference.path, userId))) {
      throw new Error('Invalid staged upload reference');
    }
    return { kind: 'staged', key: key.slice(STAGED_FIELD_PREFIX.length), reference };
  });
}

/**
 * Replaces staged-file references in a request's FormData with real `File`
 * objects downloaded from the staging bucket, so a route's existing
 * `formData.get('file')` / `getAll('files')` handling works unchanged whether
 * the client posted the file directly or staged it first.
 *
 * Only keys the staging route could have issued to the caller
 * (`isIssuedStagedKey`) are accepted; any other reference rejects the whole
 * request before any storage call. Staged objects are deleted once read (a
 * retry re-stages from the browser). References are dropped when there is no session so the route's own auth
 * check produces the 401.
 */
export async function resolveStagedFormData(formData: FormData): Promise<FormData> {
  const entries = Array.from(formData.entries());
  if (!entries.some(([key]) => key.startsWith(STAGED_FIELD_PREFIX))) {
    return formData;
  }

  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const resolved = new FormData();
  if (!user) {
    for (const [key, value] of entries) {
      if (!key.startsWith(STAGED_FIELD_PREFIX)) resolved.append(key, value);
    }
    return resolved;
  }

  const plan = planEntries(entries, user.id);

  const stagedPaths = plan.flatMap((item) => (item.kind === 'staged' ? [item.reference.path] : []));
  const storage = createSupabaseAdminClient().storage.from(UPLOAD_STAGING_BUCKET);

  try {
    const resolvedEntries = await Promise.all(
      plan.map(async (item): Promise<[string, FormDataEntryValue]> => {
        if (item.kind === 'field') {
          return [item.key, item.value];
        }

        const { reference } = item;
        const { data, error } = await storage.download(reference.path);
        if (error || !data) {
          throw new Error('Staged upload could not be read');
        }

        return [
          item.key,
          // Use the browser-reported type, exactly as a direct multipart post would.
          // Storage's own content type defaults to text/plain when none was sent.
          new File([data], reference.name, { type: reference.type }),
        ];
      })
    );

    for (const [key, value] of resolvedEntries) {
      resolved.append(key, value);
    }
    return resolved;
  } finally {
    await storage.remove(stagedPaths).catch(() => undefined);
  }
}

/** A file of a request, read only when the route asks for it. */
export interface OpenableFormFile {
  key: string;
  name: string;
  type: string;
  /** Known up front for a file posted directly; null for a staged one until it is opened. */
  size: number | null;
  /**
   * Reads the file. A staged file is downloaded now and its staged object removed straight after,
   * so each file is held only while the route works on it. A file can be opened once.
   */
  open: () => Promise<File>;
}

export interface OpenedFormData {
  /** Every entry that is not a file. */
  fields: FormData;
  files: Array<OpenableFormFile>;
  /** Removes staged objects that were never opened. Call once the request is done. */
  close: () => Promise<void>;
}

type StagingBucket = ReturnType<ReturnType<typeof createSupabaseAdminClient>['storage']['from']>;

/** A staged file that is downloaded on open, then removed from staging (`pending` tracks the rest). */
function stagedSource(
  storage: StagingBucket,
  key: string,
  reference: StagedFileReference,
  pending: Set<string>
): OpenableFormFile {
  let opened = false;
  return {
    key,
    name: reference.name,
    type: reference.type,
    size: null,
    open: async () => {
      if (opened) throw new Error('Staged upload already read');
      opened = true;
      try {
        const { data, error } = await storage.download(reference.path);
        if (error || !data) throw new Error('Staged upload could not be read');
        // Use the browser-reported type, exactly as a direct multipart post would.
        return new File([data], reference.name, { type: reference.type });
      } finally {
        pending.delete(reference.path);
        await storage.remove([reference.path]).catch(() => undefined);
      }
    },
  };
}

/**
 * Like `resolveStagedFormData`, but for routes that take many files: nothing is downloaded up
 * front. Each staged file is downloaded when the route opens it, so a route that handles its files
 * one at a time holds one file at a time instead of all of them (up to 50 staged files of up to
 * 50 MB each). References are validated before anything is read, as there, and are dropped when
 * there is no session.
 */
export async function openStagedFormData(formData: FormData): Promise<OpenedFormData> {
  const entries = Array.from(formData.entries());
  const fields = new FormData();
  const files: Array<OpenableFormFile> = [];
  const direct = (key: string, file: File): OpenableFormFile => ({
    key,
    name: file.name,
    type: file.type,
    size: file.size,
    open: async () => file,
  });

  const hasStaged = entries.some(([key]) => key.startsWith(STAGED_FIELD_PREFIX));
  const userId = hasStaged
    ? (await (await createSupabaseServerClient()).auth.getUser()).data.user?.id
    : undefined;

  // Without a session staged references are dropped, so the route's own auth check answers.
  const plan: Array<PlannedEntry> = userId
    ? planEntries(entries, userId)
    : entries
        .filter(([key]) => !key.startsWith(STAGED_FIELD_PREFIX))
        .map(([key, value]) => ({ kind: 'field', key, value }));
  let storage: StagingBucket | null = null;
  const pending = new Set<string>();

  for (const item of plan) {
    if (item.kind === 'field') {
      if (item.value instanceof File) files.push(direct(item.key, item.value));
      else fields.append(item.key, item.value);
      continue;
    }
    pending.add(item.reference.path);
    storage ??= createSupabaseAdminClient().storage.from(UPLOAD_STAGING_BUCKET);
    files.push(stagedSource(storage, item.key, item.reference, pending));
  }

  return {
    fields,
    files,
    close: async () => {
      if (pending.size === 0 || !storage) return;
      const paths = [...pending];
      pending.clear();
      await storage.remove(paths).catch(() => undefined);
    },
  };
}
