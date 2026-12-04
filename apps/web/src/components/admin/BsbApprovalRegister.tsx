'use client';

import { useAIChatSuperAdminOnly } from '@/contexts/AIChatAccessContext';
import {
  Button, Card, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader,
  DialogTitle, Input, Label, Select, SelectContent, SelectItem, SelectTrigger,
  SelectValue, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Textarea,
} from '@hr-portal/ui';
import { useEffect, useRef, useState } from 'react';

interface SourceRow {
  id: string; title: string; drive_file_id: string; decision: 'draft' | 'approved' | 'revoked';
  import_source: 'manual' | 'auto';
  approval_origin: 'manual' | 'auto';
  classification: string | null; source_owner_email: string | null; retention_rule: string; retention_until: string | null;
  acl_checked_at: string | null;
  reviewer_id: string | null; expires_at: string | null; revoked_at: string | null;
}

interface SourceDetail { id: string; facts: Array<{ id: string; exactQuote: string }> }
interface IntakeFailure { drive_file_id: string; error_code: string; last_seen_at: string }

const intakeErrorLabels: Record<string, string> = {
  unsupported_content: 'Unsupported Doc length or structure',
  google_access: 'Google access or source unavailable',
  source_changed: 'Doc changed during import',
  intake_error: 'Import failed; retry on the next scan',
};

const fields = [
  ['classification', 'Classification'], ['retentionUntil', 'Retention until (ISO date/time, if applicable)'],
  ['expiresAt', 'Optional access expiry (ISO date/time)'],
] as const;

const columnLabels = ['Source reference', 'Classification', 'Retention', 'ACL check',
  'Approved by', 'Decision', 'Expiry', 'Revocation', 'Actions'];

export function BsbApprovalRegister() {
  const chatSuperAdminOnly = useAIChatSuperAdminOnly();
  const [rows, setRows] = useState<SourceRow[]>([]);
  const [failures, setFailures] = useState<IntakeFailure[]>([]);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<SourceDetail | null>(null);
  const [detailPending, setDetailPending] = useState(false);
  const [detailError, setDetailError] = useState('');
  const reviewRequest = useRef(0);
  const [form, setForm] = useState<Record<string, string>>({});
  const [revokeId, setRevokeId] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [docSource, setDocSource] = useState('');

  async function refresh() {
    const response = await fetch('/api/bsb/sources', { cache: 'no-store' });
    if (response.ok) {
      const result = await response.json() as { data: SourceRow[]; failures?: IntakeFailure[] };
      setRows(result.data); setFailures(result.failures ?? []);
    }
    else setMessage('Approval Register is unavailable.');
  }
  useEffect(() => { void refresh(); }, []);

  async function act(method: 'POST' | 'PATCH', body?: Record<string, unknown>) {
    setPending(true); setMessage('');
    try {
      const response = await fetch('/api/bsb/sources', {
        method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error ?? 'Request failed');
      await refresh();
      reviewRequest.current += 1;
      setSelected(null); setDetail(null); setRevokeId(null); setRevokeReason(''); setForm({});
      if (method === 'POST') setDocSource('');
      setMessage(method === 'POST' ? 'Private draft imported. Review and approve it to publish.' : 'Decision saved.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Request failed'); }
    finally { setPending(false); }
  }

  function approve(id: string) {
    void act('PATCH', { id, action: 'approve', processor: 'openai',
      ...Object.fromEntries(Object.entries(form).filter(([, value]) => value.trim() !== '')),
    });
  }

  async function review(row: SourceRow) {
    const requestId = ++reviewRequest.current;
    if (selected === row.id) { setSelected(null); setDetail(null); setDetailPending(false); return; }
    setSelected(row.id); setDetail(null); setDetailError(''); setDetailPending(true); setForm({});
    try {
      const response = await fetch(`/api/bsb/sources?id=${encodeURIComponent(row.id)}`, { cache: 'no-store' });
      const result = await response.json() as { data?: SourceDetail; error?: string };
      if (!response.ok || !result.data) throw new Error(result.error ?? 'Source review is unavailable');
      if (requestId === reviewRequest.current) setDetail(result.data);
    } catch (error) {
      if (requestId === reviewRequest.current)
        setDetailError(error instanceof Error ? error.message : 'Source review is unavailable');
    } finally { if (requestId === reviewRequest.current) setDetailPending(false); }
  }

  return <Card role="region" aria-label="BSB Approval Register" className="mt-5 p-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><h2 className="text-base font-semibold">BSB Approval Register</h2>
        <p className="text-sm text-muted-foreground">Docs in the configured intake folders are automatically imported and approved when the BSB service account has direct access. Manual imports stay private drafts until approved. {chatSuperAdminOnly ? 'AI chat access is currently limited to super-admins.' : 'Approved Docs are available to active admins and super-admins.'}</p></div>
    </div>
    <p className="mt-2 text-xs text-muted-foreground">The daily scan refreshes changed folder Docs and rechecks their access. Manually re-importing a Doc returns it to draft until approved again. Revoked Docs stay revoked.</p>
    <form className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end"
      onSubmit={(event) => { event.preventDefault(); void act('POST', { source: docSource }); }}>
      <div className="min-w-0 flex-1 space-y-1"><Label htmlFor="bsb-doc-source">Google Doc link or file ID</Label>
        <Input id="bsb-doc-source" value={docSource} placeholder="https://docs.google.com/document/d/…"
          onChange={(event) => setDocSource(event.target.value)} /></div>
      <Button type="submit" size="sm" disabled={pending || !docSource.trim()}>Import Doc</Button>
    </form>
    {message && <p role="status" className="mt-2 text-sm">{message}</p>}

    <div className="mt-3">
      <Table className="min-w-[800px] text-xs">
        <TableHeader><TableRow>{columnLabels.map((label) =>
          <TableHead key={label} className="p-2">{label}</TableHead>)}</TableRow></TableHeader>
        <TableBody>{rows.map((row) => <TableRow key={row.id}>
          <TableCell className="p-2 align-top"><span className="font-medium">{row.title}</span>
            {row.import_source === 'auto' && <span className="ml-1 text-muted-foreground">(automatic import)</span>}<br />
            <span className="break-all text-muted-foreground">{row.drive_file_id}</span><br />
            Owner: {row.source_owner_email ?? 'Pending'}</TableCell>
          <TableCell className="p-2 align-top">{row.classification ?? 'Pending'}</TableCell>
          <TableCell className="p-2 align-top">{row.retention_rule === 'never' ? 'Never' : row.retention_until ?? 'Pending'}</TableCell>
          <TableCell className="p-2 align-top">{row.acl_checked_at ?? 'Pending'}</TableCell>
          <TableCell className="p-2 align-top">{row.approval_origin === 'auto' && row.decision === 'approved' ? 'Automatic folder policy' : row.reviewer_id ?? 'Pending'}</TableCell>
          <TableCell className="p-2 align-top font-medium">{row.decision}</TableCell>
          <TableCell className="p-2 align-top">{row.expires_at ?? (row.decision === 'approved' ? 'No expiry' : 'Pending')}</TableCell>
          <TableCell className="p-2 align-top">{row.revoked_at ?? '—'}</TableCell>
          <TableCell className="space-y-1 p-2 align-top">
            {row.decision === 'draft' && <Button type="button" variant="link" size="xs"
              onClick={() => void review(row)}>Review</Button>}
            {row.decision === 'approved' && <Button type="button" variant="destructive" size="xs"
              disabled={pending} onClick={() => setRevokeId(row.id)}>Revoke</Button>}
            <Button type="button" variant="outline" size="xs" disabled={pending}
              aria-label={`Re-import ${row.title}`}
              onClick={() => void act('POST', { source: row.drive_file_id })}>Re-import</Button>
          </TableCell>
        </TableRow>)}</TableBody>
      </Table>
      {rows.length === 0 && <p className="p-3 text-sm text-muted-foreground">No source imported.</p>}
    </div>

    {failures.length > 0 && <Card className="mt-4 p-3">
      <h3 className="font-medium">Docs needing intake attention ({failures.length})</h3>
      <p className="text-xs text-muted-foreground">Intake did not publish these Docs. The next daily scan retries them after the issue is fixed.</p>
      <Table className="mt-2 text-xs"><TableHeader><TableRow>
        <TableHead>Google Doc ID</TableHead><TableHead>Issue</TableHead><TableHead>Last attempt</TableHead>
      </TableRow></TableHeader><TableBody>{failures.map((failure) => <TableRow key={failure.drive_file_id}>
        <TableCell className="break-all">{failure.drive_file_id}</TableCell>
        <TableCell>{intakeErrorLabels[failure.error_code] ?? 'Import failed'}</TableCell>
        <TableCell>{failure.last_seen_at}</TableCell>
      </TableRow>)}</TableBody></Table>
    </Card>}

    {rows.filter((row) => row.id === selected).map((row) => <Card key={row.id} className="mt-4 p-3">
      <h3 className="font-medium">Review source passages and access</h3>
      <p className="text-xs text-muted-foreground">Source owner: {row.source_owner_email ?? 'Not available'}. Approval checks the required direct Google permission; chat checks the approved source version.</p>
      {detailPending && !detail && <p role="status" className="mt-3 text-sm">Checking Google Doc access...</p>}
      {detailError && <p role="alert" className="mt-3 text-sm">{detailError}</p>}
      {detail?.id === row.id && <>
      <details className="my-3 max-h-64 overflow-auto text-sm"><summary className="cursor-pointer">Read {detail.facts.length} imported passages</summary>
        {detail.facts.map((fact) => <p key={fact.id} className="my-2 whitespace-pre-wrap border-b pb-2"><strong>{fact.id}</strong> {fact.exactQuote}</p>)}
      </details>
      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-1"><Label htmlFor="bsb-retention-rule">Retention rule</Label>
          <Select value={form.retentionRule ?? 'pending'} onValueChange={(value) => setForm({ ...form, retentionRule: value })}>
            <SelectTrigger id="bsb-retention-rule"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="pending">Select rule</SelectItem>
              <SelectItem value="never">Never</SelectItem><SelectItem value="until">Until date</SelectItem></SelectContent>
          </Select>
        </div>
        {fields.filter(([key]) => key !== 'retentionUntil' || form.retentionRule === 'until')
          .map(([key, label]) => <div key={key} className="space-y-1">
            <Label htmlFor={`bsb-${key}`}>{label}</Label>
            <Input id={`bsb-${key}`} value={form[key] ?? ''}
              onChange={(event) => setForm({ ...form, [key]: event.target.value })} />
          </div>)}
      </div>
      <Button type="button" size="sm" className="mt-3" disabled={pending} onClick={() => approve(row.id)}>
        Approve with OpenAI
      </Button>
      </>}
    </Card>)}

    <Dialog open={revokeId !== null} onOpenChange={(open) => { if (!open) { setRevokeId(null); setRevokeReason(''); } }}>
      <DialogContent>
        <DialogHeader><DialogTitle>Revoke BSB source</DialogTitle>
          <DialogDescription>Chat access stops immediately after the server confirms revocation.</DialogDescription></DialogHeader>
        <div className="space-y-1"><Label htmlFor="bsb-revoke-reason">Reason for revocation</Label>
          <Textarea id="bsb-revoke-reason" showCounter={false} value={revokeReason}
            onChange={(event) => setRevokeReason(event.target.value)} /></div>
        <DialogFooter><Button type="button" variant="outline" onClick={() => setRevokeId(null)}>Cancel</Button>
          <Button type="button" variant="destructive" disabled={pending || !revokeReason.trim() || !revokeId}
            onClick={() => { if (revokeId) void act('PATCH', { id: revokeId, action: 'revoke', reason: revokeReason.trim() }); }}>
            Revoke source
          </Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </Card>;
}
