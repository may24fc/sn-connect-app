'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@hr-portal/ui';
import { Download, Eye } from 'lucide-react';
import { FinanceRowActions } from '@/components/finance/FinanceRowActions';
import { FinanceSnapshotDetail, type FinanceSnapshotRecord } from '@/components/finance/FinanceSnapshotDetail';
import { downloadMonthlyExpenseReport } from '@/hooks/useExpenseImport';
import { getErrorMessage } from '@/lib/api-error';
import { downloadFromApi } from '@/lib/download';
import { formatFinanceDate, formatFinanceDateTime } from '@/lib/format';
type Snapshot = { id: string; status: string; exception_count: number; created_at: string };
type ReportData = {
  report: {
    anomalies: Array<unknown>;
    unknownPayments?: Array<{
      vendorName: string;
      transactionDate: string;
      currency: string;
      amount: number;
    }>;
    paymentStatusCounts?: { unknown: number; unpaid: number; confirmed: number };
    audEstimates?: { currentMonthAud: number; currentMonthEntries: number };
    subscriptionsAsOfSnapshot?: Array<{ id: string; vendor_name: string; active: boolean }>;
    wiseImportRowsForMonth?: Array<{ result: string; resolved_at: string | null }>;
  };
  snapshots: Array<Snapshot>;
};

export function FinanceReportControls({ month }: { month: string }) {
  const [data, setData] = useState<ReportData | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selectedSnapshot, setSelectedSnapshot] = useState<FinanceSnapshotRecord | null>(null);
  const load = useCallback(async () => {
    try {
      const response = await fetch(`/api/finance/reports?month=${month}`, { cache: 'no-store' });
      if (!response.ok) throw new Error('Could not load monthly report');
      setData((await response.json()).data);
      setError('');
    } catch {
      setError('Could not load monthly report');
    }
  }, [month]);
  useEffect(() => {
    void load();
  }, [load]);
  async function save(status: 'draft' | 'final') {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/finance/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ month, status }),
      });
      const result = await response.json();
      if (response.ok) await load();
      else setError(result.error ?? 'Could not save report');
    } catch {
      setError('Could not save report. Try again.');
    } finally {
      setBusy(false);
    }
  }
  async function downloadCurrentPdf() {
    setError('');
    try {
      await downloadMonthlyExpenseReport('pdf', month);
    } catch (cause) {
      setError(getErrorMessage(cause, 'Could not download the monthly PDF'));
    }
  }
  async function downloadSnapshot(id: string) {
    setError('');
    try {
      await downloadFromApi(
        `/api/finance/reports/export?month=${month}&snapshot=${id}`,
        `finance-report-${month}.csv`
      );
    } catch (cause) {
      setError(getErrorMessage(cause, 'Could not download the snapshot CSV'));
    }
  }
  async function viewSnapshot(id: string) {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`/api/finance/reports?month=${month}&snapshot=${id}`, {
        cache: 'no-store',
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? 'Could not load saved snapshot');
      setSelectedSnapshot(body.data as FinanceSnapshotRecord);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load saved snapshot');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-4 rounded-xl border bg-card p-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">Monthly report pack</h2>
        <span className="rounded-full bg-[#e6f0f1] px-2 py-1 text-xs font-semibold text-[#16505f]">
          {data?.snapshots.some((item) => item.status === 'final') ? 'Final' : 'Draft'}
        </span>
      </div>
      <p className="text-sm text-muted-foreground">
        {new Intl.DateTimeFormat('en-AU', {
          month: 'long',
          year: 'numeric',
          timeZone: 'UTC',
        }).format(new Date(`${month}-01T00:00:00Z`))}{' '}
        · Save a dated draft with open exceptions. The complete rule for what blocks Final is
        awaiting Finance confirmation.
      </p>
      <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
        <b>Finalization policy pending.</b> Mark final is paused. Current reconciliation and Wise
        safeguards remain visible while the full blocking list is reviewed.
      </p>
      {error ? (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      ) : null}
      <div className="divide-y text-sm">
        <div className="py-2">
          <b>Recorded expenses</b>
          <p className="text-xs text-muted-foreground">
            Category comparison at left
            {data?.report.audEstimates?.currentMonthEntries
              ? ` · includes A$${data.report.audEstimates.currentMonthAud.toFixed(2)} estimated at daily rates (${data.report.audEstimates.currentMonthEntries}); saved snapshots keep this label`
              : ''}
          </p>
        </div>
        <div className="py-2">
          <b>Reconciliation</b>
          <p className="text-xs text-muted-foreground">
            {data
              ? `${data.report.anomalies.length} flagged direct payments in this month's report. Finalization also checks pending approvals and unmatched requests.`
              : 'Loading report checks…'}
          </p>
        </div>
        <div className="py-2">
          <b>Saved history</b>
          <p className="text-xs text-muted-foreground">
            {data ? `${data.snapshots.length} dated snapshots` : 'Loading snapshots…'}
          </p>
        </div>
        <div className="py-2">
          <b>Subscription and Wise status</b>
          <p className="text-xs text-muted-foreground">
            {data
              ? `${data.report.subscriptionsAsOfSnapshot?.length ?? 0} subscription records as of now · ${data.report.wiseImportRowsForMonth?.filter((row) => row.result !== 'completed' && !row.resolved_at).length ?? 0} unresolved Wise imports made in this month`
              : 'Loading source records…'}
          </p>
          <p className="text-xs text-muted-foreground">
            {data?.report.paymentStatusCounts
              ? `${data.report.paymentStatusCounts.confirmed} paid · ${data.report.paymentStatusCounts.unpaid} unpaid · ${data.report.paymentStatusCounts.unknown} unknown direct payments`
              : ''}
          </p>
        </div>
        <div className="py-2">
          <b>Unknown payment confirmations</b>
          <p className="text-xs text-muted-foreground">
            {data
              ? `${data.report.unknownPayments?.length ?? 0} direct payments listed under the current safeguard; final policy is pending.`
              : 'Loading payment statuses…'}
          </p>
          {data?.report.unknownPayments?.length ? (
            <ul className="mt-2 max-h-40 overflow-y-auto text-xs">
              {data.report.unknownPayments.map((row, index) => (
                <li key={`${row.transactionDate}-${row.vendorName}-${index}`}>
                  {formatFinanceDate(row.transactionDate)} · {row.vendorName} · {row.currency} {row.amount.toFixed(2)}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          disabled={busy || !data}
          onClick={() => void save('draft')}
        >
          Save draft
        </Button>
        <Button variant="outline"
          type="button"
          disabled
          onClick={() => void save('final')}
        >
          Mark final
        </Button>
        <Button
          variant="outline"
          type="button"
          disabled={busy}
          onClick={() => void downloadCurrentPdf()}
        >
          Download current PDF
        </Button>
      </div>
      <div className="text-sm">
        <h3 className="font-semibold">Saved snapshots</h3>
        {!data ? (
          <p className="text-muted-foreground">Loading…</p>
        ) : data.snapshots.length ? (
          <ul className="mt-2 space-y-2">
            {data.snapshots.map((item) => (
              <li
                key={item.id}
                className="flex items-center justify-between gap-2 rounded-lg border py-2 pl-3 pr-2"
              >
                <span>
                  {item.status === 'final' ? 'Final' : 'Draft'} ·{' '}
                  {formatFinanceDateTime(item.created_at)} · {item.exception_count} exceptions
                </span>
                <FinanceRowActions
                  label={`Actions for ${item.status} snapshot saved ${formatFinanceDateTime(item.created_at)}`}
                  disabled={busy}
                  actions={[
                    {
                      label: 'View snapshot',
                      icon: Eye,
                      onSelect: () => void viewSnapshot(item.id),
                    },
                    {
                      label: 'Download CSV',
                      icon: Download,
                      onSelect: () => void downloadSnapshot(item.id),
                    },
                  ]}
                  deleteAction={
                    item.status === 'draft'
                      ? {
                          label: 'Delete draft',
                          endpoint: `/api/finance/reports?snapshot=${item.id}`,
                          title: 'Delete this draft snapshot?',
                          description: `The draft saved ${formatFinanceDateTime(item.created_at)} will be removed. The live report and other snapshots are not affected.`,
                          onDeleted: async () => {
                            if (selectedSnapshot?.id === item.id) setSelectedSnapshot(null);
                            await load();
                          },
                        }
                      : null
                  }
                />
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground">No snapshots for this month.</p>
        )}
      </div>
      <FinanceSnapshotDetail snapshot={selectedSnapshot} onClose={() => setSelectedSnapshot(null)} />
      <p className="rounded-lg bg-[#e6f0f1] p-3 text-xs text-[#0f3f4b]">
        A draft may record open exceptions. Final snapshots are paused until Finance confirms the
        complete blocking policy. Export a saved snapshot above for a retained CSV; the PDF is a
        live report, not the saved snapshot.
      </p>
    </section>
  );
}
