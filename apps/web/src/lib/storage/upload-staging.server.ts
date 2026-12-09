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

  // Validate every reference before any storage call, so one bad reference in
  // a multi-file post downloads and removes nothing. Only keys the staging
  // route could have issued to this caller are accepted.
  const userId = user.id;
  const plan: Array<
    | { kind: 'field'; key: string; value: FormDataEntryValue }
    | { kind: 'staged'; key: string; reference: StagedFileReference }
  > = entries.map(([key, value]) => {
    if (!key.startsWith(STAGED_FIELD_PREFIX)) {
      return { kind: 'field', key, value };
    }
    const reference = typeof value === 'string' ? parseStagedReference(value) : null;
    if (!(reference && isIssuedStagedKey(reference.path, userId))) {
      throw new Error('Invalid staged upload reference');
    }
    return { kind: 'staged', key: key.slice(STAGED_FIELD_PREFIX.length), reference };
  });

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
          throw new Error(`Staged upload "${reference.name}" could not be read`);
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
