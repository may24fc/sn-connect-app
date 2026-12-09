'use client';

import { ConfirmActionDialog } from '@/components/ConfirmActionDialog';
import { UHP_IMPORT_DEFAULT_SOURCE } from '@/lib/uhp-import';
import {
  UHP_IMPORT_CONCURRENCY,
  UHP_IMPORT_MAX_FILES,
  type UhpImportCommitCounts,
  type UhpImportDefaults,
  type UhpImportRowChoice,
  addUhpImportCounts,
  applyUhpImportCommitResult,
  buildUhpImportCheckBody,
  buildUhpImportCommitBody,
  createConcurrencyLimiter,
  isEmptyUhpExtraction,
  runWithConcurrency,
  uhpImportRowProblem,
  uhpImportUndoMessage,
} from '@/lib/uhp-import-client';
import {
  extractUhpContact,
  imageFromClipboard,
  uploadUhpScreenshot,
  validateUhpScreenshot,
} from '@/lib/uhp-screenshots';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  FileDropZone,
  useToast,
} from '@hr-portal/ui';
import { type ClipboardEvent, useCallback, useEffect, useRef, useState } from 'react';
import { UhpImportDefaultsBar } from './import/UhpImportDefaultsBar';
import { UhpImportFileList } from './import/UhpImportFileList';
import { UhpImportAlert, UhpImportFooter } from './import/UhpImportFooter';
import { UhpImportResultPanel, type UhpImportUndoState } from './import/UhpImportResultPanel';
import { type UhpImportFieldEdit, UhpImportReviewGrid } from './import/UhpImportReviewGrid';
import {
  checkUhpImportRows,
  commitUhpImport,
  emptyUhpImportResult,
  undoUhpImport,
} from './import/requests';
import {
  applyUhpImportCheck,
  chooseUhpImportAction,
  editUhpImportRow,
  markUhpImportUnchecked,
  newUhpImportRow,
} from './import/rows';
import type { UhpImportFile, UhpImportRow } from './import/types';

const ACCEPT = 'image/png,image/jpeg,image/webp';

const INITIAL_DEFAULTS: UhpImportDefaults = {
  status: 'Prospect',
  clientType: null,
  leadOwner: '',
  sourceName: UHP_IMPORT_DEFAULT_SOURCE,
  logInitialOutreach: true,
};

type QueuedFile = Pick<UhpImportFile, 'id' | 'order' | 'file'>;

export type UhpContactImportDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sourceOptions: ReadonlyArray<string>;
  /** Called after a commit or undo changes clients; the page reloads its list and metrics. */
  onImported: () => void;
  /** Opens the page's existing client detail dialog. */
  onOpenClient: (clientId: string) => void;
};

/** Sorts new files into accepted (queued) and rejected, with the reason. */
function intakeFiles(
  incoming: ReadonlyArray<File>,
  freeSlots: number,
  nextOrder: () => number
): Array<UhpImportFile> {
  let slots = freeSlots;
  return incoming.map((file): UhpImportFile => {
    const base = { id: crypto.randomUUID(), order: nextOrder(), file };
    const problem = validateUhpScreenshot(file);
    if (problem) return { ...base, status: 'rejected', message: problem };
    if (slots <= 0) {
      return {
        ...base,
        status: 'rejected',
        message: `Only ${UHP_IMPORT_MAX_FILES} screenshots can be imported at a time.`,
      };
    }
    slots -= 1;
    return { ...base, status: 'queued', message: null };
  });
}

/**
 * Screenshot bulk import (plan §12). Review state stays in memory: nothing is written to
 * localStorage or sessionStorage, and nothing is saved until Confirm. Commit and undo are
 * server-confirmed. One batch id per dialog session makes a retried Confirm idempotent.
 * The page mounts this only while open, so closing it ends the session.
 */
export function UhpContactImportDialog({
  open,
  onOpenChange,
  sourceOptions,
  onImported,
  onOpenClient,
}: UhpContactImportDialogProps) {
  const { addToast } = useToast();
  const [batchId] = useState(() => crypto.randomUUID());
  const [runLimited] = useState(() => createConcurrencyLimiter(UHP_IMPORT_CONCURRENCY));
  const [files, setFiles] = useState<Array<UhpImportFile>>([]);
  const [rows, setRows] = useState<Array<UhpImportRow>>([]);
  const [defaults, setDefaults] = useState<UhpImportDefaults>(INITIAL_DEFAULTS);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [committing, setCommitting] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [totals, setTotals] = useState<UhpImportCommitCounts | null>(null);
  const [undo, setUndo] = useState<UhpImportUndoState>({ status: 'idle' });
  const [notAttached, setNotAttached] = useState<Array<string>>([]);
  const [discardOpen, setDiscardOpen] = useState(false);

  const mountedRef = useRef(true);
  const previewUrlsRef = useRef(new Map<string, string>());
  const nextOrderRef = useRef(0);

  // Every object URL made for a thumbnail is revoked when the session ends.
  useEffect(() => {
    mountedRef.current = true;
    const urls = previewUrlsRef.current;
    return () => {
      mountedRef.current = false;
      for (const url of urls.values()) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  const extracting = files.some((file) => file.status === 'queued' || file.status === 'reading');
  const busy = committing || undo.status === 'pending';
  const hasUnconfirmed = rows.length > 0 || extracting;
  const acceptedCount = files.filter((file) => file.status !== 'rejected').length;
  const canAddFiles = acceptedCount < UHP_IMPORT_MAX_FILES && !committing;

  // Unconfirmed rows exist only in memory, so warn before the tab closes or reloads.
  useEffect(() => {
    if (!(hasUnconfirmed || busy)) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Older browsers need returnValue set to show the prompt.
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasUnconfirmed, busy]);

  function updateFile(id: string, patch: Partial<UhpImportFile>) {
    setFiles((current) => current.map((file) => (file.id === id ? { ...file, ...patch } : file)));
  }

  function updateRow(clientKey: string, change: (row: UhpImportRow) => UhpImportRow) {
    setRows((current) => current.map((row) => (row.clientKey === clientKey ? change(row) : row)));
  }

  function previewUrlFor(entry: QueuedFile): string {
    const existing = previewUrlsRef.current.get(entry.id);
    if (existing) return existing;
    const url = URL.createObjectURL(entry.file);
    previewUrlsRef.current.set(entry.id, url);
    return url;
  }

  async function extractFile(entry: QueuedFile) {
    // Queued work for a closed dialog is dropped rather than spending the extraction budget.
    if (!mountedRef.current) return;
    updateFile(entry.id, { status: 'reading', message: null });
    try {
      const contact = await extractUhpContact(entry.file);
      if (!mountedRef.current) return;
      if (isEmptyUhpExtraction(contact)) {
        updateFile(entry.id, {
          status: 'empty',
          message: 'No name, phone or email was found in this screenshot.',
        });
        return;
      }
      const row = newUhpImportRow(entry, contact, previewUrlFor(entry));
      setRows((current) => [...current, row].sort((left, right) => left.order - right.order));
      updateFile(entry.id, { status: 'done' });
    } catch (error) {
      // The route's message, including 429 "try again in N minutes" and the 502 text.
      const message = error instanceof Error ? error.message : 'Could not read the screenshot.';
      if (mountedRef.current) updateFile(entry.id, { status: 'failed', message });
    }
  }

  function queueExtraction(entry: QueuedFile) {
    void runLimited(() => extractFile(entry));
  }

  function addFiles(incoming: ReadonlyArray<File>) {
    const added = intakeFiles(
      incoming,
      UHP_IMPORT_MAX_FILES - acceptedCount,
      () => nextOrderRef.current++
    );
    setFiles((current) => [...current, ...added]);
    for (const entry of added) if (entry.status === 'queued') queueExtraction(entry);
  }

  function retryFile(fileId: string) {
    const entry = files.find((file) => file.id === fileId && file.status === 'failed');
    if (!entry) return;
    updateFile(fileId, { status: 'queued', message: null });
    queueExtraction(entry);
  }

  function handlePaste(event: ClipboardEvent<HTMLDivElement>) {
    const file = imageFromClipboard(event);
    if (!file) return;
    event.preventDefault();
    if (canAddFiles) addFiles([file]);
  }

  const runCheck = useCallback(async (snapshot: ReadonlyArray<UhpImportRow>) => {
    const versions = new Map(snapshot.map((row) => [row.clientKey, row.version]));
    const body = buildUhpImportCheckBody(snapshot);
    setCheckError(null);
    if (!body) {
      // Only nameless rows: nothing the server can check yet.
      setRows((current) => current.map((row) => markUhpImportUnchecked(row, versions)));
      return;
    }
    setChecking(true);
    const response = await checkUhpImportRows(body);
    if (!mountedRef.current) return;
    setChecking(false);
    if (!response.ok) {
      setCheckError(response.error);
      setRows((current) => current.map((row) => markUhpImportUnchecked(row, versions)));
      return;
    }
    const results = new Map(response.data.map((result) => [result.clientKey, result]));
    setRows((current) => current.map((row) => applyUhpImportCheck(row, versions, results)));
  }, []);

  // Check duplicates when an extraction wave settles, and after a commit leaves conflicts.
  useEffect(() => {
    if (extracting || checking || committing) return;
    if (rows.some((row) => row.checkState === 'pending')) void runCheck(rows);
  }, [extracting, checking, committing, rows, runCheck]);

  async function attachScreenshots(uploads: Array<{ clientKey: string; clientId: string }>) {
    const fileById = new Map(files.map((entry) => [entry.id, entry.file]));
    const fileByRow = new Map(rows.map((row) => [row.clientKey, fileById.get(row.fileId)]));
    const work = uploads.flatMap(({ clientKey, clientId }) => {
      const file = fileByRow.get(clientKey);
      return file ? [{ clientId, file }] : [];
    });
    if (!work.length) return;
    setUploading(true);
    const settled = await runWithConcurrency(work, UHP_IMPORT_CONCURRENCY, ({ clientId, file }) =>
      uploadUhpScreenshot(clientId, file)
    );
    if (!mountedRef.current) return;
    setUploading(false);
    const failed = settled.filter((result) => result.status === 'rejected').length;
    if (failed) {
      addToast({
        variant: 'warning',
        title: `${failed} screenshot${failed === 1 ? '' : 's'} could not be attached`,
        description: 'The clients were saved. Add the screenshots from each client if needed.',
      });
    }
  }

  /** Server-confirmed: the grid, list and metrics change only after the server answers. */
  async function confirmImport() {
    setCommitError(null);
    const plan = buildUhpImportCommitBody({ batchId, defaults, rows });
    setCommitting(true);
    const response = plan.body
      ? await commitUhpImport(plan.body)
      : { ok: true as const, data: emptyUhpImportResult(batchId) };
    if (!mountedRef.current) return;
    if (!response.ok) {
      // Rows stay, and a retry reuses the same batch id.
      setCommitError(response.error);
      setCommitting(false);
      return;
    }
    const outcome = applyUhpImportCommitResult(rows, response.data);
    const nameByKey = new Map(rows.map((row) => [row.clientKey, row.name.trim()]));
    const unchangedNames = outcome.notAttached.map((key) => nameByKey.get(key) ?? 'Contact');
    setNotAttached((current) => [...current, ...unchangedNames]);
    setRows(
      outcome.remaining.map((row) => ({
        ...row,
        conflict: outcome.conflictsByKey.get(row.clientKey) ?? null,
        // Conflict rows are re-checked so their options reflect what is on file now.
        checkState: 'pending',
      }))
    );
    setTotals((current) =>
      current ? addUhpImportCounts(current, outcome.counts) : outcome.counts
    );
    if (outcome.counts.created) setUndo({ status: 'idle' });
    if (outcome.counts.created || outcome.counts.updated) onImported();
    await attachScreenshots(outcome.uploads);
    if (mountedRef.current) setCommitting(false);
  }

  async function undoImport() {
    setUndo({ status: 'pending' });
    const response = await undoUhpImport(batchId);
    if (!mountedRef.current) return;
    if (!response.ok) {
      setUndo({ status: 'error', message: response.error });
      return;
    }
    setUndo({ status: 'done', message: uhpImportUndoMessage(response.data) });
    onImported();
  }

  function requestClose() {
    if (busy) return;
    if (hasUnconfirmed) setDiscardOpen(true);
    else onOpenChange(false);
  }

  const toImport = rows.filter((row) => row.choice !== 'skip').length;
  const hasProblem = rows.some((row) => uhpImportRowProblem(row) !== null);
  const blocked = !rows.length || extracting || checking || busy;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) requestClose();
      }}
    >
      <DialogContent
        data-testid="uhp-import-dialog"
        className="flex h-[100dvh] max-h-[100dvh] max-w-none flex-col gap-4 overflow-hidden p-4 sm:h-auto sm:max-h-[calc(100dvh-2rem)] sm:max-w-6xl sm:p-6"
        onPaste={handlePaste}
      >
        <DialogHeader className="pr-8">
          <DialogTitle>Import contacts</DialogTitle>
          <DialogDescription>
            Add up to {UHP_IMPORT_MAX_FILES} chat or profile screenshots, or paste one with Ctrl+V.
            Each becomes a contact you review here; nothing is saved until you confirm.
          </DialogDescription>
        </DialogHeader>

        <div className="-mx-1 flex-1 space-y-4 overflow-y-auto px-1">
          <div data-testid="uhp-import-dropzone">
            <FileDropZone
              compact
              multiple
              accept={ACCEPT}
              maxFiles={UHP_IMPORT_MAX_FILES}
              maxSizeMB={10}
              disabled={!canAddFiles}
              onFilesSelected={addFiles}
              label="Drop screenshots here or click to browse"
              hint="One contact per screenshot. You can also paste with Ctrl+V."
              formatHint={`PNG, JPG or WEBP, up to 10 MB each, ${UHP_IMPORT_MAX_FILES} per import`}
            />
          </div>

          <UhpImportFileList files={files} disabled={committing} onRetry={retryFile} />

          {totals && (
            <UhpImportResultPanel
              counts={totals}
              uploading={uploading}
              undo={undo}
              canUndo={totals.created > 0 && undo.status !== 'done'}
              onUndo={() => void undoImport()}
              notAttached={notAttached}
            />
          )}

          {rows.length > 0 && (
            <>
              <UhpImportDefaultsBar
                value={defaults}
                sourceOptions={sourceOptions}
                disabled={busy}
                onChange={setDefaults}
              />
              <UhpImportAlert message={checkError} />
              <UhpImportReviewGrid
                rows={rows}
                checking={checking}
                disabled={busy}
                onEdit={(clientKey: string, edit: UhpImportFieldEdit) =>
                  updateRow(clientKey, (row) => editUhpImportRow(row, edit))
                }
                onChoice={(clientKey: string, choice: UhpImportRowChoice) =>
                  updateRow(clientKey, (row) => chooseUhpImportAction(row, choice))
                }
                onTarget={(clientKey: string, targetClientId: string) =>
                  updateRow(clientKey, (row) => ({ ...row, targetClientId, conflict: null }))
                }
                onOpenClient={onOpenClient}
              />
            </>
          )}
        </div>

        <UhpImportAlert message={commitError} />

        <UhpImportFooter
          rowCount={rows.length}
          toImport={toImport}
          checking={checking}
          committing={committing}
          recheckDisabled={blocked}
          confirmDisabled={blocked || hasProblem}
          closeDisabled={busy}
          hasUnconfirmed={hasUnconfirmed}
          onRecheck={() => void runCheck(rows)}
          onClose={requestClose}
          onConfirm={() => void confirmImport()}
        />

        <ConfirmActionDialog
          open={discardOpen}
          onOpenChange={setDiscardOpen}
          title="Discard unconfirmed contacts?"
          description="The contacts you have not confirmed will be lost. Clients this import already saved stay saved."
          confirmLabel="Discard"
          cancelLabel="Keep reviewing"
          onConfirm={() => {
            setDiscardOpen(false);
            onOpenChange(false);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

export default UhpContactImportDialog;
