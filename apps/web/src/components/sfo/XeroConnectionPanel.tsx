'use client';

import { ConfirmActionDialog } from '@/components/ConfirmActionDialog';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Switch,
} from '@hr-portal/ui';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';

export type XeroCallbackResult =
  | 'connected'
  | 'denied'
  | 'invalid-state'
  | 'no-organisation'
  | 'failed'
  | 'not-configured';

type Connection = {
  tenantId: string;
  tenantName: string;
  connectedAt: string;
  reconnectRequired: boolean;
  historyStart: string | null;
  lastSuccessfulSyncAt: string | null;
  lastAttemptedSyncAt: string | null;
  lastErrorCode: string | null;
  usedByLookup: boolean;
};
type ImportSummary = {
  contacts: number;
  items: number;
  invoices: number;
  lines: number;
  incremental: boolean;
};
type Status = { configured: boolean; connections: Connection[] };
type CheckResult = { readable: boolean; total: number | null; status?: number };
type Verification = {
  organisation: { name: string; countryCode: string | null; baseCurrency: string | null };
  contacts: CheckResult;
  salesInvoices: CheckResult;
  items: CheckResult;
};

const RESULT_MESSAGES: Record<XeroCallbackResult, { text: string; ok: boolean }> = {
  connected: { text: 'Xero connected. Use Check access to confirm read-only access.', ok: true },
  denied: { text: 'Xero access was not granted.', ok: false },
  'invalid-state': {
    text: 'The Xero sign-in expired or did not match this session. Please try again.',
    ok: false,
  },
  'no-organisation': {
    text: 'No Xero organisation was selected, so nothing was connected.',
    ok: false,
  },
  failed: { text: 'Could not finish connecting to Xero. Please try again.', ok: false },
  'not-configured': { text: 'Xero credentials are not configured on this server.', ok: false },
};

const VERIFY_ERRORS: Record<string, string> = {
  reconnect_required: 'Xero needs to be reconnected before it can be read.',
  not_connected: 'This organisation is no longer connected.',
  not_configured: 'Xero credentials are not configured on this server.',
};

function connectedLabel(value: string) {
  return new Intl.DateTimeFormat('en-AU', { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(value)
  );
}

function checkLabel(check: CheckResult) {
  if (!check.readable) return check.status ? `Not readable (HTTP ${check.status})` : 'Not readable';
  return check.total === null
    ? 'Readable'
    : `Readable · ${check.total.toLocaleString('en-AU')} records`;
}

function ConnectButton({ label, disabled }: { label: string; disabled: boolean }) {
  return (
    <form method="get" action="/api/sfo/xero/connect">
      <Button
        type="submit"
        variant={label === 'Connect Xero' ? 'default' : 'outline'}
        disabled={disabled}
      >
        {label}
      </Button>
    </form>
  );
}

const IMPORT_ERRORS: Record<string, string> = {
  history_start_required: 'Choose the date the invoice history should start from.',
  sync_in_progress: 'An import is already running for this organisation. Try again shortly.',
  reconnect_required: 'Xero needs to be reconnected before importing.',
  rate_limited: "Xero's API limit was reached. Try again later.",
  page_limit: 'There is more history than one import can read. Choose a later start date.',
  not_imported: 'Import this organisation before using it in the lookup.',
  invalid_request: 'Choose a valid start date that is not in the future.',
};

function dayLabel(value: string) {
  return new Intl.DateTimeFormat('en-AU', { dateStyle: 'medium', timeZone: 'UTC' }).format(
    new Date(`${value.slice(0, 10)}T00:00:00Z`)
  );
}

function XeroImportControls({
  connection,
  busy,
  setBusy,
  onChanged,
}: {
  connection: Connection;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onChanged: (sourceChanged: boolean) => Promise<void>;
}) {
  const savedStart = connection.historyStart?.slice(0, 10) ?? '';
  const [historyStart, setHistoryStart] = useState(savedStart);
  const [importing, setImporting] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const startChanged = historyStart !== savedStart;
  const imported = Boolean(connection.lastSuccessfulSyncAt);
  const lastFailed = Boolean(
    connection.lastErrorCode &&
      connection.lastAttemptedSyncAt &&
      (!connection.lastSuccessfulSyncAt ||
        Date.parse(connection.lastAttemptedSyncAt) > Date.parse(connection.lastSuccessfulSyncAt))
  );
  const inputId = `xero-history-start-${connection.tenantId}`;

  async function runImport() {
    setBusy(true);
    setImporting(true);
    setNotice(null);
    try {
      const response = await fetch('/api/sfo/xero/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tenantId: connection.tenantId,
          ...(startChanged ? { historyStart } : {}),
        }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        summary?: ImportSummary;
        error?: string;
      };
      if (!response.ok || !body.summary) {
        setNotice({
          ok: false,
          text: IMPORT_ERRORS[body.error ?? ''] ?? 'Could not import from Xero. Please try again.',
        });
      } else {
        const { contacts, items, invoices, lines, incremental } = body.summary;
        setNotice({
          ok: true,
          text: `${incremental ? 'Updated' : 'Imported'} ${contacts} contacts, ${items} items, and ${invoices} sales invoices (${lines} lines).`,
        });
      }
      await onChanged(connection.usedByLookup);
    } finally {
      setImporting(false);
      setBusy(false);
    }
  }

  async function setUseInLookup(useInLookup: boolean) {
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch('/api/sfo/xero/connection', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenantId: connection.tenantId, useInLookup }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        setNotice({
          ok: false,
          text: IMPORT_ERRORS[body.error ?? ''] ?? 'Could not change the lookup data source.',
        });
        return;
      }
      await onChanged(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 space-y-3 border-t pt-3">
      <p className="text-muted-foreground">
        {imported && connection.lastSuccessfulSyncAt
          ? `Invoice history from ${dayLabel(savedStart)} · Last import ${connectedLabel(connection.lastSuccessfulSyncAt)}`
          : 'Not imported yet. Nothing from this organisation is stored until you import.'}
      </p>
      {lastFailed && (
        <p className="font-medium text-amber-700 dark:text-amber-300">
          The last import did not finish ({connection.lastErrorCode}). Data may be out of date.
        </p>
      )}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="space-y-2">
          <Label htmlFor={inputId}>Import invoices from</Label>
          <Input
            id={inputId}
            type="date"
            value={historyStart}
            max={new Date().toISOString().slice(0, 10)}
            onChange={(event) => setHistoryStart(event.target.value)}
            disabled={busy}
            className="sm:w-48"
          />
        </div>
        <Button
          onClick={() => void runImport()}
          disabled={busy || !historyStart || connection.reconnectRequired}
        >
          {importing
            ? 'Importing…'
            : imported && !startChanged
              ? 'Import changes'
              : 'Import from Xero'}
        </Button>
      </div>
      {imported && startChanged && (
        <p className="text-muted-foreground">
          A new start date re-imports all history from that date. Invoices before it are deleted
          from Control Hub.
        </p>
      )}
      {notice && (
        <p
          role={notice.ok ? 'status' : 'alert'}
          className={
            notice.ok
              ? 'text-emerald-700 dark:text-emerald-300'
              : 'text-rose-700 dark:text-rose-300'
          }
        >
          {notice.text}
        </p>
      )}
      <div className="flex items-center gap-3">
        <Switch
          id={`xero-use-${connection.tenantId}`}
          checked={connection.usedByLookup}
          disabled={busy || !imported}
          onCheckedChange={(checked) => void setUseInLookup(checked)}
        />
        <Label htmlFor={`xero-use-${connection.tenantId}`}>
          Use this organisation's invoices in the pricing lookup
        </Label>
      </div>
    </div>
  );
}

export function XeroConnectionPanel({
  result,
  onLookupSourceChange,
}: {
  result: XeroCallbackResult | null;
  onLookupSourceChange?: () => void;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [status, setStatus] = useState<Status | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [message, setMessage] = useState(result ? RESULT_MESSAGES[result] : null);
  const [verifying, setVerifying] = useState<string | null>(null);
  const [verification, setVerification] = useState<Record<string, Verification>>({});
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [importBusy, setImportBusy] = useState(false);

  const loadStatus = useCallback(async () => {
    setLoadError(false);
    try {
      const response = await fetch('/api/sfo/xero/connection', { cache: 'no-store' });
      if (!response.ok) throw new Error('status');
      setStatus((await response.json()) as Status);
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  // Clearing ?xero= on mount races shell hydration, so it only happens on an explicit dismiss.
  function dismissMessage() {
    setMessage(null);
    router.replace(pathname, { scroll: false });
  }

  async function verify(tenantId: string) {
    setVerifying(tenantId);
    setVerifyError(null);
    try {
      const response = await fetch('/api/sfo/xero/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenantId }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        verification?: Verification;
        error?: string;
      };
      if (!response.ok || !body.verification) {
        setVerifyError(
          VERIFY_ERRORS[body.error ?? ''] ?? 'Could not reach Xero. Please try again.'
        );
        if (body.error === 'reconnect_required') void loadStatus();
        return;
      }
      const checked = body.verification;
      setVerification((current) => ({ ...current, [tenantId]: checked }));
    } finally {
      setVerifying(null);
    }
  }

  async function disconnect() {
    setDisconnecting(true);
    setVerifyError(null);
    try {
      const response = await fetch('/api/sfo/xero/connection', { method: 'DELETE' });
      if (!response.ok) {
        setVerifyError('Could not disconnect Xero. Please try again.');
        return;
      }
      setVerification({});
      setConfirmOpen(false);
      await loadStatus();
      onLookupSourceChange?.();
    } finally {
      setDisconnecting(false);
    }
  }

  const connections = status?.connections ?? [];
  const busy = verifying !== null || disconnecting || importBusy;

  async function afterImportChange(sourceChanged: boolean) {
    await loadStatus();
    if (sourceChanged) onLookupSourceChange?.();
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>Xero connection</CardTitle>
          <Badge variant="secondary">Read-only</Badge>
        </div>
        <CardDescription>
          Connect a Xero organisation with read-only access to invoices, contacts, and items.
          Nothing is copied from Xero until you import, and the banner above shows which data the
          lookup is using.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {message && (
          <div
            role={message.ok ? 'status' : 'alert'}
            className={`flex flex-col gap-2 rounded-md border p-3 sm:flex-row sm:items-center sm:justify-between ${message.ok ? 'border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-100' : 'border-rose-300 bg-rose-50 text-rose-800 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-200'}`}
          >
            <p>{message.text}</p>
            <Button
              variant="ghost"
              size="sm"
              className="self-start sm:self-auto"
              onClick={dismissMessage}
            >
              Dismiss
            </Button>
          </div>
        )}
        {verifyError && (
          <p
            role="alert"
            className="rounded-md border border-rose-300 bg-rose-50 p-3 text-rose-800 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-200"
          >
            {verifyError}
          </p>
        )}
        {loadError ? (
          <div className="flex flex-wrap items-center gap-3">
            <p role="alert">Could not load the Xero connection status.</p>
            <Button variant="outline" size="sm" onClick={() => void loadStatus()}>
              Retry
            </Button>
          </div>
        ) : !status ? (
          <output className="text-muted-foreground">Loading Xero connection…</output>
        ) : !status.configured ? (
          <p className="text-muted-foreground">
            Xero credentials are not configured on this server, so a connection cannot be started.
          </p>
        ) : connections.length === 0 ? (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-muted-foreground">No Xero organisation is connected.</p>
            <ConnectButton label="Connect Xero" disabled={busy} />
          </div>
        ) : (
          <div className="space-y-3">
            <ul className="space-y-3">
              {connections.map((connection) => {
                const checked = verification[connection.tenantId];
                return (
                  <li key={connection.tenantId} className="rounded-lg border p-3">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="break-words font-medium">{connection.tenantName}</span>
                          {connection.reconnectRequired ? (
                            <Badge variant="warning">Reconnect required</Badge>
                          ) : (
                            <Badge variant="success">Connected</Badge>
                          )}
                        </div>
                        <p className="text-muted-foreground">
                          Connected {connectedLabel(connection.connectedAt)}
                        </p>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy || connection.reconnectRequired}
                        onClick={() => void verify(connection.tenantId)}
                      >
                        {verifying === connection.tenantId ? 'Checking…' : 'Check access'}
                      </Button>
                    </div>
                    {checked && (
                      <dl className="mt-3 grid gap-2 border-t pt-3 sm:grid-cols-2">
                        <div>
                          <dt className="text-muted-foreground">Organisation</dt>
                          <dd className="break-words">
                            {checked.organisation.name}
                            {checked.organisation.countryCode &&
                              ` · ${checked.organisation.countryCode}`}
                            {checked.organisation.baseCurrency &&
                              ` · ${checked.organisation.baseCurrency}`}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-muted-foreground">Contacts</dt>
                          <dd>{checkLabel(checked.contacts)}</dd>
                        </div>
                        <div>
                          <dt className="text-muted-foreground">Sales invoices</dt>
                          <dd>{checkLabel(checked.salesInvoices)}</dd>
                        </div>
                        <div>
                          <dt className="text-muted-foreground">Items</dt>
                          <dd>{checkLabel(checked.items)}</dd>
                        </div>
                      </dl>
                    )}
                    <XeroImportControls
                      connection={connection}
                      busy={busy}
                      setBusy={setImportBusy}
                      onChanged={afterImportChange}
                    />
                  </li>
                );
              })}
            </ul>
            <div className="flex flex-wrap gap-2">
              <ConnectButton label="Reconnect" disabled={busy} />
              <Button variant="outline" disabled={busy} onClick={() => setConfirmOpen(true)}>
                Disconnect
              </Button>
            </div>
          </div>
        )}
      </CardContent>
      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Disconnect Xero?"
        description="Control Hub will revoke its Xero access, delete the stored tokens, and delete all contacts, items, and invoices imported from Xero. The lookup returns to sample data. An admin will need to sign in to Xero again to reconnect."
        confirmLabel="Disconnect"
        isPending={disconnecting}
        onConfirm={() => void disconnect()}
      />
    </Card>
  );
}
