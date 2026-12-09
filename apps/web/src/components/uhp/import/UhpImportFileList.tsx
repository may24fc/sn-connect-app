'use client';

import { Button } from '@hr-portal/ui';
import {
  AlertTriangle,
  Check,
  Clock,
  FileQuestion,
  Loader2,
  RotateCw,
  XCircle,
} from 'lucide-react';
import type { ReactNode } from 'react';
import type { UhpImportFile, UhpImportFileStatus } from './types';

const STATUS: Record<UhpImportFileStatus, { label: string; icon: ReactNode; tone: string }> = {
  queued: {
    label: 'Queued',
    icon: <Clock className="h-4 w-4" aria-hidden="true" />,
    tone: 'text-muted-foreground',
  },
  reading: {
    label: 'Reading…',
    icon: <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />,
    tone: 'text-muted-foreground',
  },
  done: {
    label: 'Done',
    icon: <Check className="h-4 w-4" aria-hidden="true" />,
    tone: 'text-emerald-700 dark:text-emerald-400',
  },
  empty: {
    label: 'No details found',
    icon: <FileQuestion className="h-4 w-4" aria-hidden="true" />,
    tone: 'text-amber-700 dark:text-amber-400',
  },
  failed: {
    label: 'Failed',
    icon: <AlertTriangle className="h-4 w-4" aria-hidden="true" />,
    tone: 'text-rose-700 dark:text-rose-400',
  },
  rejected: {
    label: 'Not added',
    icon: <XCircle className="h-4 w-4" aria-hidden="true" />,
    tone: 'text-rose-700 dark:text-rose-400',
  },
};

/** Per-file extraction status. File names are shown here only; they are never logged. */
export function UhpImportFileList({
  files,
  disabled,
  onRetry,
}: {
  files: ReadonlyArray<UhpImportFile>;
  disabled: boolean;
  onRetry: (fileId: string) => void;
}) {
  if (!files.length) return null;
  return (
    <ul
      className="max-h-40 space-y-1 overflow-y-auto rounded-lg border p-2"
      aria-label="Screenshots"
    >
      {files.map((entry) => {
        const status = STATUS[entry.status];
        return (
          <li
            key={entry.id}
            data-testid="uhp-import-file-status"
            data-status={entry.status}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-2 py-1 text-sm"
          >
            <span className="min-w-0 flex-1 truncate" title={entry.file.name}>
              {entry.file.name}
            </span>
            <span className={`flex items-center gap-1.5 ${status.tone}`} aria-live="polite">
              {status.icon}
              {status.label}
            </span>
            {entry.message && (
              <span className="basis-full text-xs text-muted-foreground">{entry.message}</span>
            )}
            {entry.status === 'failed' && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() => onRetry(entry.id)}
                aria-label={`Retry ${entry.file.name}`}
              >
                <RotateCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                Retry
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
