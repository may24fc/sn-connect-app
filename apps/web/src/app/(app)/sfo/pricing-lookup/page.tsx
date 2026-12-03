import { SfoPricingLookupPage } from '@/components/sfo/SfoPricingLookupPage';
import type { XeroCallbackResult } from '@/components/sfo/XeroConnectionPanel';
import { getSfoPricingLookupContext } from '@/lib/sfo-xero-pricing/access';
import { notFound, redirect } from 'next/navigation';

export const dynamic = 'force-dynamic';

const XERO_RESULTS: readonly XeroCallbackResult[] = [
  'connected',
  'denied',
  'invalid-state',
  'no-organisation',
  'failed',
  'not-configured',
];

export default async function PricingLookupPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const context = await getSfoPricingLookupContext();
  if (!context.ok) {
    if (context.status === 401) redirect('/login');
    if (context.status === 403) notFound();
    throw new Error('Could not check pricing lookup access');
  }
  const xero = (await searchParams).xero;
  const xeroResult = XERO_RESULTS.find((value) => value === xero) ?? null;
  return <SfoPricingLookupPage xeroResult={xeroResult} />;
}
