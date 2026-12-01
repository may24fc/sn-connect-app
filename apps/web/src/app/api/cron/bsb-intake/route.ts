import { listIntakeDocs } from '@/lib/bsb/drive';
import { isSameInstant } from '@/lib/bsb/okf';
import { inngest } from '@/lib/inngest/client';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const maxDuration = 60;

export function configuredIntakeFolders(raw: string | undefined): string[] {
  const folders = [...new Set((raw ?? '').split(/[\s,]+/).map((id) => id.trim()).filter(Boolean))];
  if (folders.some((id) => !/^[A-Za-z0-9_-]{20,128}$/.test(id)))
    throw new Error('Invalid BSB_INTAKE_FOLDER_IDS');
  return folders;
}

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`)
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  let folderIds: string[];
  try { folderIds = configuredIntakeFolders(process.env.BSB_INTAKE_FOLDER_IDS); }
  catch { return NextResponse.json({ error: 'Invalid intake folder configuration' }, { status: 503 }); }
  if (folderIds.length === 0)
    return NextResponse.json({ error: 'BSB intake folders are not configured' }, { status: 503 });

  const admin = createSupabaseAdminClient();
  let scanned = 0;
  let queued = 0;
  let skipped = 0;
  try {
    for (const folderId of folderIds) {
      const docs = await listIntakeDocs(folderId);
      scanned += docs.length;
      for (let offset = 0; offset < docs.length; offset += 100) {
        const batch = docs.slice(offset, offset + 100);
        const { data: rows, error } = await admin.from('bsb_okf_sources')
          .select('drive_file_id,source_modified_at,decision')
          .in('drive_file_id', batch.map((doc) => doc.id));
        if (error) throw error;
        const { data: failures, error: failureError } = await admin.from('bsb_intake_failures')
          .select('drive_file_id').in('drive_file_id', batch.map((doc) => doc.id));
        if (failureError) throw failureError;
        const failedIds = new Set((failures ?? []).map((failure) => failure.drive_file_id));
        const stored = new Map((rows ?? []).map((row) => [row.drive_file_id, row]));
        const pending = batch.filter((doc) => {
          const row = stored.get(doc.id);
          return row?.decision !== 'revoked'
            && (failedIds.has(doc.id) || !row || !isSameInstant(row.source_modified_at, doc.modifiedTime));
        });
        skipped += batch.length - pending.length;
        if (pending.length > 0) {
          await inngest.send(pending.map((doc) => ({
            name: 'bsb/document.discovered' as const,
            data: { fileId: doc.id, folderPath: doc.folderPath, modifiedTime: doc.modifiedTime },
          })));
          queued += pending.length;
        }
      }
    }
    return NextResponse.json({ scanned, queued, skipped });
  } catch {
    return NextResponse.json({ error: 'BSB intake scan failed', scanned, queued }, { status: 503 });
  }
}
