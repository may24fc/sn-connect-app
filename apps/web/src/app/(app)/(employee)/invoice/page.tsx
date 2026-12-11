'use client';

import { ServerPagination } from '@/components/data-display/ServerPagination';
import { SortableTableHead } from '@/components/data-display/SortableTableHead';
import { useAuth } from '@/contexts/AuthContext';
import { useUploadDocument } from '@/hooks/useDocuments';
import type { InvoiceRecord } from '@/hooks/useInvoices';
import {
  useCreateInvoice,
  useDeleteInvoice,
  useInvoices,
  useSubmitInvoice,
  useUpdateInvoice,
} from '@/hooks/useInvoices';
import { useTableSort } from '@/hooks/useTableSort';
import { formatFinanceDate, formatFinanceDateRange } from '@/lib/format';
import { invalidateAndWait } from '@/lib/mutation-helpers';
import {
  buildPayoutScheduleTag,
  formatPayoutScheduleLabel,
  getPayoutScheduleOptions,
  parsePayoutScheduleTag,
} from '@/lib/payroll/payoutSchedule';
import { queryKeys } from '@/lib/query-keys';
import { cn } from '@/lib/utils';
import {
  Button,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  FileDropZone,
  HelpLink,
  InvoiceStatusBadge,
  PageEyebrow,
  PageTitle,
  RowActionsTrigger,
  SectionTooltip,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Separator,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
  useToast,
} from '@hr-portal/ui';
import type { InvoiceStatus } from '@hr-portal/ui';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Loader2,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useEffect, useMemo, useState } from 'react';

const MASKED_AMOUNT = '••••••';

const CURRENCY_LOCALES: Record<string, string> = {
  PHP: 'en-PH',
  USD: 'en-US',
  EUR: 'de-DE',
  AUD: 'en-AU',
  GBP: 'en-GB',
  SGD: 'en-SG',
  JPY: 'ja-JP',
};

const formatCurrency = (value: number, currencyCode = 'PHP') =>
  new Intl.NumberFormat(CURRENCY_LOCALES[currencyCode] || 'en-US', {
    style: 'currency',
    currency: currencyCode,
    minimumFractionDigits: currencyCode === 'JPY' ? 0 : 2,
    maximumFractionDigits: currencyCode === 'JPY' ? 0 : 2,
  }).format(value || 0);

function extractUserNotes(notes: string | null | undefined): string {
  if (!(typeof notes === 'string' && notes.trim().length > 0)) {
    return '';
  }

  return notes
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith('PAYOUT_SCHEDULE:') &&
        !line.startsWith('Payout Schedule:') &&
        !line.startsWith('Invoice file uploaded:')
    )
    .join('\n')
    .trim();
}

function extractInvoiceFileNote(notes: string | null | undefined): string {
  return (
    notes
      ?.split('\n')
      .map((line) => line.trim())
      .find((line) => line.startsWith('Invoice file uploaded:')) ?? ''
  );
}

/* ------------------------------------------------------------------ */
/*  Detail row used in both the View and Confirm dialogs               */
/* ------------------------------------------------------------------ */
function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-4 py-1.5">
      <span className="text-sm text-muted-foreground shrink-0">{label}</span>
      <span className="text-sm font-medium text-right">{value}</span>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Invoice Detail Dialog (shown on row click or "View" button)        */
/* ------------------------------------------------------------------ */
function InvoiceDetailDialog({
  invoice,
  open,
  onOpenChange,
  showAmounts,
}: {
  invoice: InvoiceRecord | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  showAmounts: boolean;
}) {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewMimeType, setPreviewMimeType] = useState<string>('');
  const [previewLoading, setPreviewLoading] = useState(false);

  useEffect(() => {
    if (!open || !invoice?.document_id) {
      setPreviewUrl(null);
      setPreviewMimeType('');
      return;
    }

    setPreviewLoading(true);
    setPreviewUrl(null);

    fetch(`/api/invoices/${invoice.id}/document`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { url?: string; mimeType?: string } | null) => {
        if (data?.url) {
          setPreviewUrl(data.url);
          setPreviewMimeType(data.mimeType ?? '');
        }
      })
      .catch(() => {})
      .finally(() => setPreviewLoading(false));
  }, [open, invoice?.id, invoice?.document_id]);

  if (!invoice) return null;

  const sourceCurrency = invoice.source_currency || 'PHP';
  const targetCurrency = invoice.target_currency || 'PHP';
  const amount = (v: number, currencyCode = sourceCurrency) =>
    showAmounts ? formatCurrency(v, currencyCode) : MASKED_AMOUNT;

  const timelineSteps = [
    { label: 'Created', date: invoice.created_at, done: true },
    { label: 'Submitted', date: invoice.submitted_at, done: !!invoice.submitted_at },
    { label: 'Approved', date: invoice.approved_at, done: !!invoice.approved_at },
    ...(invoice.paid_at ? [{ label: 'Paid', date: invoice.paid_at, done: true }] : []),
  ];

  const handleDownloadPDF = () => {
    window.print();
  };

  const userNotes = extractUserNotes(invoice.notes);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg flex flex-col max-h-[90vh] p-0 gap-0 overflow-hidden [&>button:last-child]:!text-white [&>button:last-child]:!bg-zinc-700/60">
        {/* Accessibility tokens — visually hidden */}
        <DialogTitle className="sr-only">Invoice Details — {invoice.invoice_number}</DialogTitle>
        <DialogDescription className="sr-only">
          Details for invoice {invoice.invoice_number}
        </DialogDescription>

        {/* ── Dark Header ── */}
        <div className="bg-zinc-900 px-6 pt-5 pb-5 pr-14">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[10px] font-semibold text-zinc-400 tracking-wide mb-1.5">Amount</p>
              <p className="text-3xl font-bold text-white tabular-nums leading-tight">
                {amount(Number(invoice.net_amount || 0))}
              </p>
              <p className="mt-2 text-sm text-zinc-400 tracking-tight">{invoice.invoice_number}</p>
            </div>
            <span className="shrink-0 mt-0.5">
              <InvoiceStatusBadge status={invoice.status as InvoiceStatus} />
            </span>
          </div>
          <p className="mt-3 text-xs text-zinc-500">
            Period: {formatFinanceDateRange(invoice.period_start, invoice.period_end)}
          </p>
        </div>

        {/* ── Body ── */}
        <div className="px-6 py-5 space-y-5 overflow-y-auto flex-1">
          {/* Financial Summary Card */}
          <div className="rounded-lg bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700 px-4 py-3 space-y-2">
            <p className="text-[10px] font-bold text-zinc-400 tracking-wide mb-1">Amount Summary</p>
            {invoice.hourly_rate && invoice.hours_worked && (
              <>
                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">Hourly Rate</span>
                  <span className="text-sm font-medium tabular-nums">
                    {amount(Number(invoice.hourly_rate), sourceCurrency)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">Hours Worked</span>
                  <span className="text-sm font-medium tabular-nums">
                    {showAmounts ? invoice.hours_worked : MASKED_AMOUNT}
                  </span>
                </div>
                <div className="border-t border-zinc-200 dark:border-zinc-700 pt-2" />
              </>
            )}
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold">Amount</span>
              <span className="text-sm font-bold tabular-nums text-slate-700 dark:text-zinc-400">
                {amount(Number(invoice.net_amount || 0), sourceCurrency)}
              </span>
            </div>
            {invoice.converted_amount && sourceCurrency !== targetCurrency && (
              <div className="flex items-center justify-between">
                <span className="text-sm text-muted-foreground">Converted Amount</span>
                <span className="text-sm font-medium tabular-nums">
                  {amount(Number(invoice.converted_amount || 0), targetCurrency)}
                </span>
              </div>
            )}
          </div>

          {/* Notes */}
          {userNotes && (
            <div className="rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700/40 px-4 py-3">
              <p className="text-[10px] font-bold text-amber-600 dark:text-amber-400 tracking-wide mb-1">
                Notes
              </p>
              <p className="text-sm text-foreground">{userNotes}</p>
            </div>
          )}

          {/* Timeline */}
          <div>
            <p className="text-[10px] font-bold text-zinc-400 tracking-wide mb-3">Timeline</p>
            <div className="relative">
              {timelineSteps.map((step, index) => (
                <div key={step.label} className="flex gap-3">
                  {/* Dot + vertical line column */}
                  <div className="relative flex flex-col items-center">
                    <div
                      className={cn(
                        'relative z-10 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full',
                        step.done ? 'bg-emerald-500 text-white' : 'bg-zinc-200 dark:bg-zinc-700'
                      )}
                    >
                      {step.done ? (
                        <CheckCircle2 className="h-3 w-3" />
                      ) : (
                        <div className="h-1.5 w-1.5 rounded-full bg-zinc-400" />
                      )}
                    </div>
                    {index < timelineSteps.length - 1 && (
                      <div
                        className={cn(
                          'w-px flex-1 mt-1 min-h-[1.5rem]',
                          step.done ? 'bg-emerald-400' : 'bg-zinc-200 dark:bg-zinc-700'
                        )}
                      />
                    )}
                  </div>
                  {/* Step text */}
                  <div
                    className={cn('min-w-0', index < timelineSteps.length - 1 ? 'pb-4' : 'pb-0')}
                  >
                    <p
                      className={cn(
                        'text-sm font-medium leading-tight',
                        step.done ? 'text-foreground' : 'text-muted-foreground'
                      )}
                    >
                      {step.label}
                    </p>
                    <p className="text-xs text-muted-foreground tabular-nums mt-0.5">
                      {step.date ? formatFinanceDate(step.date) : '\u2014'}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </div>
          {/* Document Preview */}
          {invoice.document_id && (
            <div>
              <p className="text-[10px] font-bold text-zinc-400 tracking-wide mb-2">
                Invoice Document
              </p>
              {previewLoading && (
                <div className="flex items-center justify-center h-40 rounded-lg bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700">
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                </div>
              )}
              {!previewLoading && previewUrl && previewMimeType.startsWith('image/') && (
                <div className="rounded-lg overflow-hidden border border-zinc-200 dark:border-zinc-700">
                  <img
                    src={previewUrl}
                    alt="Invoice document"
                    className="w-full object-contain max-h-64"
                  />
                </div>
              )}
              {!previewLoading && previewUrl && !previewMimeType.startsWith('image/') && (
                <div className="rounded-lg overflow-hidden border border-zinc-200 dark:border-zinc-700 h-64">
                  <iframe
                    src={previewUrl}
                    className="w-full h-full"
                    title="Invoice document preview"
                  />
                </div>
              )}
              {!previewLoading && previewUrl && (
                <a
                  href={previewUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-1.5 inline-flex items-center gap-1 text-xs text-indigo-600 dark:text-indigo-400 hover:underline"
                >
                  <ExternalLink className="h-3 w-3" />
                  Open in new tab
                </a>
              )}
            </div>
          )}
        </div>

        {/* ── Footer ── */}
        <div className="flex items-center justify-between gap-2 px-6 py-4 border-t border-border">
          <Button
            variant="ghost"
            size="sm"
            className="gap-1.5 text-muted-foreground"
            onClick={handleDownloadPDF}
          >
            <Download className="h-4 w-4" />
            Download PDF
          </Button>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            <X className="h-4 w-4" />
            Close
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/*  Submit Confirmation Dialog                                         */
/* ------------------------------------------------------------------ */
function SubmitConfirmDialog({
  invoice,
  open,
  onOpenChange,
  onConfirm,
  isPending,
  showAmounts,
}: {
  invoice: InvoiceRecord | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  isPending: boolean;
  showAmounts: boolean;
}) {
  if (!invoice) return null;

  const sourceCurrency = invoice.source_currency || 'PHP';
  const targetCurrency = invoice.target_currency || 'PHP';
  const amount = (v: number, currencyCode = sourceCurrency) =>
    showAmounts ? formatCurrency(v, currencyCode) : MASKED_AMOUNT;
  const userNotes = extractUserNotes(invoice.notes);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Confirm Submission</DialogTitle>
          <DialogDescription>
            Please review the invoice details before submitting. This action cannot be undone.
          </DialogDescription>
        </DialogHeader>

        <div className="rounded-lg border border-border bg-muted/30 p-4 space-y-1">
          <DetailRow label="Invoice #" value={invoice.invoice_number} />
          <Separator className="my-2" />
          <DetailRow
            label="Period"
            value={formatFinanceDateRange(invoice.period_start, invoice.period_end)}
          />
          <DetailRow
            label="Amount"
            value={amount(Number(invoice.net_amount || 0), sourceCurrency)}
          />
          {invoice.converted_amount && sourceCurrency !== targetCurrency && (
            <DetailRow
              label="Converted Amount"
              value={amount(Number(invoice.converted_amount || 0), targetCurrency)}
            />
          )}
          {userNotes && <DetailRow label="Notes" value={userNotes} />}
        </div>

        <DialogFooter className="gap-2 sm:gap-0">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={onConfirm} disabled={isPending}>
            {isPending ? 'Submitting...' : 'Confirm & Submit'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/*  Main Page                                                          */
/* ------------------------------------------------------------------ */
const PAGE_SIZE = 25;

export default function InvoicePage() {
  const { addToast } = useToast();
  const { user } = useAuth();
  const queryClient = useQueryClient();

  // Amount visibility toggle
  const [showAmounts, setShowAmounts] = useState(true);

  // Create invoice dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedInvoiceFiles, setSelectedInvoiceFiles] = useState<File[]>([]);
  const [selectedPayoutSchedule, setSelectedPayoutSchedule] = useState<string>('');
  const [createNotes, setCreateNotes] = useState('');

  // Detail / View dialog
  const [detailInvoice, setDetailInvoice] = useState<InvoiceRecord | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);

  // Submit confirmation dialog
  const [confirmInvoice, setConfirmInvoice] = useState<InvoiceRecord | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);

  // Edit / delete draft dialogs
  const [editingInvoice, setEditingInvoice] = useState<InvoiceRecord | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [editPayoutSchedule, setEditPayoutSchedule] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [invoicePendingDelete, setInvoicePendingDelete] = useState<InvoiceRecord | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const [page, setPage] = useState(1);
  const { data, isLoading, isFetching, error } = useInvoices({
    page,
    pageSize: PAGE_SIZE,
    selfOnly: true,
  });
  const createInvoice = useCreateInvoice();
  const uploadDocument = useUploadDocument();
  const submitInvoice = useSubmitInvoice();
  const updateInvoice = useUpdateInvoice(editingInvoice?.id ?? '');
  const deleteInvoice = useDeleteInvoice();

  const invoices = data?.data || [];

  const invoiceStatusOrder: Record<string, number> = {
    draft: 0,
    submitted: 1,
    rejected: 2,
    approved: 3,
    paid: 4,
  };

  const { sortColumn, sortDirection, handleSort, sortItems } = useTableSort({
    initialColumn: 'created_at',
    initialDirection: 'desc',
  });

  const sortedInvoices = sortItems(invoices, {
    invoice_number: (i) => i.invoice_number,
    payout_schedule: (i) => {
      const parsed = parsePayoutScheduleTag(i.notes);
      return parsed ? formatPayoutScheduleLabel(parsed.monthKey, parsed.sequence) : '';
    },
    amount: (i) => Number(i.net_amount || 0),
    status: (i) => invoiceStatusOrder[i.status] ?? 99,
    created_at: (i) => i.created_at ?? '',
  });

  const sortHeadProps = { sortColumn, sortDirection, onSort: handleSort };

  const payoutScheduleOptions = useMemo(() => getPayoutScheduleOptions(new Date()), [createOpen]);

  const editPayoutScheduleOptions = useMemo(() => {
    if (!editingInvoice) return payoutScheduleOptions;

    const parsed = parsePayoutScheduleTag(editingInvoice.notes);
    if (!parsed || payoutScheduleOptions.some((option) => option.key === parsed.key)) {
      return payoutScheduleOptions;
    }

    return [
      ...payoutScheduleOptions,
      {
        key: parsed.key,
        monthKey: parsed.monthKey,
        sequence: parsed.sequence,
        label: formatPayoutScheduleLabel(parsed.monthKey, parsed.sequence),
        disabled: false,
      },
    ];
  }, [editingInvoice, payoutScheduleOptions]);

  const effectivePayoutSelection =
    selectedPayoutSchedule &&
    payoutScheduleOptions.some((option) => option.key === selectedPayoutSchedule)
      ? selectedPayoutSchedule
      : (payoutScheduleOptions.find((option) => !option.disabled)?.key ??
        payoutScheduleOptions[0]?.key ??
        '');

  const resetCreateDialog = () => {
    setSelectedInvoiceFiles([]);
    setSelectedPayoutSchedule('');
    setCreateNotes('');
  };

  const resolveCurrentEmployeeId = async (): Promise<string> => {
    if (!user?.id) {
      throw new Error('Missing authenticated user session');
    }

    const response = await fetch(`/api/employees?userId=${user.id}&page=1&pageSize=1`);

    if (!response.ok) {
      throw new Error('Failed to load your employee profile');
    }

    const payload = await response.json();
    const employeeId = payload?.data?.[0]?.id as string | undefined;

    if (!employeeId) {
      throw new Error('No employee profile found for your account');
    }

    return employeeId;
  };

  const handleCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const file = selectedInvoiceFiles[0];
    const payoutSelection = payoutScheduleOptions.find(
      (option) => option.key === effectivePayoutSelection
    );

    if (!file) {
      addToast({
        title: 'Invoice file required',
        description: 'Please upload your existing invoice file first.',
        variant: 'warning',
      });
      return;
    }

    if (!payoutSelection || payoutSelection.disabled) {
      addToast({
        title: 'Payout schedule required',
        description: 'Please select an available payout schedule before creating your invoice.',
        variant: 'warning',
      });
      return;
    }

    try {
      const employeeId = await resolveCurrentEmployeeId();

      const uploaded = await uploadDocument.mutateAsync({
        file,
        employeeId,
        documentType: 'other',
        isConfidential: false,
        notes: 'Uploaded from Invoice self-service flow',
      });

      const today = new Date().toISOString().slice(0, 10);
      const draftAmount = 0;

      const payoutTag = buildPayoutScheduleTag(payoutSelection.monthKey, payoutSelection.sequence);

      await createInvoice.mutateAsync({
        documentId: uploaded.data.id,
        periodStart: today,
        periodEnd: today,
        hourlyRate: null,
        hoursWorked: null,
        grossAmount: draftAmount,
        deductions: 0,
        netAmount: draftAmount,
        status: 'draft',
        notes: [
          payoutTag,
          `Payout Schedule: ${payoutSelection.label}`,
          createNotes.trim(),
          `Invoice file uploaded: ${file.name}`,
        ]
          .filter((value) => value && value.trim().length > 0)
          .join('\n'),
        lineItems: [],
        sourceCurrency: 'PHP',
        targetCurrency: 'PHP',
        exchangeRate: 1,
        convertedAmount: 0,
      });

      addToast({
        title: 'Invoice created',
        description: 'Invoice draft has been created from your uploaded file.',
        variant: 'success',
      });

      setCreateOpen(false);
      resetCreateDialog();
    } catch (err) {
      addToast({
        title: 'Failed to create invoice',
        description:
          err instanceof Error ? err.message : 'Something went wrong while saving the invoice.',
        variant: 'error',
      });
    }
  };

  const syncDraftInvoiceFromOcr = async (invoice: InvoiceRecord): Promise<InvoiceRecord> => {
    if (!(invoice.status === 'draft' && invoice.document_id)) {
      return invoice;
    }

    const response = await fetch(`/api/invoices/${invoice.id}?resyncDraft=true`);

    if (!response.ok) {
      const error = await response.json().catch(() => null);
      throw new Error(error?.error || 'Failed to refresh invoice from OCR');
    }

    const payload = (await response.json()) as { data: InvoiceRecord };
    await invalidateAndWait(queryClient, [queryKeys.payroll.all]);
    return payload.data;
  };

  const handleRowClick = async (invoice: InvoiceRecord) => {
    try {
      const resolvedInvoice = await syncDraftInvoiceFromOcr(invoice);
      setDetailInvoice(resolvedInvoice);
      setDetailOpen(true);
    } catch (err) {
      addToast({
        title: 'Failed to refresh invoice',
        description: err instanceof Error ? err.message : 'Unable to refresh invoice from OCR.',
        variant: 'error',
      });
      setDetailInvoice(invoice);
      setDetailOpen(true);
    }
  };

  const handleSubmitClick = async (invoice: InvoiceRecord, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const resolvedInvoice = await syncDraftInvoiceFromOcr(invoice);
      setConfirmInvoice(resolvedInvoice);
      setConfirmOpen(true);
    } catch (err) {
      addToast({
        title: 'Failed to refresh invoice',
        description: err instanceof Error ? err.message : 'Unable to refresh invoice from OCR.',
        variant: 'error',
      });
      setConfirmInvoice(invoice);
      setConfirmOpen(true);
    }
  };

  const handleConfirmSubmit = () => {
    if (!confirmInvoice) return;

    submitInvoice.mutate(confirmInvoice.id, {
      onSuccess: ({ data: submittedInvoice }) => {
        addToast({
          title: 'Invoice submitted',
          description: `Invoice ${submittedInvoice.invoice_number} has been submitted for approval.`,
          variant: 'success',
        });
        setConfirmOpen(false);
        setConfirmInvoice(null);
      },
      onError: () => {
        addToast({
          title: 'Error',
          description: 'Failed to submit invoice',
          variant: 'error',
        });
      },
    });
  };

  const handleViewClick = async (invoice: InvoiceRecord, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const resolvedInvoice = await syncDraftInvoiceFromOcr(invoice);
      setDetailInvoice(resolvedInvoice);
      setDetailOpen(true);
    } catch (err) {
      addToast({
        title: 'Failed to refresh invoice',
        description: err instanceof Error ? err.message : 'Unable to refresh invoice from OCR.',
        variant: 'error',
      });
      setDetailInvoice(invoice);
      setDetailOpen(true);
    }
  };

  const handleEditClick = (invoice: InvoiceRecord) => {
    const parsed = parsePayoutScheduleTag(invoice.notes);
    setEditingInvoice(invoice);
    setEditPayoutSchedule(parsed?.key ?? '');
    setEditNotes(extractUserNotes(invoice.notes));
    setEditOpen(true);
  };

  const handleSaveEdit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editingInvoice) return;

    const payoutSelection = editPayoutScheduleOptions.find(
      (option) => option.key === editPayoutSchedule
    );
    if (!payoutSelection) {
      addToast({
        title: 'Payout schedule required',
        description: 'Please select a payout schedule before saving.',
        variant: 'warning',
      });
      return;
    }

    const fileNote = extractInvoiceFileNote(editingInvoice.notes);

    try {
      await updateInvoice.mutateAsync({
        notes: [
          buildPayoutScheduleTag(payoutSelection.monthKey, payoutSelection.sequence),
          `Payout Schedule: ${payoutSelection.label}`,
          editNotes.trim(),
          fileNote,
        ]
          .filter((value) => value.length > 0)
          .join('\n'),
      });
      addToast({
        title: 'Invoice updated',
        description: 'Your invoice draft changes were saved.',
        variant: 'success',
      });
      setEditOpen(false);
      setEditingInvoice(null);
    } catch (error) {
      addToast({
        title: 'Failed to update invoice',
        description: error instanceof Error ? error.message : 'Unable to save invoice changes.',
        variant: 'error',
      });
    }
  };

  const handleDeleteClick = (invoice: InvoiceRecord) => {
    setInvoicePendingDelete(invoice);
    setDeleteOpen(true);
  };

  const handleConfirmDelete = async () => {
    if (!invoicePendingDelete) return;

    try {
      await deleteInvoice.mutateAsync(invoicePendingDelete.id);
      addToast({
        title: 'Invoice deleted',
        description: `${invoicePendingDelete.invoice_number} was removed.`,
        variant: 'success',
      });
      setDeleteOpen(false);
      setInvoicePendingDelete(null);
    } catch (error) {
      addToast({
        title: 'Failed to delete invoice',
        description: error instanceof Error ? error.message : 'Unable to delete invoice.',
        variant: 'error',
      });
    }
  };

  const maskedCurrency = (value: number, currencyCode = 'PHP') =>
    showAmounts ? formatCurrency(value, currencyCode) : MASKED_AMOUNT;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <PageEyebrow />
          <div className="flex items-center gap-1.5">
            <PageTitle eyebrow={false}>Invoice</PageTitle>
            <SectionTooltip content="Create and track payment invoices. Approved invoices proceed to payroll." />
          </div>
          <p className="text-muted-foreground">Submit and monitor your invoices</p>
          <HelpLink href="/help/invoices" label="Invoice FAQ" LinkComponent={Link} />
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            onClick={() => setShowAmounts((prev) => !prev)}
            title={showAmounts ? 'Hide amounts' : 'Show amounts'}
          >
            {showAmounts ? (
              <Eye className="h-4 w-4 mr-1.5" />
            ) : (
              <EyeOff className="h-4 w-4 mr-1.5" />
            )}
            {showAmounts ? 'Hide Amounts' : 'Show Amounts'}
          </Button>
          <Button onClick={() => setCreateOpen(true)}>
            <Plus className="mr-2 h-4 w-4" />
            Submit Invoice
          </Button>
        </div>
      </div>

      {isLoading ? (
        <Card>
          <CardContent className="p-6">
            <EmptyState
              icon={<Loader2 className="h-5 w-5 animate-spin" />}
              title="Loading invoices"
              description="Retrieving your invoice history and current totals."
              size="sm"
            />
          </CardContent>
        </Card>
      ) : error ? (
        <Card>
          <CardContent className="p-6">
            <EmptyState
              icon={AlertCircle}
              title="Failed to load invoices"
              description="Your invoices could not be retrieved. Refresh and try again."
              size="sm"
            />
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <SortableTableHead column="invoice_number" {...sortHeadProps}>
                    Invoice #
                  </SortableTableHead>
                  <SortableTableHead column="payout_schedule" {...sortHeadProps}>
                    Payout Schedule
                  </SortableTableHead>
                  <SortableTableHead column="amount" {...sortHeadProps}>
                    Amount
                  </SortableTableHead>
                  <SortableTableHead column="status" {...sortHeadProps}>
                    Status
                  </SortableTableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {invoices.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={5} className="py-10">
                      <EmptyState
                        icon={FileText}
                        title="No invoices yet"
                        description="Submitted or drafted invoices will appear here once they are created."
                        size="sm"
                      />
                    </TableCell>
                  </TableRow>
                ) : (
                  sortedInvoices.map((invoice) => {
                    const payout = parsePayoutScheduleTag(invoice.notes);
                    const payoutLabel = payout
                      ? formatPayoutScheduleLabel(payout.monthKey, payout.sequence)
                      : '-';

                    return (
                      <TableRow
                        key={invoice.id}
                        className="cursor-pointer hover:bg-muted/50 transition-colors"
                        onDoubleClick={() => handleRowClick(invoice)}
                      >
                        <TableCell className="font-medium">{invoice.invoice_number}</TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {payoutLabel}
                        </TableCell>
                        <TableCell>
                          <div>
                            <span>
                              {maskedCurrency(
                                Number(invoice.net_amount || 0),
                                invoice.source_currency || 'PHP'
                              )}
                            </span>
                            {invoice.converted_amount !== null &&
                              invoice.converted_amount !== undefined &&
                              invoice.source_currency &&
                              invoice.target_currency &&
                              invoice.source_currency !== invoice.target_currency && (
                                <span className="block text-xs text-muted-foreground">
                                  ≈{' '}
                                  {maskedCurrency(
                                    Number(invoice.converted_amount || 0),
                                    invoice.target_currency
                                  )}
                                </span>
                              )}
                          </div>
                        </TableCell>
                        <TableCell>
                          <InvoiceStatusBadge status={invoice.status as InvoiceStatus} size="sm" />
                        </TableCell>
                        <TableCell className="text-right">
                          <div
                            className="flex items-center justify-end gap-2"
                            onClick={(event) => event.stopPropagation()}
                            onKeyDown={(event) => event.stopPropagation()}
                          >
                            {invoice.status === 'draft' && (
                              <Button
                                size="sm"
                                onClick={(e) => handleSubmitClick(invoice, e)}
                                disabled={submitInvoice.isPending}
                              >
                                Submit
                              </Button>
                            )}
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <RowActionsTrigger label={`Manage ${invoice.invoice_number}`} />
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem
                                  onClick={(event) => handleViewClick(invoice, event)}
                                >
                                  <Eye className="mr-2 h-4 w-4" />
                                  View invoice
                                </DropdownMenuItem>
                                {invoice.status === 'draft' && (
                                  <DropdownMenuItem onClick={() => handleEditClick(invoice)}>
                                    <Pencil className="mr-2 h-4 w-4" />
                                    Edit draft
                                  </DropdownMenuItem>
                                )}
                                {invoice.status !== 'paid' && (
                                  <>
                                    {invoice.status === 'draft' && <DropdownMenuSeparator />}
                                    <DropdownMenuItem
                                      className="text-rose-600 focus:text-rose-700"
                                      onClick={() => handleDeleteClick(invoice)}
                                    >
                                      <Trash2 className="mr-2 h-4 w-4" />
                                      Delete invoice
                                    </DropdownMenuItem>
                                  </>
                                )}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      <ServerPagination
        pagination={data?.pagination}
        onPageChange={setPage}
        isLoading={isFetching}
        itemLabel="invoices"
      />

      <Dialog
        open={editOpen}
        onOpenChange={(open) => {
          setEditOpen(open);
          if (!open) setEditingInvoice(null);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Edit invoice draft</DialogTitle>
            <DialogDescription>
              Update the payout schedule or notes before submitting this invoice.
            </DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={handleSaveEdit}>
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">Payout schedule</p>
              <Select value={editPayoutSchedule} onValueChange={setEditPayoutSchedule}>
                <SelectTrigger>
                  <SelectValue placeholder="Select payout schedule" />
                </SelectTrigger>
                <SelectContent>
                  {editPayoutScheduleOptions.map((option) => (
                    <SelectItem key={option.key} value={option.key} disabled={option.disabled}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <label htmlFor="invoice-edit-notes" className="text-sm text-muted-foreground">
                Notes (optional)
              </label>
              <Textarea
                id="invoice-edit-notes"
                maxLength={5000}
                value={editNotes}
                onChange={(event) => setEditNotes(event.target.value)}
                className="min-h-[96px] resize-y"
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setEditOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={updateInvoice.isPending}>
                {updateInvoice.isPending ? 'Saving...' : 'Save changes'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleteOpen}
        onOpenChange={(open) => {
          setDeleteOpen(open);
          if (!open) setInvoicePendingDelete(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete invoice?</DialogTitle>
            <DialogDescription>
              {invoicePendingDelete
                ? `This will remove ${invoicePendingDelete.invoice_number} from your invoice table.`
                : 'This will remove the invoice from your table.'}{' '}
              This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setDeleteOpen(false)}
              disabled={deleteInvoice.isPending}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={handleConfirmDelete}
              disabled={deleteInvoice.isPending || !invoicePendingDelete}
            >
              {deleteInvoice.isPending ? 'Deleting...' : 'Delete invoice'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ---- Create Invoice Dialog ---- */}
      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) {
            resetCreateDialog();
          }
        }}
      >
        <DialogContent className="sm:max-w-xl w-[calc(100vw-2rem)] max-h-[90vh] overflow-hidden flex flex-col">
          <DialogHeader>
            <DialogTitle>Submit Invoice</DialogTitle>
            <DialogDescription>
              Upload your existing invoice file. We will create a draft invoice for submission.
            </DialogDescription>
          </DialogHeader>
          <form className="space-y-4 overflow-y-auto flex-1 min-h-0 pr-1" onSubmit={handleCreate}>
            <FileDropZone
              onFilesSelected={(files) => setSelectedInvoiceFiles(files.slice(0, 1))}
              selectedFiles={selectedInvoiceFiles}
              onRemoveFile={(index) =>
                setSelectedInvoiceFiles((prev) =>
                  prev.filter((_file, fileIndex) => fileIndex !== index)
                )
              }
              multiple={false}
              maxSizeMB={10}
              accept=".pdf,.doc,.docx,.xls,.xlsx,.csv,.txt,.jpg,.jpeg,.png,.webp,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv,text/plain,image/jpeg,image/png,image/webp"
              label="Upload Existing Invoice File"
              hint="Drop your invoice file here or click to browse"
              formatHint="Accepted: PDF, Word, Excel, CSV, TXT, JPG, PNG, WEBP (max 10MB)"
              isUploading={uploadDocument.isPending}
              className="w-full"
            />

            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">Select payout schedule</p>
              <Select
                value={effectivePayoutSelection}
                onValueChange={(value) => setSelectedPayoutSchedule(value)}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Select payout schedule" />
                </SelectTrigger>
                <SelectContent>
                  {payoutScheduleOptions.map((option) => (
                    <SelectItem key={option.key} value={option.key} disabled={option.disabled}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <label htmlFor="invoice-create-notes" className="text-sm text-muted-foreground">
                Notes (optional)
              </label>
              <Textarea
                id="invoice-create-notes"
                maxLength={5000}
                value={createNotes}
                onChange={(event) => setCreateNotes(event.target.value)}
                placeholder="Add optional notes for this invoice"
                className="min-h-[96px] resize-y"
              />
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={
                  createInvoice.isPending ||
                  uploadDocument.isPending ||
                  selectedInvoiceFiles.length === 0
                }
              >
                {createInvoice.isPending || uploadDocument.isPending ? (
                  'Saving...'
                ) : (
                  <>
                    <FileText className="h-4 w-4" />
                    Upload & Save Draft
                  </>
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* ---- Invoice Detail Dialog ---- */}
      <InvoiceDetailDialog
        invoice={detailInvoice}
        open={detailOpen}
        onOpenChange={setDetailOpen}
        showAmounts={showAmounts}
      />

      {/* ---- Submit Confirmation Dialog ---- */}
      <SubmitConfirmDialog
        invoice={confirmInvoice}
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        onConfirm={handleConfirmSubmit}
        isPending={submitInvoice.isPending}
        showAmounts={showAmounts}
      />
    </div>
  );
}
