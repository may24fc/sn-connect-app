# Server-only storage bucket

If no client needs direct access to a bucket, give client roles no storage policies on it and route every read and write through the server.

## What it is

Supabase Storage enforces access with RLS policies on `storage.objects`. A bucket is "server-only" when the `anon` and `authenticated` roles have no policy on it at all, so their direct requests return nothing. Uploads and downloads go through API routes that check authorization and then use the service-role client, which bypasses storage RLS.

## Why it matters

Every client-facing storage policy is a path-matching rule an attacker can probe: guessable object keys, prefix policies broader than intended, and signed URLs that keep working outside the app. A bucket with no client policies removes that whole class of bugs. Authorization then lives in one place, the server route, where it is already tested.

The cost is that every byte goes through the server, adding latency and function bandwidth. For large or frequent media that cost can be real.

## When not to use it

Large public or per-user media where direct client access is needed for performance. Use narrowly scoped policies (for example, a path that starts with the user's ID) or short-lived signed URLs issued by the server, as in [Staged upload with issued keys](staged-upload-with-issued-keys.md).

## How we apply it in this codebase

- Before writing a storage policy, search for client code that reads the bucket. If there is none, do not add the policy; a policy with no caller is attack surface with no benefit.
- To make an existing bucket server-only, drop its client policies in a new migration and leave no replacement. The server path uses `createSupabaseAdminClient` (`apps/web/src/lib/supabase/server.ts`) only after the route's own check ([Service role only behind explicit authorization](service-role-behind-explicit-authorization.md)).
- Prove it with an `rls` test that a signed-in user cannot list, download or sign a URL for an object; example: `tests/rls/project-documentations-bucket.rls.test.ts`.
- Record the change in `CHANGELOG.md` so readers know the bucket is not meant for direct access.

## Seen in

- [AI knowledge access hardening, pattern 6](../2026-12-10-ai-knowledge-access-hardening/04-patterns.md#6-server-only-storage-bucket): the `ai-knowledge` bucket lost its authenticated read policy; the upload route was already the only reader.

## References

- Supabase Storage, access control: https://supabase.com/docs/guides/storage/security/access-control
