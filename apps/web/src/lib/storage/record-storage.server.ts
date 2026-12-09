import type { createSupabaseAdminClient } from '@/lib/supabase/server';
import { buildRecordStorageKey, isRecordStorageKey } from './record-storage-key';

type StorageBucket = ReturnType<ReturnType<typeof createSupabaseAdminClient>['storage']['from']>;

/** Uploads a file under the record's prefix with a server-generated key. Returns the key, or null on failure. */
export async function uploadRecordFile(
  bucket: StorageBucket,
  prefix: ReadonlyArray<string>,
  file: File
): Promise<string | null> {
  const key = buildRecordStorageKey(prefix, file.name);
  const { error } = await bucket.upload(key, file, {
    contentType: file.type,
    upsert: false,
  });
  return error ? null : key;
}

/** Signs a stored key only when it belongs to the record's prefix; otherwise returns null. */
export async function signRecordFile(
  bucket: StorageBucket,
  key: unknown,
  prefix: ReadonlyArray<string>,
  expiresInSeconds: number
): Promise<string | null> {
  if (!isRecordStorageKey(key, prefix)) return null;
  const { data, error } = await bucket.createSignedUrl(key, expiresInSeconds);
  return error ? null : (data?.signedUrl ?? null);
}

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

/**
 * Removes the object behind a row's stored key, only when the server can show the
 * row owns it: the key sits under the record's prefix and no other row in `table`
 * references the same key. Any other case leaves the object in place.
 *
 * When `keyColumn` is a jsonb array of objects (for example attachment lists), pass
 * `jsonArrayField` with the property that holds the key; the reference check then
 * matches any element whose property equals the key.
 */
export async function removeRecordFile(params: {
  admin: AdminClient;
  bucket: string;
  table: string;
  keyColumn: string;
  rowId: string;
  key: unknown;
  prefix: ReadonlyArray<string>;
  jsonArrayField?: string;
}): Promise<{ removed: boolean; error: string | null }> {
  const { admin, bucket, table, keyColumn, rowId, key, prefix, jsonArrayField } = params;
  if (!isRecordStorageKey(key, prefix)) return { removed: false, error: null };

  const references = admin.from(table).select('id', { count: 'exact', head: true });
  const { count, error: countError } = await (
    jsonArrayField
      ? references.contains(keyColumn, JSON.stringify([{ [jsonArrayField]: key }]))
      : references.eq(keyColumn, key)
  ).neq('id', rowId);
  if (countError) return { removed: false, error: countError.message };
  if ((count ?? 0) > 0) return { removed: false, error: null };

  const { error } = await admin.storage.from(bucket).remove([key]);
  return { removed: !error, error: error ? error.message : null };
}
