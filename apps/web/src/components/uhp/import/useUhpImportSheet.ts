'use client';

import { validateUhpSpreadsheet } from '@/lib/uhp-import-client';
import { type MutableRefObject, useRef, useState } from 'react';
import { parseUhpImportSheet } from './requests';
import { newUhpImportSheetRows } from './rows';
import type { UhpImportRow, UhpImportSheetState } from './types';

/**
 * The spreadsheet tab's read flow (plan §13.3): browser check, stage, parse-sheet, then rows.
 * Read-only on the server, so nothing here is optimistic or needs undoing.
 */
export function useUhpImportSheet({
  mountedRef,
  onRows,
}: {
  mountedRef: MutableRefObject<boolean>;
  onRows: (rows: Array<UhpImportRow>) => void;
}) {
  const [state, setState] = useState<UhpImportSheetState>({ status: 'idle', error: null });
  // Synchronous, so a second drop before the next render cannot start a second read.
  const startedRef = useRef(false);

  async function readFile(file: File) {
    if (startedRef.current) return;
    const problem = validateUhpSpreadsheet(file);
    if (problem) {
      setState({ status: 'idle', error: problem });
      return;
    }
    startedRef.current = true;
    setState({ status: 'reading', fileName: file.name });
    const response = await parseUhpImportSheet(file);
    if (!mountedRef.current) return;
    if (!response.ok) {
      // Another file can be chosen after a failure.
      startedRef.current = false;
      setState({ status: 'idle', error: response.error });
      return;
    }
    const { rows, ignoredColumns } = response.data;
    setState({ status: 'done', fileName: file.name, count: rows.length, ignoredColumns });
    onRows(newUhpImportSheetRows(rows));
  }

  return {
    state,
    readFile: (file: File) => void readFile(file),
    reject: (reason: string) => setState({ status: 'idle', error: reason }),
    /** A file was chosen at some point this session, so the source tabs lock. */
    touched: state.status !== 'idle' || state.error !== null,
    reading: state.status === 'reading',
  };
}
