'use client';

import { UHP_IMPORT_DEFAULT_SOURCE } from '@/lib/uhp-import';
import {
  EMPTY_UHP_IMPORT_NOTES,
  UHP_IMPORT_CONCURRENCY,
  UHP_IMPORT_MAX_FILES,
  type UhpImportCheckBasis,
  type UhpImportCommitCounts,
  type UhpImportCommitOutcome,
  type UhpImportCommitResult,
  type UhpImportDefaults,
  type UhpImportMutation,
  type UhpImportResultNotes,
  type UhpImportSource,
  type UhpImportTrackerRefresh,
  addUhpImportCounts,
  applyUhpImportCheckToRow,
  applyUhpImportCommitResult,
  buildUhpImportCheckBody,
  buildUhpImportCommitBody,
  chooseUhpImportRowAction,
  chooseUhpImportRowTarget,
  collectUhpImportNotes,
  createConcurrencyLimiter,
  createUhpImportMutationLock,
  editUhpImportRow,
  isEmptyUhpExtraction,
  markUhpImportRowUnchecked,
  mergeUhpImportNotes,
  needsUhpImportCheck,
  rowsAfterUhpImportCommit,
  runWithConcurrency,
  setUhpImportEmailApproved,
  summarizeUhpImportAttention,
  uhpImportCheckBasis,
  uhpImportCheckChangedRows,
  uhpImportCommitFailureMessage,
  uhpImportEmailConfirmation,
  uhpImportFooterReason,
  uhpImportUndoMessage,
} from '@/lib/uhp-import-client';
import {
  extractUhpContact,
  imageFromClipboard,
  uploadUhpScreenshot,
  validateUhpScreenshot,
} from '@/lib/uhp-screenshots';
import {
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  FileDropZone,
  type FileDropZoneProps,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  useToast,
} from '@hr-portal/ui';
import {
  type ClipboardEvent,
  type MutableRefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { UhpImportDefaultsBar } from './import/UhpImportDefaultsBar';
import { UhpImportDiscardDialog } from './import/UhpImportDiscardDialog';
import { UhpImportEmailConfirmDialog } from './import/UhpImportEmailConfirmDialog';
import { UhpImportFileList } from './import/UhpImportFileList';
import { UhpImportAlert, UhpImportFooter } from './import/UhpImportFooter';
import { UhpImportResultPanel, type UhpImportUndoState } from './import/UhpImportResultPanel';
import { UhpImportReviewGrid, focusUhpImportField } from './import/UhpImportReviewGrid';
import { UhpImportSheetPanel } from './import/UhpImportSheetPanel';
import {
  checkUhpImportRows,
  commitUhpImport,
  emptyUhpImportResult,
  isUhpClientLive,
  undoUhpImport,
} from './import/requests';
import { newUhpImportRow } from './import/rows';
import type { UhpImportFile, UhpImportRow } from './import/types';
import { useClientDetailFocus } from './import/useClientDetailFocus';
import { useUhpImportSheet } from './import/useUhpImportSheet';

const ACCEPT = 'image/png,image/jpeg,image/webp';

const INITIAL_DEFAULTS: UhpImportDefaults = {
  status: 'Prospect',
  clientType: null,
  leadOwner: '',
  sourceName: UHP_IMPORT_DEFAULT_SOURCE,
  logInitialOutreach: true,
};

type QueuedFile = Pick<UhpImportFile, 'id' | 'order' | 'file'>;
type Rejection = Parameters<NonNullable<FileDropZoneProps['onFilesRejected']>>[0][number];
type UploadRef = { clientKey: string; clientId: string };

export type UhpContactImportDialogProps = {
  /** Closes the import without asking (nothing unconfirmed, or the user chose Discard). */
  onClose: () => void;
  /**
   * The page's `Dialog` root calls this for Escape, outside clicks and the X button, so the
   * session can ask before discarding unconfirmed rows.
   */
  closeRequestRef: MutableRefObject<(() => void) | null>;
  sourceOptions: ReadonlyArray<string>;
  /** Called after a commit or undo changes clients; the page reloads its list and metrics. */
  /** Reloads the tracker list and metrics; true once the latest reload has succeeded. */
  onImported: () => Promise<boolean>;
  /** Opens the page's existing client detail dialog. */
  onOpenClient: (clientId: string) => void;
};

type UploadWork = { clientId: string; file: File };

/**
 * Sorts rows an earlier attempt saved into ones to attach (live, or unknown: a failed attach
 * is reported with the others) and archived ones, which are named instead of attached.
 */
async function probeAlreadyImported(
  refs: ReadonlyArray<UploadRef>,
  rowByKey: ReadonlyMap<string, UhpImportRow>
): Promise<{ live: Array<UploadRef>; archived: Array<string> }> {
  const probes = await runWithConcurrency(refs, UHP_IMPORT_CONCURRENCY, async (ref) => ({
    ref,
    live: await isUhpClientLive(ref.clientId),
  }));
  const live: Array<UploadRef> = [];
  const archived: Array<string> = [];
  for (const probe of probes) {
    if (probe.status !== 'fulfilled') continue;
    if (probe.value.live === false) {
      archived.push(rowByKey.get(probe.value.ref.clientKey)?.name.trim() || 'Contact');
    } else {
      live.push(probe.value.ref);
    }
  }
  return { live, archived };
}

/** Pairs each saved client with the screenshot its row came from. */
function toUploadWork(
  targets: ReadonlyArray<UploadRef>,
  rowByKey: ReadonlyMap<string, UhpImportRow>,
  filesAtCommit: ReadonlyArray<UhpImportFile>
): Array<UploadWork> {
  const fileById = new Map(filesAtCommit.map((entry) => [entry.id, entry.file]));
  return targets.flatMap(({ clientKey, clientId }) => {
    const fileId = rowByKey.get(clientKey)?.fileId;
    const file = fileId ? fileById.get(fileId) : undefined;
    return file ? [{ clientId, file }] : [];
  });
}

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

const DESCRIPTIONS: Record<UhpImportSource, string> = {
  screenshot: `Add up to ${UHP_IMPORT_MAX_FILES} chat or profile screenshots, or paste one with Ctrl+V. Each becomes a contact you review here; nothing is saved until you confirm.`,
  spreadsheet:
    'Add one CSV file with a header row (in Excel or Google Sheets, save or download the sheet as CSV). Each row becomes a contact you review here; nothing is saved until you confirm.',
};

function isUhpImportSource(value: string): value is UhpImportSource {
  return value === 'screenshot' || value === 'spreadsheet';
}

/**
 * Bulk import session (plan §12, §13): the content of the page's import `Dialog`, mounted
 * fresh on every open, so each open gets a new batch id and closing revokes every thumbnail
 * URL. One source per session: the tabs lock once there is any file, row or result. Review
 * state stays in memory: nothing is written to localStorage or sessionStorage, and nothing is
 * saved until Confirm. Commit and undo are server-confirmed and never overlap.
 */
export function UhpContactImportDialog({
  onClose,
  closeRequestRef,
  sourceOptions,
  onImported,
  onOpenClient,
}: UhpContactImportDialogProps) {
  const { addToast } = useToast();
  const [batchId] = useState(() => crypto.randomUUID());
  const [runLimited] = useState(() => createConcurrencyLimiter(UHP_IMPORT_CONCURRENCY));
  const [lock] = useState(createUhpImportMutationLock);
  const [mutation, setMutation] = useState<UhpImportMutation | null>(null);
  const [files, setFiles] = useState<Array<UhpImportFile>>([]);
  const [rows, setRows] = useState<Array<UhpImportRow>>([]);
  const [defaults, setDefaults] = useState<UhpImportDefaults>(INITIAL_DEFAULTS);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [totals, setTotals] = useState<UhpImportCommitCounts | null>(null);
  /** Bumped per confirmed commit, so the result panel brings itself into view. */
  const [resultRevision, setResultRevision] = useState(0);
  const [notes, setNotes] = useState<UhpImportResultNotes>(EMPTY_UHP_IMPORT_NOTES);
  const [undo, setUndo] = useState<UhpImportUndoState>({ status: 'idle' });
  const [undoable, setUndoable] = useState(false);
  const [discard, setDiscard] = useState<{ returnFocusTo: HTMLElement | null } | null>(null);
  // Soft validation: Confirm with flagged emails asks once before saving.
  // Set while Confirm waits for a check it started itself (see `checkThenConfirm`).
  const [confirmAfterCheck, setConfirmAfterCheck] = useState(false);
  const confirmBasisRef = useRef<UhpImportCheckBasis | null>(null);
  const confirmFocusRef = useRef<HTMLElement | null>(null);
  const [emailPrompt, setEmailPrompt] = useState<{ returnFocusTo: HTMLElement | null } | null>(
    null
  );
  const [source, setSource] = useState<UhpImportSource>('screenshot');
  // Sticky for the session: once a commit's outcome was unknown (network failure, 5xx), it may
  // have saved rows, so later results never claim that nothing was saved (plan §13.4, 1).
  const [mayHaveSaved, setMayHaveSaved] = useState(false);
  const [trackerRefresh, setTrackerRefresh] = useState<UhpImportTrackerRefresh>('idle');

  const mountedRef = useRef(true);
  const previewUrlsRef = useRef(new Map<string, string>());
  const nextOrderRef = useRef(0);
  // Set while the page may be showing stale clients after an unknown outcome; cleared by
  // onImported. A session that ends while it is set refreshes the page on the way out.
  const refreshOwedRef = useRef(false);
  /** Numbers each tracker refresh; only the latest one may settle what the dialog claims. */
  const refreshSeqRef = useRef(0);
  const onImportedRef = useRef(onImported);
  onImportedRef.current = onImported;

  const sheet = useUhpImportSheet({ mountedRef, onRows: setRows });
  const detailFocus = useClientDetailFocus(onOpenClient);

  // Every object URL made for a thumbnail is revoked when the session ends.
  useEffect(() => {
    mountedRef.current = true;
    const urls = previewUrlsRef.current;
    return () => {
      mountedRef.current = false;
      for (const url of urls.values()) URL.revokeObjectURL(url);
      urls.clear();
      if (refreshOwedRef.current) void onImportedRef.current();
    };
  }, []);

  /**
   * Reloads the tracker list and metrics (plan §13.8). The page applies only its latest
   * response, and here only the latest refresh settles the claim: an older one that ends later
   * is ignored. The refresh stays owed until the latest one succeeds after a confirmed answer;
   * after an unknown outcome it stays owed anyway, so closing the session refreshes once more.
   */
  async function refreshTracker(stillOwed: boolean) {
    refreshSeqRef.current += 1;
    const id = refreshSeqRef.current;
    refreshOwedRef.current = true;
    setTrackerRefresh('pending');
    const ok = await onImportedRef.current();
    if (!mountedRef.current || id !== refreshSeqRef.current) return;
    if (ok && !stillOwed) refreshOwedRef.current = false;
    setTrackerRefresh(ok ? 'done' : 'failed');
  }

  /** A confirmed write: the page reloads its list and metrics. */
  function notifyImported() {
    void refreshTracker(false);
  }

  /** A mutation's outcome is unknown: rows may have been saved or removed. */
  function recordUncertain(kind: 'commit' | 'undo') {
    void refreshTracker(true);
    if (kind === 'commit') setMayHaveSaved(true);
  }

  const extracting = files.some((file) => file.status === 'queued' || file.status === 'reading');
  const committing = mutation === 'commit';
  const busy = mutation !== null;
  const hasUnconfirmed = rows.length > 0 || extracting || sheet.reading;
  // Only accepted input locks the source (plan §13.7, rule 8): queued, reading, read, empty or
  // failed screenshots, a spreadsheet being read or read, rows, or a result. Files refused by
  // the drop zone, the browser checks or the server do not.
  const acceptedFiles = files.some((file) => file.status !== 'rejected');
  const sourceLocked = acceptedFiles || rows.length > 0 || totals !== null || sheet.accepted;
  const acceptedCount = files.filter((file) => file.status !== 'rejected').length;
  // A prompt over the grid is modal: while one is open, nothing may add files by paste or drop.
  const promptOpen = emailPrompt !== null || discard !== null;
  const canAddFiles = acceptedCount < UHP_IMPORT_MAX_FILES && !committing && !promptOpen;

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

  function requestClose() {
    if (lock.current()) return;
    if (!hasUnconfirmed) {
      onClose();
      return;
    }
    const focused = document.activeElement;
    setDiscard({ returnFocusTo: focused instanceof HTMLElement ? focused : null });
  }

  // The page's Dialog root routes every close request here; re-registered each render so
  // it always sees the current rows and lock.
  useEffect(() => {
    closeRequestRef.current = requestClose;
  });
  useEffect(
    () => () => {
      closeRequestRef.current = null;
    },
    [closeRequestRef]
  );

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
    let contact: Awaited<ReturnType<typeof extractUhpContact>>;
    try {
      contact = await extractUhpContact(entry.file);
    } catch (error) {
      // Every server or network failure can be retried: a 400 may be a staging failure, not
      // the file (plan §13.8). Known file problems are refused earlier, in the browser. The
      // most specific text is shown: staging's own (its 429 "try again in N minutes"), the
      // route's, or the generic fallback.
      const message = error instanceof Error ? error.message : 'Could not read the screenshot.';
      if (mountedRef.current) updateFile(entry.id, { status: 'failed', message });
      return;
    }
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

  /** Files the drop zone refused (size, type, count) are listed with its reason. */
  function addRejectedFiles(rejections: ReadonlyArray<Rejection>) {
    const added = rejections.map(
      ({ file, reason }): UhpImportFile => ({
        id: crypto.randomUUID(),
        order: nextOrderRef.current++,
        file,
        status: 'rejected',
        message: reason,
      })
    );
    setFiles((current) => [...current, ...added]);
  }

  function retryFile(fileId: string) {
    const entry = files.find((file) => file.id === fileId && file.status === 'failed');
    if (!entry) return;
    updateFile(fileId, { status: 'queued', message: null });
    queueExtraction(entry);
  }

  function handlePaste(event: ClipboardEvent<HTMLDivElement>) {
    // Screenshots only: a spreadsheet session never takes images (one source per batch).
    if (source !== 'screenshot' || promptOpen) return;
    const file = imageFromClipboard(event);
    if (!file) return;
    event.preventDefault();
    if (canAddFiles) addFiles([file]);
  }

  const runCheck = useCallback(async (snapshot: ReadonlyArray<UhpImportRow>) => {
    const versions = new Map(snapshot.map((row) => [row.clientKey, row.version]));
    const markUnchecked = () =>
      setRows((current) =>
        current.map((row) => markUhpImportRowUnchecked(row, versions.get(row.clientKey)))
      );
    const body = buildUhpImportCheckBody(snapshot);
    setCheckError(null);
    if (!body) {
      // Only nameless rows: nothing the server can check yet.
      markUnchecked();
      return false;
    }
    setChecking(true);
    const response = await checkUhpImportRows(body);
    if (!mountedRef.current) return false;
    setChecking(false);
    if (!response.ok) {
      setCheckError(response.error);
      markUnchecked();
      return false;
    }
    const results = new Map(response.data.map((result) => [result.clientKey, result]));
    // Answers for a row edited since the request went out are ignored.
    setRows((current) =>
      current.map((row) =>
        applyUhpImportCheckToRow(row, versions.get(row.clientKey), results.get(row.clientKey))
      )
    );
    return true;
  }, []);

  // Check duplicates when an extraction wave settles, and after a commit leaves conflicts.
  useEffect(() => {
    if (extracting || checking || committing) return;
    if (rows.some((row) => row.checkState === 'pending')) void runCheck(rows);
  }, [extracting, checking, committing, rows, runCheck]);

  async function uploadScreenshots(work: ReadonlyArray<UploadWork>) {
    if (!work.length) return;
    setUploading(true);
    const settled = await runWithConcurrency(work, UHP_IMPORT_CONCURRENCY, ({ clientId, file }) =>
      uploadUhpScreenshot(clientId, file)
    );
    if (!mountedRef.current) return;
    setUploading(false);
    const failed = settled.filter((result) => result.status === 'rejected').length;
    if (!failed) return;
    addToast({
      variant: 'warning',
      title: `${failed} screenshot${failed === 1 ? '' : 's'} could not be attached`,
      description: 'The clients were saved. Add the screenshots from each client if needed.',
    });
  }

  /**
   * Attaches screenshots after a commit. Rows an earlier attempt saved are attached only if
   * their client is still live; archived ones are reported instead.
   */
  async function attachScreenshots(
    outcome: UhpImportCommitOutcome<UhpImportRow>,
    rowsAtCommit: ReadonlyArray<UhpImportRow>,
    filesAtCommit: ReadonlyArray<UhpImportFile>
  ): Promise<{ archived: Array<string>; liveAlreadyImported: number }> {
    const rowByKey = new Map(rowsAtCommit.map((row) => [row.clientKey, row]));
    const { live, archived } = await probeAlreadyImported(outcome.alreadyImported, rowByKey);
    await uploadScreenshots(toUploadWork([...outcome.uploads, ...live], rowByKey, filesAtCommit));
    return { archived, liveAlreadyImported: outcome.alreadyImported.length - archived.length };
  }

  /** Applies a confirmed commit to the grid, totals and notes. */
  function recordCommit(
    rowsAtCommit: ReadonlyArray<UhpImportRow>,
    result: UhpImportCommitResult,
    afterUncertainAttempt: boolean
  ): UhpImportCommitOutcome<UhpImportRow> {
    const outcome = applyUhpImportCommitResult(rowsAtCommit, result);
    // Applied to the rows as they are now: only the submitted ones change, so a row added while
    // the request was in flight is kept as it is.
    setRows((current) => rowsAfterUhpImportCommit(current, rowsAtCommit, outcome));
    setResultRevision((current) => current + 1);
    setTotals((current) =>
      current ? addUhpImportCounts(current, outcome.counts) : outcome.counts
    );
    setNotes((current) =>
      mergeUhpImportNotes(
        current,
        collectUhpImportNotes(rowsAtCommit, result, {
          logInitialOutreach: defaults.logInitialOutreach,
          afterUncertainAttempt,
        })
      )
    );
    return outcome;
  }

  /**
   * Rows an earlier attempt saved are in the batch too: refresh for them. After an unknown
   * outcome, any confirmed answer refreshes: "unchanged" rows may be ones that attempt filled.
   */
  function refreshAfterCommit({ created, updated, alreadyImported }: UhpImportCommitCounts) {
    const wrote = created + updated + alreadyImported > 0;
    if (wrote || mayHaveSaved || refreshOwedRef.current) notifyImported();
  }

  /** Server-confirmed: the grid, list and metrics change only after the server answers. */
  async function runCommit() {
    const rowsAtCommit = rows;
    const filesAtCommit = files;
    const plan = buildUhpImportCommitBody({
      batchId,
      importSource: source,
      defaults,
      rows: rowsAtCommit,
    });
    const response = plan.body
      ? await commitUhpImport(plan.body)
      : { ok: true as const, data: emptyUhpImportResult(batchId) };
    if (!mountedRef.current) return;
    if (!response.ok) {
      // Rows stay, and a retry reuses the same batch id.
      if (response.uncertain) recordUncertain('commit');
      setCommitError(
        uhpImportCommitFailureMessage(response.error, {
          uncertain: response.uncertain,
          mayHaveSaved,
        })
      );
      return;
    }
    const outcome = recordCommit(rowsAtCommit, response.data, mayHaveSaved);
    refreshAfterCommit(outcome.counts);
    const { created, alreadyImported } = outcome.counts;
    if (source === 'spreadsheet') {
      // No screenshots: no attachment uploads and no liveness probes (plan §13.3).
      recordAttach(created, { archived: [], liveAlreadyImported: alreadyImported });
      return;
    }
    const attached = await attachScreenshots(outcome, rowsAtCommit, filesAtCommit);
    if (mountedRef.current) recordAttach(created, attached);
  }

  /** Names archived clients, and allows Undo when this batch now holds clients. */
  function recordAttach(
    created: number,
    attached: { archived: Array<string>; liveAlreadyImported: number }
  ) {
    if (attached.archived.length) {
      setNotes((current) => mergeUhpImportNotes(current, { archived: attached.archived }));
    }
    if (created === 0 && attached.liveAlreadyImported === 0) return;
    setUndoable(true);
    setUndo({ status: 'idle' });
  }

  // Confirm (with its screenshot attach) and Undo share one lock, so they never overlap.
  async function confirmImport() {
    // Never saves a row on a stale check; Confirm and the prompt re-check first.
    if (needsCheck || !lock.acquire('commit')) return;
    setMutation('commit');
    setCommitError(null);
    try {
      await runCommit();
    } finally {
      lock.release('commit');
      if (mountedRef.current) setMutation(null);
    }
  }

  async function undoImport() {
    if (!lock.acquire('undo')) return;
    setMutation('undo');
    try {
      const response = await undoUhpImport(batchId);
      if (!mountedRef.current) return;
      if (!response.ok) {
        // 409 carries "The undo window has passed".
        if (response.uncertain) recordUncertain('undo');
        setUndo(
          response.uncertain
            ? { status: 'uncertain' }
            : { status: 'error', message: response.error }
        );
        return;
      }
      setUndo({ status: 'done', message: uhpImportUndoMessage(response.data) });
      setUndoable(false);
      notifyImported();
    } finally {
      lock.release('undo');
      if (mountedRef.current) setMutation(null);
    }
  }

  const held = rows.filter((row) => row.decisionNeeded !== null).length;
  const toImport = rows.filter((row) => row.choice !== 'skip' && !row.decisionNeeded).length;
  // Blocking problems disable Confirm; flagged emails only warn (soft validation).
  const attention = summarizeUhpImportAttention(rows);
  const hasProblem = attention.problems > 0;
  const blocked = !rows.length || extracting || checking || busy;

  // The same rule the Confirm button follows, checked again when the prompt's Import is pressed.
  const canConfirm = !(blocked || hasProblem);

  // A row whose check is out of date (Keep toggled or an email edited since) must not be saved
  // on its old answer.
  const needsCheck = rows.some(needsUhpImportCheck);

  /** Asks about flagged emails once, or saves. Only called with every check current. */
  function continueConfirm(returnFocusTo: HTMLElement | null) {
    if (attention.emailsToCheck === 0) {
      void confirmImport();
      return;
    }
    setEmailPrompt({ returnFocusTo });
  }

  /**
   * Re-runs the check, then goes on only if it changed nothing the user was about to confirm.
   * Otherwise the rows follow the usual choose-again flow and Confirm stays with the user.
   */
  async function checkThenConfirm() {
    confirmBasisRef.current = uhpImportCheckBasis(rows);
    if (await runCheck(rows)) setConfirmAfterCheck(true);
    else confirmBasisRef.current = null;
  }

  function requestConfirm() {
    if (!canConfirm) return;
    const focused = document.activeElement;
    confirmFocusRef.current = focused instanceof HTMLElement ? focused : null;
    if (needsCheck) void checkThenConfirm();
    else continueConfirm(confirmFocusRef.current);
  }

  // Runs on the render that has the check's answers; every condition is judged again there.
  useEffect(() => {
    if (!confirmAfterCheck || checking) return;
    setConfirmAfterCheck(false);
    const basis = confirmBasisRef.current;
    confirmBasisRef.current = null;
    if (!basis || !canConfirm || needsCheck || uhpImportCheckChangedRows(basis, rows)) return;
    continueConfirm(confirmFocusRef.current);
  });

  return (
    <DialogContent
      data-testid="uhp-import-dialog"
      className="flex h-[100dvh] max-h-[100dvh] max-w-none flex-col gap-4 overflow-hidden p-4 sm:h-auto sm:max-h-[calc(100dvh-2rem)] sm:max-w-6xl sm:p-6"
      onPaste={handlePaste}
    >
      <DialogHeader className="pr-8">
        <DialogTitle>Import contacts</DialogTitle>
        <DialogDescription>{DESCRIPTIONS[source]}</DialogDescription>
      </DialogHeader>
      {detailFocus.anchor}

      <div className="-mx-1 flex-1 space-y-4 overflow-y-auto px-1" data-uhp-import-body="">
        <Tabs
          value={source}
          onValueChange={(next) => {
            if (!sourceLocked && isUhpImportSource(next)) setSource(next);
          }}
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <TabsList aria-label="Import from" data-testid="uhp-import-source">
              <TabsTrigger value="screenshot" disabled={sourceLocked}>
                Screenshots
              </TabsTrigger>
              <TabsTrigger value="spreadsheet" disabled={sourceLocked}>
                Spreadsheet
              </TabsTrigger>
            </TabsList>
            {sourceLocked && (
              <p className="text-xs text-muted-foreground">
                To import from the other source, close and open the import again.
              </p>
            )}
          </div>
          <TabsContent value="screenshot" className="space-y-4">
            <div data-testid="uhp-import-dropzone">
              <FileDropZone
                compact
                multiple
                accept={ACCEPT}
                maxFiles={UHP_IMPORT_MAX_FILES}
                maxSizeMB={10}
                disabled={!canAddFiles}
                onFilesSelected={addFiles}
                onFilesRejected={addRejectedFiles}
                label="Drop screenshots here or click to browse"
                hint="One contact per screenshot. You can also paste with Ctrl+V."
                formatHint={`PNG, JPG or WEBP, up to 10 MB each, ${UHP_IMPORT_MAX_FILES} per import`}
              />
            </div>
            <UhpImportFileList files={files} disabled={committing} onRetry={retryFile} />
          </TabsContent>
          <TabsContent value="spreadsheet">
            <UhpImportSheetPanel
              state={sheet.state}
              disabled={busy || rows.length > 0 || totals !== null}
              onFile={sheet.readFile}
              onRejected={sheet.reject}
            />
          </TabsContent>
        </Tabs>

        {totals && (
          <UhpImportResultPanel
            counts={totals}
            revision={resultRevision}
            notes={notes}
            uploading={uploading}
            undo={undo}
            undoing={mutation === 'undo'}
            canUndo={undoable}
            mutationBusy={busy}
            mayHaveSaved={mayHaveSaved}
            screenshots={source === 'screenshot'}
            trackerRefresh={trackerRefresh}
            onUndo={() => void undoImport()}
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
              onEdit={(clientKey, edit) =>
                updateRow(clientKey, (row) => editUhpImportRow(row, edit))
              }
              onEmailApproval={(clientKey, approved) =>
                updateRow(clientKey, (row) => setUhpImportEmailApproved(row, approved))
              }
              onChoice={(clientKey, choice) =>
                updateRow(clientKey, (row) => chooseUhpImportRowAction(row, choice))
              }
              onTarget={(clientKey, targetClientId) =>
                updateRow(clientKey, (row) => chooseUhpImportRowTarget(row, targetClientId))
              }
              onOpenClient={detailFocus.openClient}
            />
          </>
        )}
      </div>

      <UhpImportAlert message={commitError} />

      <UhpImportFooter
        rowCount={rows.length}
        toImport={toImport}
        held={held}
        checking={checking}
        committing={committing}
        recheckDisabled={blocked}
        confirmDisabled={!canConfirm}
        closeDisabled={busy}
        hasUnconfirmed={hasUnconfirmed}
        reason={uhpImportFooterReason(attention)}
        onShowReason={(reason) => focusUhpImportField(reason.clientKey, reason.field)}
        onRecheck={() => void runCheck(rows)}
        onClose={requestClose}
        onConfirm={requestConfirm}
      />

      <UhpImportEmailConfirmDialog
        open={emailPrompt !== null}
        returnFocusTo={emailPrompt?.returnFocusTo ?? null}
        summary={uhpImportEmailConfirmation(attention)}
        onCancel={() => setEmailPrompt(null)}
        onImport={() => {
          setEmailPrompt(null);
          // Eligibility is judged again now; a second activation is refused by the lock.
          if (!canConfirm) return;
          if (needsCheck) void checkThenConfirm();
          else void confirmImport();
        }}
      />

      <UhpImportDiscardDialog
        open={discard !== null}
        returnFocusTo={discard?.returnFocusTo ?? null}
        onKeepReviewing={() => setDiscard(null)}
        onDiscard={onClose}
      />
    </DialogContent>
  );
}

export default UhpContactImportDialog;
