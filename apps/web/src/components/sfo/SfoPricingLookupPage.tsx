'use client';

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
  PageTitle,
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
} from '@hr-portal/ui';
import { type FormEvent, useEffect, useState } from 'react';
import { type XeroCallbackResult, XeroConnectionPanel } from './XeroConnectionPanel';

type Source =
  | {
      sourceKind?: 'fixture';
      label: 'Sample data';
      loadedAt: string | null;
      coverageStart: string | null;
      coverageEnd: string | null;
      syncState: 'sample' | 'not-loaded' | 'simulated-failure' | 'fixture-error';
    }
  | {
      sourceKind: 'xero';
      label: 'Xero';
      displayName: string;
      loadedAt: string | null;
      coverageStart: string | null;
      coverageEnd: string | null;
      syncState: 'synced' | 'sync-failed';
    };
type Contact = { id: string; name: string };
type Item = { id: string; code: string; name: string | null };
type Evidence = {
  invoiceId: string;
  invoiceStatus: string;
  issueDate: string;
  currencyCode: string;
  lineId: string;
  quantity: string;
  unitAmount: string;
  discountRate: string | null;
  lineAmount: string;
  taxType: string;
  taxAmount: string;
  lineAmountType: string;
  creditEffect: 'known' | 'unknown';
  eligibleForHeadline: boolean;
};
type PriceResult = {
  source: Source;
  contact: Contact | null;
  item: Item | null;
  latestHistoricalPrice: Evidence | null;
  headlineLines: Evidence[];
  history: Evidence[];
  hasMore: boolean;
  historyIncomplete: boolean;
};
type CustomerPrice = {
  contactId: string;
  contactName: string;
  invoiceId: string;
  issueDate: string;
  currencyCode: string;
  unitAmount: string;
};

async function readLookup<T>(params: Record<string, string>): Promise<T> {
  const query = new URLSearchParams(params);
  const response = await fetch(`/api/sfo/pricing-lookup?${query}`, { cache: 'no-store' });
  if (!response.ok)
    throw new Error(
      response.status === 403
        ? 'You do not have access to this lookup.'
        : 'Could not load pricing data. Please try again.'
    );
  return response.json() as Promise<T>;
}

function dateLabel(value: string | null): string {
  if (!value) return 'Not loaded';
  const date = new Date(value.length === 10 ? `${value}T00:00:00Z` : value);
  return new Intl.DateTimeFormat('en-AU', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

function dateTimeLabel(value: string): string {
  return new Intl.DateTimeFormat('en-AU', { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(value)
  );
}

function money(currency: string, value: string): string {
  return `${currency} ${new Intl.NumberFormat('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(Number(value))}`;
}

function SourceBanner({ source }: { source: Source | null }) {
  if (!source)
    return (
      <output className="text-sm text-muted-foreground">Loading pricing source status…</output>
    );
  if (source.sourceKind === 'xero') {
    const failed = source.syncState === 'sync-failed';
    return (
      <div
        className={`rounded-lg border p-4 text-sm ${failed ? 'border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100' : 'bg-card'}`}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={failed ? 'warning' : 'secondary'}>Xero</Badge>
          <span className="font-medium">Historical invoice evidence from {source.displayName}</span>
        </div>
        <p className="mt-2 text-muted-foreground dark:text-inherit">
          Invoices from {source.coverageStart ? dateLabel(source.coverageStart) : 'unknown'} · Last
          successful import: {source.loadedAt ? dateTimeLabel(source.loadedAt) : 'never'}. Prices
          are past invoice amounts, not agreed customer prices. Credit notes are not yet linked.
        </p>
        {failed && (
          <p role="alert" className="mt-2 font-medium">
            The latest Xero import did not finish: results may be out of date.
          </p>
        )}
      </div>
    );
  }
  const warning = source.syncState !== 'sample';
  return (
    <div
      className={`rounded-lg border p-4 text-sm ${warning ? 'border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100' : 'bg-card'}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={warning ? 'warning' : 'secondary'}>{source.label}</Badge>
        <span className="font-medium">Historical invoice evidence for a local trial</span>
      </div>
      <p className="mt-2 text-muted-foreground dark:text-inherit">
        Sample coverage: {source.coverageStart ? dateLabel(source.coverageStart) : 'unknown'}–
        {source.coverageEnd ? dateLabel(source.coverageEnd) : 'unknown'} · Fixture loaded:{' '}
        {dateLabel(source.loadedAt)}. This is not a live Xero sync or an agreed customer price.
      </p>
      {warning && (
        <p role="alert" className="mt-2 font-medium">
          {source.syncState === 'simulated-failure'
            ? 'Simulated fixture failure: sample results may be incomplete.'
            : source.syncState === 'not-loaded'
              ? 'Sample data has not been loaded.'
              : 'Fixture source error: sample results may be incomplete.'}
        </p>
      )}
    </div>
  );
}

function EvidenceRow({ row }: { row: Evidence }) {
  return (
    <TableRow>
      <TableCell className="whitespace-nowrap">{dateLabel(row.issueDate)}</TableCell>
      <TableCell className="font-medium">{money(row.currencyCode, row.unitAmount)}</TableCell>
      <TableCell>
        {row.invoiceStatus}
        {!row.eligibleForHeadline && ' · excluded'}
      </TableCell>
      <TableCell className="min-w-36 break-words text-xs">{row.invoiceId}</TableCell>
      <TableCell>{row.quantity}</TableCell>
      <TableCell>{row.discountRate ? `${row.discountRate}%` : '—'}</TableCell>
      <TableCell>{money(row.currencyCode, row.lineAmount)}</TableCell>
      <TableCell>
        {row.taxType || '—'}
        {row.creditEffect === 'known' && (
          <span className="block font-medium text-amber-700 dark:text-amber-300">
            Known credit effect
          </span>
        )}
      </TableCell>
    </TableRow>
  );
}

export function SfoPricingLookupPage({
  xeroResult = null,
}: {
  xeroResult?: XeroCallbackResult | null;
}) {
  const [source, setSource] = useState<Source | null>(null);
  const [contactQuery, setContactQuery] = useState('');
  const [contacts, setContacts] = useState<Contact[] | null>(null);
  const [contact, setContact] = useState<Contact | null>(null);
  const [items, setItems] = useState<Item[] | null>(null);
  const [item, setItem] = useState<Item | null>(null);
  const [price, setPrice] = useState<PriceResult | null>(null);
  const [itemQuery, setItemQuery] = useState('');
  const [itemResults, setItemResults] = useState<Item[] | null>(null);
  const [itemCustomers, setItemCustomers] = useState<CustomerPrice[] | null>(null);
  const [searchedItem, setSearchedItem] = useState<Item | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sourceVersion, setSourceVersion] = useState(0);
  const isXero = source?.sourceKind === 'xero';
  const data = isXero ? 'Xero' : 'sample';

  // biome-ignore lint/correctness/useExhaustiveDependencies: sourceVersion re-reads the server-selected source.
  useEffect(() => {
    let mounted = true;
    readLookup<{ source: Source }>({ view: 'status' })
      .then((result) => {
        if (mounted) setSource(result.source);
      })
      .catch(() => {
        if (mounted) setError('Could not load the pricing source status.');
      });
    return () => {
      mounted = false;
    };
  }, [sourceVersion]);

  function resetForSourceChange() {
    setSource(null);
    setContacts(null);
    setContact(null);
    setItems(null);
    setItem(null);
    setPrice(null);
    setItemResults(null);
    setItemCustomers(null);
    setSearchedItem(null);
    setError(null);
    setSourceVersion((version) => version + 1);
  }

  async function searchContacts(event: FormEvent) {
    event.preventDefault();
    if (!contactQuery.trim()) return;
    setBusy(true);
    setError(null);
    setContact(null);
    setItems(null);
    setItem(null);
    setPrice(null);
    try {
      const result = await readLookup<{ contacts: Contact[] }>({
        view: 'contacts',
        q: contactQuery.trim(),
      });
      setContacts(result.contacts);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function chooseContact(selected: Contact) {
    setContact(selected);
    setItems(null);
    setItem(null);
    setPrice(null);
    setBusy(true);
    setError(null);
    try {
      const result = await readLookup<{ items: Item[] }>({ view: 'items', contactId: selected.id });
      setItems(result.items);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function chooseItem(selected: Item) {
    if (!contact) return;
    setItem(selected);
    setPrice(null);
    setBusy(true);
    setError(null);
    try {
      const result = await readLookup<PriceResult>({
        view: 'price',
        contactId: contact.id,
        itemCode: selected.code,
        limit: '50',
      });
      setPrice(result);
      setSource(result.source);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function searchItems(event: FormEvent) {
    event.preventDefault();
    if (!itemQuery.trim()) return;
    setBusy(true);
    setError(null);
    setSearchedItem(null);
    setItemCustomers(null);
    try {
      const result = await readLookup<{ items: Item[] }>({ view: 'items', q: itemQuery.trim() });
      setItemResults(result.items);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function chooseSearchedItem(selected: Item) {
    setSearchedItem(selected);
    setItemCustomers(null);
    setBusy(true);
    setError(null);
    try {
      const result = await readLookup<{ customers: CustomerPrice[] }>({
        view: 'customers',
        itemCode: selected.code,
        limit: '10',
      });
      setItemCustomers(result.customers);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6">
      <div>
        <PageTitle>SFO pricing lookup</PageTitle>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
          Find the unit amount a customer was billed on past sales invoices. Check the invoice date,
          status, discount, tax, and currency before using it to prepare a new invoice.
        </p>
      </div>
      <SourceBanner source={source} />
      <XeroConnectionPanel result={xeroResult} onLookupSourceChange={resetForSourceChange} />
      {error && (
        <div
          role="alert"
          className="rounded-lg border border-rose-300 bg-rose-50 p-4 text-sm text-rose-800 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-200"
        >
          {error}
        </div>
      )}
      <Tabs defaultValue="contact" className="space-y-5">
        <TabsList className="grid w-full max-w-md grid-cols-2">
          <TabsTrigger value="contact">By customer</TabsTrigger>
          <TabsTrigger value="item">By item</TabsTrigger>
        </TabsList>
        <TabsContent value="contact" className="space-y-5">
          <Card>
            <CardHeader>
              <CardTitle>1. Find a customer</CardTitle>
              <CardDescription>
                Search the {data} contact list, then choose a product they bought.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form
                onSubmit={searchContacts}
                className="flex flex-col gap-3 sm:flex-row sm:items-end"
              >
                <div className="min-w-0 flex-1 space-y-2">
                  <Label htmlFor="pricing-contact-search">Customer name</Label>
                  <Input
                    id="pricing-contact-search"
                    value={contactQuery}
                    onChange={(event) => setContactQuery(event.target.value)}
                    placeholder={isXero ? 'Customer name' : 'Sample Customer A'}
                    maxLength={80}
                  />
                </div>
                <Button type="submit" disabled={busy || !contactQuery.trim()}>
                  Search customers
                </Button>
              </form>
              {contacts && (
                <div className="mt-4 space-y-2" aria-live="polite">
                  {contacts.length ? (
                    contacts.map((candidate) => (
                      <Button
                        key={candidate.id}
                        variant={contact?.id === candidate.id ? 'secondary' : 'outline'}
                        className="mr-2 max-w-full whitespace-normal text-left"
                        onClick={() => chooseContact(candidate)}
                        disabled={busy}
                      >
                        {candidate.name}
                      </Button>
                    ))
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      No matching {data} customers.{' '}
                      {isXero
                        ? 'Only customers on imported invoices or in the Xero contact list appear.'
                        : 'This does not mean Xero has no past sales.'}
                    </p>
                  )}
                </div>
              )}
            </CardContent>
          </Card>
          {contact && (
            <Card>
              <CardHeader>
                <CardTitle>2. Choose a product for {contact.name}</CardTitle>
                <CardDescription>
                  Only items on this customer's approved or paid {data} invoices appear here.
                </CardDescription>
              </CardHeader>
              <CardContent>
                {items === null ? (
                  <output className="text-sm text-muted-foreground">Loading products…</output>
                ) : items.length ? (
                  <div className="flex flex-wrap gap-2">
                    {items.map((candidate) => (
                      <Button
                        key={candidate.id}
                        variant={item?.id === candidate.id ? 'secondary' : 'outline'}
                        className="h-auto max-w-full whitespace-normal py-2 text-left"
                        disabled={busy}
                        onClick={() => chooseItem(candidate)}
                      >
                        {candidate.code}
                        <span className="text-xs font-normal text-muted-foreground">
                          {candidate.name}
                        </span>
                      </Button>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    No approved or paid {data} product lines for this customer.
                  </p>
                )}
              </CardContent>
            </Card>
          )}
          {item && (
            <Card>
              <CardHeader>
                <CardTitle>Historical billed price · {item.code}</CardTitle>
                <CardDescription>
                  Invoice unit amount, before any discount. It is evidence from a past invoice, not
                  a current agreed price.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-5">
                {price === null ? (
                  <output className="text-sm text-muted-foreground">
                    Loading invoice history…
                  </output>
                ) : price.latestHistoricalPrice ? (
                  <>
                    <div className="rounded-lg border bg-muted/40 p-4">
                      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        Latest approved or paid invoice
                      </p>
                      <p className="mt-1 text-2xl font-bold">
                        {money(
                          price.latestHistoricalPrice.currencyCode,
                          price.latestHistoricalPrice.unitAmount
                        )}
                      </p>
                      <p className="mt-1 text-sm text-muted-foreground">
                        {dateLabel(price.latestHistoricalPrice.issueDate)} ·{' '}
                        {price.latestHistoricalPrice.invoiceStatus} ·{' '}
                        {price.latestHistoricalPrice.invoiceId}
                      </p>
                      {price.headlineLines.length > 1 && (
                        <p className="mt-2 text-sm font-medium text-amber-700 dark:text-amber-300">
                          This invoice has {price.headlineLines.length} separate lines for this
                          item. Review each line below.
                        </p>
                      )}
                    </div>
                    <div>
                      <h3 className="mb-3 font-semibold">Invoice line history</h3>
                      <div className="hidden overflow-x-auto rounded-lg border md:block">
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead>Date</TableHead>
                              <TableHead>Unit amount</TableHead>
                              <TableHead>Status</TableHead>
                              <TableHead>Invoice</TableHead>
                              <TableHead>Qty</TableHead>
                              <TableHead>Discount</TableHead>
                              <TableHead>Line amount</TableHead>
                              <TableHead>Tax / credit</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {price.history.map((row) => (
                              <EvidenceRow key={row.lineId} row={row} />
                            ))}
                          </TableBody>
                        </Table>
                      </div>
                      <div className="space-y-3 md:hidden">
                        {price.history.map((row) => (
                          <div key={row.lineId} className="rounded-lg border p-3 text-sm">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <strong>{money(row.currencyCode, row.unitAmount)}</strong>
                              <Badge variant={row.eligibleForHeadline ? 'secondary' : 'warning'}>
                                {row.invoiceStatus}
                                {!row.eligibleForHeadline && ' · excluded'}
                              </Badge>
                            </div>
                            <p className="mt-2 text-muted-foreground">
                              {dateLabel(row.issueDate)} · {row.invoiceId}
                            </p>
                            <p className="mt-1">
                              Qty {row.quantity} · Discount{' '}
                              {row.discountRate ? `${row.discountRate}%` : '—'} · Line{' '}
                              {money(row.currencyCode, row.lineAmount)}
                            </p>
                            <p className="mt-1">
                              {row.taxType || 'Tax not recorded'}
                              {row.creditEffect === 'known' && ' · Known credit effect'}
                            </p>
                          </div>
                        ))}
                      </div>
                      {(price.hasMore || price.historyIncomplete) && (
                        <p className="mt-3 text-sm text-amber-700 dark:text-amber-300">
                          More history may exist beyond these {data} rows. Do not treat them as
                          complete Xero history.
                        </p>
                      )}
                    </div>
                  </>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    No approved or paid {data} invoice price for this customer and item. This does
                    not rule out a past sale in Xero.
                  </p>
                )}
              </CardContent>
            </Card>
          )}
        </TabsContent>
        <TabsContent value="item" className="space-y-5">
          <Card>
            <CardHeader>
              <CardTitle>Find an item</CardTitle>
              <CardDescription>
                Secondary view: see the latest {data} invoice per distinct customer.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={searchItems} className="flex flex-col gap-3 sm:flex-row sm:items-end">
                <div className="min-w-0 flex-1 space-y-2">
                  <Label htmlFor="pricing-item-search">Item code or name</Label>
                  <Input
                    id="pricing-item-search"
                    value={itemQuery}
                    onChange={(event) => setItemQuery(event.target.value)}
                    placeholder={isXero ? 'Item code' : 'SAMPLE-ITEM-01'}
                    maxLength={80}
                  />
                </div>
                <Button type="submit" disabled={busy || !itemQuery.trim()}>
                  Search items
                </Button>
              </form>
              {itemResults && (
                <div className="mt-4 flex flex-wrap gap-2" aria-live="polite">
                  {itemResults.length ? (
                    itemResults.map((candidate) => (
                      <Button
                        key={candidate.id}
                        variant={searchedItem?.id === candidate.id ? 'secondary' : 'outline'}
                        onClick={() => chooseSearchedItem(candidate)}
                        disabled={busy}
                      >
                        {candidate.code}
                      </Button>
                    ))
                  ) : (
                    <p className="text-sm text-muted-foreground">No matching {data} items.</p>
                  )}
                </div>
              )}
            </CardContent>
          </Card>
          {searchedItem && (
            <Card>
              <CardHeader>
                <CardTitle>Customers for {searchedItem.code}</CardTitle>
                <CardDescription>
                  One latest eligible invoice per customer. Open a customer above for full line
                  history.
                </CardDescription>
              </CardHeader>
              <CardContent>
                {itemCustomers === null ? (
                  <output className="text-sm text-muted-foreground">Loading customers…</output>
                ) : itemCustomers.length ? (
                  <div className="space-y-3">
                    {itemCustomers.map((row) => (
                      <div
                        key={row.contactId}
                        className="flex flex-col gap-1 rounded-lg border p-3 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div>
                          <p className="font-medium">{row.contactName}</p>
                          <p className="text-sm text-muted-foreground">
                            {dateLabel(row.issueDate)} · {row.invoiceId}
                          </p>
                        </div>
                        <strong>{money(row.currencyCode, row.unitAmount)}</strong>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    No approved or paid {data} invoices for this item.
                  </p>
                )}
              </CardContent>
            </Card>
          )}
        </TabsContent>
      </Tabs>
    </main>
  );
}
