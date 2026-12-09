'use client';

import { UHP_IMPORT_MAX_ROWS } from '@/lib/uhp-import';
import { FileDropZone, type FileDropZoneProps } from '@hr-portal/ui';
import { AlertTriangle, Check, Loader2 } from 'lucide-react';
import type { UhpImportSheetState } from './types';

const ACCEPT =
  '.csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

type Rejection = Parameters<NonNullable<FileDropZoneProps['onFilesRejected']>>[0][number];

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** The file's state. The file name is shown here only; it is never logged. */
function SheetStatus({ state }: { state: UhpImportSheetState }) {
  if (state.status === 'reading') {
    return (
      <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Reading {state.fileName}…
      </p>
    );
  }
  if (state.status === 'done') {
    return (
      <div className="space-y-1 text-sm">
        <p className="flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400">
          <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">
            {plural(state.count, 'contact')} from {state.fileName}
          </span>
        </p>
        {state.ignoredColumns.length > 0 && (
          <p className="break-words text-muted-foreground" data-testid="uhp-import-sheet-ignored">
            Ignored columns: {state.ignoredColumns.join(', ')}
          </p>
        )}
      </div>
    );
  }
  if (!state.error) return null;
  return (
    <p className="flex items-start gap-1.5 text-sm text-rose-700 dark:text-rose-400">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{state.error} Choose another file to try again.</span>
    </p>
  );
}

/**
 * The Spreadsheet tab (plan §13.3): one CSV or XLSX file per session. The drop zone stays
 * usable after a failure, so another file can be chosen, and locks once rows are loaded.
 */
export function UhpImportSheetPanel({
  state,
  disabled,
  onFile,
  onRejected,
}: {
  state: UhpImportSheetState;
  disabled: boolean;
  onFile: (file: File) => void;
  onRejected: (reason: string) => void;
}) {
  return (
    <div className="space-y-2">
      <div data-testid="uhp-import-sheet-dropzone">
        <FileDropZone
          compact
          accept={ACCEPT}
          maxSizeMB={5}
          disabled={disabled || state.status !== 'idle'}
          onFilesSelected={(files) => {
            const [file] = files;
            if (file) onFile(file);
          }}
          onFilesRejected={(rejections: Array<Rejection>) => {
            const [first] = rejections;
            if (first) onRejected(first.reason);
          }}
          label="Drop a spreadsheet here or click to browse"
          hint="The first sheet is read. Use a header row such as Name, Phone, Email."
          formatHint={`CSV or XLSX, up to 5 MB and ${UHP_IMPORT_MAX_ROWS} contacts`}
        />
      </div>
      <div aria-live="polite" data-testid="uhp-import-sheet-status" data-status={state.status}>
        <SheetStatus state={state} />
      </div>
    </div>
  );
}
