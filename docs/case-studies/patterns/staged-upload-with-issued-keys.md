# Staged upload with issued keys

The browser uploads straight to storage with a short-lived signed URL; the API later accepts only an object key the server issued to that caller.

## What it is

Instead of posting file bytes through an API route, the client asks the server for a **signed upload URL**: a short-lived URL that allows exactly one upload to one object key. The server chooses that key. The client uploads to storage directly, then sends the API a small reference (the key) in place of the file. Before reading the object, the API checks that the key is one it could have issued to this user, and rejects anything else.

## Why it matters

Serverless functions have request-body limits (4.5 MB on Vercel), so large files cannot pass through a route at all. Letting the client upload directly fixes that, but opens a new risk: if the API accepts any key the client sends, a user can point it at someone else's object. Server-chosen keys plus an exact "did I issue this?" check close that. When the issuer and the checker share one key builder, they cannot drift apart.

## When not to use it

- Small files well under the body limit, where a plain multipart post is simpler and has one fewer moving part.
- Files that must be scanned before they are stored anywhere.

## How we apply it in this codebase

- This is a shared, repo-wide flow; do not build a new one per feature.
  - Issuer route: `apps/web/src/app/api/uploads/staging/route.ts` (rate limited, "Uploads" budget in `docs/apps/web/api/README.md`).
  - Key builder and check: `buildStagedKey` and `isIssuedStagedKey` in `apps/web/src/lib/storage/upload-staging.ts`.
  - Client helper: `stageFormDataFiles` in `apps/web/src/lib/storage/stage-form-data.ts`.
  - Server resolver: `resolveStagedFormData` in `apps/web/src/lib/storage/upload-staging.server.ts`.
- A feature that needs its own cleanup adds a scope segment to `UPLOAD_STAGING_SCOPES` so a job can find its own files without touching other features' objects.
- Never accept a key by prefix match or by "no `..` in the path"; use the exact-match check. Traversal cases are covered in `tests/rls/staged-upload-traversal.rls.test.ts`.
- Abandoned staged files may hold PII; delete them with a [bounded cleanup job](bounded-resumable-cleanup-job.md).

## Seen in

- [UHP outreach contact import, pattern 1](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#1-staged-upload-with-issued-keys): screenshots up to 10 MB go through the staging flow; a review found the resolver's prefix check too loose, and the fix moved issuer and resolver onto one builder.

## References

- Supabase, `createSignedUploadUrl`: https://supabase.com/docs/reference/javascript/storage-from-createsigneduploadurl
- Vercel, function limits: https://vercel.com/docs/functions/limitations
- OWASP File Upload Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html
