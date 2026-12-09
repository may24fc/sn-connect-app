import { RATE_LIMITS, enforceRateLimit } from '@/lib/api/rate-limit';
import { STAGED_FIELD_PREFIX } from '@/lib/storage/upload-staging';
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

type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

/** The shape `resolveStagedFormData` requires, so a bad reference fails before any read. */
function isStagedReference(value: unknown): value is { path: string; name: string; type: string } {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.path === 'string' &&
    typeof record.name === 'string' &&
    typeof record.type === 'string'
  );
}

/** The extension and MIME type, from the file or from its staged reference. */
function checkType(name: string, type: string): Checked<UhpImportSheetKind> {
  const kind = uhpImportSheetKind(name);
  return kind && isUhpImportSheetMimeAllowed(kind, type)
    ? { ok: true, value: kind }
    : { ok: false, error: UHP_IMPORT_SHEET_ERRORS.wrongType };
}

/**
 * Rule 5 (plan §13.7), before any Storage read: the raw form holds exactly one entry, either a
 * `file` File (direct upload) or its staged reference, a string under the staged `file` key.
 * Extra fields, extra files, other names and non-file values are refused.
 */
function checkRawForm(formData: FormData): Checked<UhpImportSheetKind> {
  const entries = Array.from(formData.entries());
  const [entry] = entries;
  if (entries.length !== 1 || !entry) return { ok: false, error: UHP_IMPORT_SHEET_ERRORS.oneFile };
  const [key, value] = entry;
  if (key === 'file' && value instanceof File) return checkType(value.name, value.type);
  if (key !== `${STAGED_FIELD_PREFIX}file` || typeof value !== 'string') {
    return { ok: false, error: UHP_IMPORT_SHEET_ERRORS.oneFile };
  }
  let reference: unknown;
  try {
    reference = JSON.parse(value);
  } catch {
    return { ok: false, error: 'Invalid upload' };
  }
  if (!isStagedReference(reference)) return { ok: false, error: 'Invalid upload' };
  return checkType(reference.name, reference.type);
}

/** After resolving: still exactly one `file` File, of the checked type and a size in range. */
function readSheetFile(formData: FormData): Checked<{ file: File; kind: UhpImportSheetKind }> {
  const entries = Array.from(formData.entries());
  const [entry] = entries;
  const file = entry?.[1];
  if (entries.length !== 1 || entry?.[0] !== 'file' || !(file instanceof File)) {
    return { ok: false, error: UHP_IMPORT_SHEET_ERRORS.oneFile };
  }
  const kind = checkType(file.name, file.type);
  if (!kind.ok) return kind;
  // Checked before the bytes are read.
  if (file.size === 0) return { ok: false, error: UHP_IMPORT_SHEET_ERRORS.empty };
  if (file.size > UHP_IMPORT_SHEET_MAX_BYTES) {
    return { ok: false, error: UHP_IMPORT_SHEET_ERRORS.tooLarge };
  }
  return { ok: true, value: { file, kind: kind.value } };
}

/**
 * Reads one CSV or XLSX file into review rows for the import dialog (plan §13.2, §13.6, §13.7).
 * Nothing is persisted, so there is no audit event. Failures are logged by a fixed label and
 * `error.name` only: parser messages, cell values, headers and file names are never logged.
 */
export async function POST(request: NextRequest) {
  const auth = await requireUhpModule('client_tracker');
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!canWriteUhp(auth.context)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const limited = await enforceRateLimit(RATE_LIMITS.bulkImports, auth.context.userId);
  if (limited) return limited;

  let raw: FormData;
  try {
    raw = await request.formData();
  } catch {
    return badRequest('Invalid upload');
  }
  const shape = checkRawForm(raw);
  if (!shape.ok) return badRequest(shape.error);

  let formData: FormData;
  try {
    // The staged copy is deleted as it is read. Its error is never logged: it names the file.
    formData = await resolveStagedFormData(raw);
  } catch {
    return badRequest('Invalid upload');
  }

  const sheet = readSheetFile(formData);
  if (!sheet.ok) return badRequest(sheet.error);
  const { file, kind } = sheet.value;

  try {
    const bytes = Buffer.from(await file.arrayBuffer());
    if (!uhpSheetContentMatches(kind, bytes)) {
      return badRequest(UHP_IMPORT_SHEET_ERRORS.wrongType);
    }
    const result = await parseUhpSpreadsheet({ kind, bytes });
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
