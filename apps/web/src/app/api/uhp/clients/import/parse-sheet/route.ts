import { RATE_LIMITS, enforceRateLimit } from '@/lib/api/rate-limit';
import { resolveStagedFormData } from '@/lib/storage/upload-staging.server';
import {
  UHP_IMPORT_SHEET_ERRORS,
  UHP_IMPORT_SHEET_MAX_BYTES,
  type UhpImportSheetKind,
  isUhpImportSheetMimeAllowed,
  uhpImportSheetKind,
} from '@/lib/uhp-import';
import { parseUhpSpreadsheet, uhpSheetContentMatches } from '@/lib/uhp-import-sheet.server';
import { type NextRequest, NextResponse } from 'next/server';
import { canWriteUhp, requireUhpModule } from '../../../_lib';

export const runtime = 'nodejs';

function badRequest(error: string) {
  return NextResponse.json({ error }, { status: 400 });
}

type SheetFile = { ok: true; file: File; kind: UhpImportSheetKind } | { ok: false; error: string };

/** Exactly one file in the `file` field, with a supported extension, MIME type and size. */
function readSheetFile(formData: FormData): SheetFile {
  const files = formData.getAll('file');
  const file = files[0];
  if (files.length !== 1 || !(file instanceof File)) {
    return { ok: false, error: 'Upload one CSV or XLSX file.' };
  }
  const kind = uhpImportSheetKind(file.name);
  if (!(kind && isUhpImportSheetMimeAllowed(kind, file.type))) {
    return { ok: false, error: UHP_IMPORT_SHEET_ERRORS.wrongType };
  }
  // Checked before the bytes are read.
  if (file.size === 0) return { ok: false, error: UHP_IMPORT_SHEET_ERRORS.empty };
  if (file.size > UHP_IMPORT_SHEET_MAX_BYTES) {
    return { ok: false, error: UHP_IMPORT_SHEET_ERRORS.tooLarge };
  }
  return { ok: true, file, kind };
}

/**
 * Reads one CSV or XLSX file into review rows for the import dialog (plan §13.2, §13.6).
 * Nothing is persisted, so there is no audit event. Failures are logged by a fixed label and
 * `error.name` only: parser messages, cell values, headers and file names are never logged.
 */
export async function POST(request: NextRequest) {
  const auth = await requireUhpModule('client_tracker');
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!canWriteUhp(auth.context)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const limited = await enforceRateLimit(RATE_LIMITS.bulkImports, auth.context.userId);
  if (limited) return limited;

  let formData: FormData;
  try {
    // The staged copy is deleted as it is read. Its error is never logged: it names the file.
    formData = await resolveStagedFormData(await request.formData());
  } catch {
    return badRequest('Invalid upload');
  }

  const sheet = readSheetFile(formData);
  if (!sheet.ok) return badRequest(sheet.error);

  try {
    const bytes = Buffer.from(await sheet.file.arrayBuffer());
    if (!uhpSheetContentMatches(sheet.kind, bytes)) {
      return badRequest(UHP_IMPORT_SHEET_ERRORS.wrongType);
    }
    const result = await parseUhpSpreadsheet({ kind: sheet.kind, bytes });
    if (!result.ok) return badRequest(result.error);
    return NextResponse.json({ data: result.data });
  } catch (error) {
    console.error(
      'UHP spreadsheet parse failed:',
      error instanceof Error ? error.name : 'unknown error'
    );
    return badRequest(UHP_IMPORT_SHEET_ERRORS.unreadable);
  }
}
