'use client';

import { useMemo, useState } from 'react';
import ExpenseMatchingQueuePage from '@/app/(app)/(employee)/expenses/verify/page';
import { ImportExpensesDialog } from '@/components/admin/ImportExpensesDialog';
import {
  ClearFiltersButton,
  FilterDateInput,
  FilterSearchInput,
  FilterSelect,
} from '@/components/data-display/FilterControls';
import { downloadMonthlyExpenseReport } from '@/hooks/useExpenseImport';
import { useDepartments } from '@/hooks/useDepartments';
import { useDeleteExpense, useExpenses, useLeadershipDecision } from '@/hooks/useExpenses';
import { useAuth } from '@/contexts/AuthContext';
import { useExpensesAccess } from '@/hooks/useExpensesAccess';
import { getErrorMessage } from '@/lib/api-error';
import { downloadFromApi } from '@/lib/download';
import { formatFinanceDate } from '@/lib/format';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Label,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  useToast,
  PageTitle,
} from '@hr-portal/ui';
import { Badge } from '@hr-portal/ui';
import {
  AlertCircle,
  CheckCircle,
  ChevronDown,
  Download,
  FileCheck2,
  FileX2,
  History,
  Info,
  LineChart,
  Loader2,
  Scale,
  Sparkles,
  FileSpreadsheet,
  Trash2,
  Upload,
} from 'lucide-react';

const SETTLED_STATUSES = new Set(['auto_approved', 'approved', 'rejected']);
const EXCEPTION_MATCH_STATUS = 'variance_flagged';
const SETTLED_MATCH_STATUSES = new Set(['matched', 'resolved']);

export default function AdminExpensesDashboard() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user } = useAuth();
  const { addToast } = useToast();
  const [activeTab, setActiveTab] = useState<'matching' | 'exceptions' | 'settled'>(() => {
    const requested = searchParams.get('tab');
    return requested === 'exceptions' || requested === 'settled' ? requested : 'matching';
  });
  const [decisionNotes, setDecisionNotes] = useState<{ [key: string]: string }>({});
  const [searchTerm, setSearchTerm] = useState('');
  const [departmentIdFilter, setDepartmentIdFilter] = useState('all');
  const [processingStatusFilter, setProcessingStatusFilter] = useState('all');
  const [dateFrom, setDateFrom] = useState('');
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [dateTo, setDateTo] = useState('');

  const { data: departmentsData } = useDepartments({ page: 1, pageSize: 200 });
  const { capabilities: expenseCapabilities, isLoading: expenseAccessLoading } = useExpensesAccess();
  // Finance reviewers read settled records in Finance › Expenses › All expenses; department-scoped
  // desk users cannot open Finance, so the settled tab remains their ledger view.
  const showSettledLedger = !expenseAccessLoading && !expenseCapabilities.canViewDeskGlobal;
  // Matching is limited to Accounting and leadership; department-scoped viewers start on amount differences.
  const showMatchingQueue = expenseAccessLoading || expenseCapabilities.canMatch;
  const requestedTab = activeTab === 'settled' && !showSettledLedger ? 'matching' : activeTab;
  const currentTab = requestedTab === 'matching' && !showMatchingQueue ? 'exceptions' : requestedTab;
  const canDecideDifferences = !expenseAccessLoading && expenseCapabilities.canMatch;
  // Mirrors the role allow-list in /api/expenses/import.
  const canImportLedger = ['admin', 'super_admin', 'associate'].includes(user?.role ?? '');
  const canDeleteSettled = user?.role === 'admin' || user?.role === 'super_admin';
  const expensesDeskBasePath =
    user?.role === 'admin' || user?.role === 'super_admin' ? '/admin/expenses' : '/expenses/desk';

  const filters = useMemo(() => {
    const value: {
      search?: string;
      departmentId?: string;
      dateFrom?: string;
      dateTo?: string;
      status?: string;
    } = {};

    const trimmedSearch = searchTerm.trim();
    if (trimmedSearch) {
      value.search = trimmedSearch;
    }
    if (departmentIdFilter !== 'all') {
      value.departmentId = departmentIdFilter;
    }
    if (dateFrom) {
      value.dateFrom = dateFrom;
    }
    if (dateTo) {
      value.dateTo = dateTo;
    }
    if (processingStatusFilter !== 'all') {
      value.status = processingStatusFilter;
    }

    return value;
  }, [searchTerm, departmentIdFilter, dateFrom, dateTo, processingStatusFilter]);

  const { data: rawLedger, isLoading } = useExpenses(filters);

  const decideMutation = useLeadershipDecision();
  const deleteMutation = useDeleteExpense();
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const handleDelete = (id: string) => {
    if (deletingId === id) {
      // Second click — confirmed
      deleteMutation.mutate(id, {
        onSuccess: () => {
          addToast({ title: 'Entry deleted', description: 'Ledger entry has been removed.', variant: 'default' });
          setDeletingId(null);
        },
        onError: (err) => {
          addToast({ title: 'Delete failed', description: (err as Error).message, variant: 'error' });
          setDeletingId(null);
        },
      });
    } else {
      // First click — arm confirmation
      setDeletingId(id);
    }
  };

  const filteredRows = rawLedger?.data || [];
  const exceptions = filteredRows.filter((entry) => entry.match_status === EXCEPTION_MATCH_STATUS && (entry.source_type === 'staff_request' || !entry.matched_entry_id));
  const settled = filteredRows.filter(
    (entry) => SETTLED_STATUSES.has(entry.processing_status) || SETTLED_MATCH_STATUSES.has(entry.match_status)
  );

  const activeFilterCount = [
    searchTerm.trim() !== '',
    departmentIdFilter !== 'all',
    processingStatusFilter !== 'all',
    dateFrom !== '',
    dateTo !== '',
  ].filter(Boolean).length;

  const clearFilters = () => {
    setSearchTerm('');
    setDepartmentIdFilter('all');
    setProcessingStatusFilter('all');
    setDateFrom('');
    setDateTo('');
  };

  const buildExportUrl = (format: 'csv' | 'xlsx') => {
    const params = new URLSearchParams();
    params.set('format', format);

    const scopedStatus =
      processingStatusFilter !== 'all'
        ? processingStatusFilter
        : activeTab === 'exceptions'
          ? undefined
          : 'auto_approved,approved,rejected';

    if (scopedStatus) {
      params.set('processingStatus', scopedStatus);
    }
    if (activeTab === 'exceptions' && processingStatusFilter === 'all') {
      params.set('matchStatus', EXCEPTION_MATCH_STATUS);
    }
    if (departmentIdFilter !== 'all') {
      params.set('departmentId', departmentIdFilter);
    }
    if (searchTerm.trim()) {
      params.set('search', searchTerm.trim());
    }
    if (dateFrom) {
      params.set('dateFrom', dateFrom);
    }
    if (dateTo) {
      params.set('dateTo', dateTo);
    }

    return `/api/expenses/export?${params.toString()}`;
  };

  const handleExport = async (format: 'csv' | 'xlsx') => {
    try {
      await downloadFromApi(buildExportUrl(format), `expense-ledger.${format}`);
    } catch (error) {
      addToast({
        title: 'Export failed',
        description: getErrorMessage(error, 'Could not export the expense ledger.'),
        variant: 'error',
      });
    }
  };

  const handleDecision = (id: string, action: 'approve' | 'reject') => {
    const notes = decisionNotes[id] || '';

    decideMutation.mutate(
      {
        id,
        action,
        notes: notes || null,
      },
      {
        onSuccess: () => {
          addToast({
            title: `Expense ${action === 'approve' ? 'Approved' : 'Rejected'}`,
            description: `Successfully executed decision action on ledger item and alerted owner.`,
            variant: 'success',
          });
          // Clear notes entry
          setDecisionNotes((prev) => {
            const updated = { ...prev };
            delete updated[id];
            return updated;
          });
        },
        onError: (err: any) => {
          console.error(err);
          addToast({
            title: 'Action Failed',
            description: err?.message || 'Error occurred while saving your decision. Please retry.',
            variant: 'error',
          });
        },
      }
    );
  };

  const handleNotesChange = (id: string, val: string) => {
    setDecisionNotes((prev) => ({
      ...prev,
      [id]: val,
    }));
  };

  const formatDate = (dateStr: string) => formatFinanceDate(dateStr);

  return (
    <div className="flex-1 space-y-6 p-8 overflow-y-auto max-h-[calc(100vh-4rem)] bg-zinc-50 dark:bg-zinc-950">
      <div className="flex md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <PageTitle className="flex items-center gap-2">
            <ShieldAlert className="h-6 w-6 text-indigo-500" />
            Expense Desk
          </PageTitle>
          <p className="mt-1 text-sm text-muted-foreground">
            {showMatchingQueue
              ? 'Match requests to payments and sign off amount differences.'
              : "Your department's amount differences and settled records. Finance handles matching and sign-off."}
            {showSettledLedger && showMatchingQueue ? ' Settled records stay in the ledger tab.' : ''}
          </p>
        </div>
        {canDecideDifferences ? (
        <Button
          variant="outline"
          className="gap-2"
          onClick={() => router.push(`${expensesDeskBasePath}/analytics`)}
        >
          <LineChart className="h-4 w-4" />
          Open Executive Analytics
        </Button>
        ) : null}
      </div>

      <Tabs value={currentTab} onValueChange={(value) => setActiveTab(value as 'matching' | 'exceptions' | 'settled')} className="space-y-6">
        <div className="flex flex-wrap items-center gap-3">
          <TabsList className="w-fit">
            {showMatchingQueue ? (
              <TabsTrigger value="matching" className="gap-2">
                <Scale className="h-4 w-4" />
                Matching Queue
              </TabsTrigger>
            ) : null}
            <TabsTrigger value="exceptions" className="gap-2">
              <AlertCircle className="h-4 w-4" />
              Amount differences ({exceptions.length})
            </TabsTrigger>
            {showSettledLedger ? (
              <TabsTrigger value="settled" className="gap-2">
                <History className="h-4 w-4" />
                Settled Ledger & History ({settled.length})
              </TabsTrigger>
            ) : null}
          </TabsList>
          {!showSettledLedger && !expenseAccessLoading ? (
            <Link
              href="/finance/expenses"
              className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
            >
              <History className="h-4 w-4" />
              Settled records are in Finance › Expenses
            </Link>
          ) : null}
        </div>

        {currentTab !== 'matching' ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-3 shadow-sm">
            <FilterSearchInput value={searchTerm} onChange={setSearchTerm} placeholder="Search vendor" />
            <FilterSelect
              label="Department"
              value={departmentIdFilter}
              onValueChange={setDepartmentIdFilter}
              options={(departmentsData?.data || []).map((department) => ({
                value: department.id,
                label: department.name,
              }))}
            />
            <FilterSelect
              label="State"
              value={processingStatusFilter}
              onValueChange={setProcessingStatusFilter}
              options={[
                { value: 'awaiting_associate_review', label: 'Awaiting associate review' },
                { value: 'leadership_review_required', label: 'Leadership review required' },
                { value: 'auto_approved', label: 'Auto-approved' },
                { value: 'approved', label: 'Approved' },
                { value: 'rejected', label: 'Rejected' },
              ]}
            />
            <FilterDateInput label="From" value={dateFrom} onChange={setDateFrom} />
            <FilterDateInput label="To" value={dateTo} onChange={setDateTo} />
            <ClearFiltersButton count={activeFilterCount} onClear={clearFilters} />

            <div className="flex items-center gap-2 sm:ml-auto">
              {canDecideDifferences ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" className="gap-2">
                    <Download className="h-4 w-4" />
                    Export
                    <ChevronDown className="h-4 w-4 text-muted-foreground" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => handleExport('csv')}>
                    <Download className="mr-2 h-4 w-4" />
                    Filtered records (CSV)
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => handleExport('xlsx')}>
                    <Download className="mr-2 h-4 w-4" />
                    Filtered records (XLSX)
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={() =>
                      void downloadMonthlyExpenseReport('pdf').catch((error: unknown) =>
                        addToast({
                          title: 'Report download failed',
                          description: getErrorMessage(error, 'Please try again.'),
                          variant: 'error',
                        })
                      )
                    }
                  >
                    <FileSpreadsheet className="mr-2 h-4 w-4" />
                    Monthly report (PDF)
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              ) : null}
              {canImportLedger ? (
              <Button variant="outline" onClick={() => setImportDialogOpen(true)} className="gap-2">
                <Upload className="h-4 w-4" />
                Import
              </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        <TabsContent value="matching" className="space-y-4 outline-none">
          <ExpenseMatchingQueuePage />
        </TabsContent>

        <TabsContent value="exceptions" className="space-y-4 outline-none">
          {isLoading ? (
            <div className="p-12 flex items-center justify-center">
              <Loader2 className="h-8 w-8 text-indigo-500 animate-spin" />
            </div>
          ) : exceptions.length === 0 ? (
            <div className="p-12 border bg-white dark:bg-zinc-900 rounded-xl text-center space-y-3 flex flex-col items-center">
              <CheckCircle className="h-12 w-12 text-emerald-500" />
              <div>
                <h3 className="text-base font-bold text-zinc-900 dark:text-zinc-50">Exceptional Desk Clear</h3>
                <p className="text-xs text-zinc-400 mt-1">All price spikes and unrecognized invoices have been processed.</p>
              </div>
            </div>
          ) : (
            <div className="grid gap-6 md:grid-cols-2">
              {exceptions.map((expense) => {
                const varianceAmount = expense.matched_variance_amount ?? 0;
                const loggedAmountAud = Number(expense.total_amount_aud ?? (expense.currency === 'AUD' ? expense.total_amount : 0));
                const isLargeVariance = Math.abs(varianceAmount) > 100 || (loggedAmountAud > 0 && Math.abs(varianceAmount) / loggedAmountAud > 0.10);
                return (
                  <Card
                    key={expense.id}
                    className={`border transition-all shadow-sm flex flex-col justify-between ${
                      isLargeVariance
                        ? 'border-rose-200 dark:border-rose-950/50 bg-rose-50/15'
                        : 'border-amber-200 dark:border-amber-950/50 bg-amber-50/10'
                    }`}
                  >
                    <CardHeader className="pb-3 border-b border-zinc-100/80 dark:border-zinc-800">
                      <div className="flex justify-between items-start">
                        <div>
                          <Badge
                            className={`mb-2 capitalize px-2 py-0.5 border-none ${
                              isLargeVariance
                                ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400'
                                : 'bg-amber-500/10 text-amber-600 dark:bg-amber-500/10 dark:text-amber-400'
                            }`}
                          >
                            Variance {expense.currency} {Math.abs(varianceAmount).toLocaleString(undefined, { minimumFractionDigits: 2 })}
                          </Badge>
                          <CardTitle className="text-base font-bold text-zinc-900 dark:text-zinc-50">{expense.vendor_name}</CardTitle>
                          <CardDescription className="text-xs text-muted-foreground mt-0.5">
                            Submitted by {expense.submitted_by_user?.display_name || 'Staff member'} on {formatDate(expense.transaction_date)}
                          </CardDescription>
                        </div>
                        <span className="font-bold text-base text-zinc-950 dark:text-zinc-50">
                          {expense.currency} {Number(expense.total_amount).toLocaleString(undefined, { minimumFractionDigits: 2 })}
                        </span>
                      </div>
                    </CardHeader>
                    <CardContent className="py-4 space-y-4 flex-1">
                      {/* Match detail block */}
                      <div className="grid grid-cols-2 gap-4 text-xs">
                        <div className="space-y-1">
                          <p className="font-bold text-zinc-500">ENTRY TYPE:</p>
                          <div className="bg-white/80 dark:bg-zinc-900 rounded p-2 border border-zinc-100 dark:border-zinc-800 font-medium capitalize">
                            {expense.source_type === 'staff_request' ? 'Spend Request' : 'Direct Payment'}
                          </div>
                        </div>
                        <div className="space-y-1">
                          <p className="font-bold text-zinc-500">STAFF JUSTIFICATION:</p>
                          <div className="bg-white/80 dark:bg-zinc-900 rounded p-2 border border-zinc-100 dark:border-zinc-800 min-h-[42px] max-h-[42px] overflow-y-auto italic">
                            "{expense.business_justification || 'None'}"
                          </div>
                        </div>
                      </div>

                      {/* Auditor Note */}
                      <div className="flex gap-2 text-xs bg-white/60 dark:bg-zinc-900 rounded border border-zinc-100 dark:border-zinc-800 p-2.5">
                        <Info className="h-4 w-4 text-indigo-500 shrink-0" />
                        <div>
                          <p className="font-bold text-zinc-700 dark:text-zinc-400">Accounting Match Notes:</p>
                          <p className="italic text-zinc-500 dark:text-zinc-400 mt-0.5">
                            "{expense.matched_notes || 'No reconciliation remarks recorded.'}"
                          </p>
                        </div>
                      </div>

                      {/* Decider comments */}
                      {canDecideDifferences ? (
                      <div className="space-y-1 text-xs">
                        <Label htmlFor={`decide-${expense.id}`} className="font-bold text-zinc-700 dark:text-zinc-300">
                          Review Signature Comments / Denial Notes
                        </Label>
                        <Textarea
                          id={`decide-${expense.id}`}
                          maxLength={2000}
                          placeholder="State reasons for approval or specify items to be reformatted."
                          value={decisionNotes[expense.id] || ''}
                          onChange={(e) => handleNotesChange(expense.id, e.target.value)}
                          className="min-h-[60px]"
                        />
                      </div>
                      ) : (
                        <p className="text-xs text-muted-foreground">
                          Finance reviews and signs off this difference.
                        </p>
                      )}
                    </CardContent>

                    {canDecideDifferences ? (
                    <div className="p-6 pt-0 border-t border-zinc-100 dark:border-zinc-800 flex gap-3">
                      <Button
                        variant="outline"
                        onClick={() => handleDecision(expense.id, 'reject')}
                        disabled={decideMutation.isPending}
                        className="flex-1 text-rose-600 border-rose-200 hover:bg-rose-50"
                      >
                        <FileX2 className="mr-2 h-4 w-4" /> Reject Booking
                      </Button>
                      <Button
                        onClick={() => handleDecision(expense.id, 'approve')}
                        disabled={decideMutation.isPending}
                        className="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white"
                      >
                        <FileCheck2 className="mr-2 h-4 w-4" /> Approve Booking
                      </Button>
                    </div>
                    ) : null}
                  </Card>
                );
              })}
            </div>
          )}
        </TabsContent>

        {showSettledLedger ? (
        <TabsContent value="settled" className="space-y-4 outline-none">
          {isLoading ? (
            <div className="p-12 flex items-center justify-center">
              <Loader2 className="h-8 w-8 text-indigo-500 animate-spin" />
            </div>
          ) : settled.length === 0 ? (
            <div className="p-12 border bg-white dark:bg-zinc-900 rounded-xl text-center text-zinc-400">
              Zero historical ledger actions available.
            </div>
          ) : (
            <Card className="border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-sm">
              <CardContent className="p-0">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-zinc-50 border-b border-zinc-250 dark:border-zinc-800">
                      <TableHead className="font-semibold text-zinc-650 dark:text-zinc-400">Vendor</TableHead>
                      <TableHead className="font-semibold text-zinc-650 dark:text-zinc-400">Date</TableHead>
                      <TableHead className="font-semibold text-zinc-650 dark:text-zinc-400">Total</TableHead>
                      <TableHead className="font-semibold text-zinc-650 dark:text-zinc-400">Debit / Credit Accounts</TableHead>
                      <TableHead className="font-semibold text-zinc-650 dark:text-zinc-400">Status</TableHead>
                      <TableHead className="font-semibold text-zinc-650 dark:text-zinc-400">Assessment</TableHead>
                      <TableHead className="font-semibold text-zinc-650 dark:text-zinc-400">Review Notes</TableHead>
                      <TableHead className="w-[80px]" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {settled.map((expense) => (
                      <TableRow key={expense.id} className="border-b border-zinc-100 dark:border-zinc-850 hover:bg-zinc-50/50">
                        <TableCell className="font-semibold text-zinc-900 dark:text-zinc-50 truncate max-w-[130px]">
                          {expense.vendor_name}
                        </TableCell>
                        <TableCell className="text-zinc-500 dark:text-zinc-400">
                          {formatDate(expense.transaction_date)}
                        </TableCell>
                        <TableCell className="font-semibold text-zinc-900 dark:text-zinc-50">
                          {expense.currency} {Number(expense.total_amount).toLocaleString(undefined, { minimumFractionDigits: 2 })}
                        </TableCell>
                        <TableCell className="text-xs">
                          <div>
                            <p><span className="text-zinc-400 mr-1 font-bold">DR:</span>{expense.verified_debit_account || expense.draft_debit_account || expense.ai_debit_account || <span className="italic text-zinc-400">Extracting...</span>}</p>
                            <p><span className="text-zinc-400 mr-1 font-bold">CR:</span>{expense.verified_credit_account || expense.draft_credit_account || expense.ai_credit_account || <span className="italic text-zinc-400">Extracting...</span>}</p>
                          </div>
                        </TableCell>
                        <TableCell>
                          {expense.processing_status === 'auto_approved' ? (
                            <Badge variant="success" className="bg-emerald-500/10 text-emerald-600 dark:bg-emerald-500/10 border-none font-semibold">Auto-Approved</Badge>
                          ) : expense.processing_status === 'approved' ? (
                            <Badge variant="success" className="bg-emerald-500/10 text-emerald-600 dark:bg-emerald-500/10 border-none font-semibold">Approved</Badge>
                          ) : (
                            <Badge variant="destructive" className="border-none font-semibold">Rejected</Badge>
                          )}
                        </TableCell>
                        <TableCell>
                          {expense.risk_bucket ? (
                            <span className="capitalize text-xs font-semibold flex items-center gap-1">
                              <span className={`h-1.5 w-1.5 rounded-full ${
                                expense.risk_bucket === 'standard_recurring' ? 'bg-emerald-500' :
                                expense.risk_bucket === 'price_spike' ? 'bg-amber-500' : 'bg-rose-500'
                              }`} />
                              {expense.risk_bucket.replace('_', ' ')}
                            </span>
                          ) : (
                            <span className="text-zinc-400 italic">None</span>
                          )}
                        </TableCell>
                        <TableCell className="text-xs italic text-zinc-500 dark:text-zinc-400 max-w-[180px] truncate">
                          {expense.reviewer_notes || 'No remarks recorded.'}
                        </TableCell>
                        <TableCell className="text-right pr-4">
                          {!canDeleteSettled ? null : deletingId === expense.id ? (
                            <div className="flex items-center gap-1 justify-end">
                              <Button
                                size="sm"
                                variant="destructive"
                                className="h-7 px-2 text-xs"
                                onClick={() => handleDelete(expense.id)}
                                disabled={deleteMutation.isPending}
                              >
                                {deleteMutation.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Confirm'}
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-7 px-2 text-xs"
                                onClick={() => setDeletingId(null)}
                                disabled={deleteMutation.isPending}
                              >
                                Cancel
                              </Button>
                            </div>
                          ) : (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7 w-7 p-0 text-zinc-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                              onClick={() => handleDelete(expense.id)}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}
        </TabsContent>
        ) : null}
      </Tabs>

      <ImportExpensesDialog open={importDialogOpen} onOpenChange={setImportDialogOpen} />
    </div>
  );
}

// Inline fallback since importing ShieldAlert isn't possible directly from lucide if missing
function ShieldAlert({ className }: { className?: string }) {
  return <Sparkles className={className} />;
}
