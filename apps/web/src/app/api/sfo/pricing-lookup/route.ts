import { getSfoPricingLookupContext } from '@/lib/sfo-xero-pricing/access';
import {
  getPricingHistory,
  getPricingSourceStatus,
  listPricingContactItems,
  listPricingItemCustomers,
  searchPricingContacts,
  searchPricingItems,
} from '@/lib/sfo-xero-pricing/repository';
import { type NextRequest, NextResponse } from 'next/server';

function response(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

function boundedText(value: string | null, maxLength = 100) {
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : null;
}

function pageNumber(value: string | null, fallback: number, maximum: number) {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number <= maximum ? number : null;
}

/** One authorized, read-only API for the contact-first fixture trial. */
export async function GET(request: NextRequest) {
  const context = await getSfoPricingLookupContext();
  if (!context.ok) return response({ error: context.error }, context.status);

  const params = request.nextUrl.searchParams;
  const view = params.get('view');
  const term = boundedText(params.get('q'), 80);
  const contactId = boundedText(params.get('contactId'));
  const itemCode = boundedText(params.get('itemCode'));
  const offset = pageNumber(params.get('offset'), 0, 10000);
  const limit = pageNumber(params.get('limit'), 20, 50);
  if (offset === null || limit === null || limit === 0) return response({ error: 'Invalid pagination' }, 400);

  try {
    switch (view) {
      case 'status':
        return response({ source: await getPricingSourceStatus(context) });
      case 'contacts':
        return term ? response({ contacts: await searchPricingContacts(context, term) }) : response({ error: 'q is required' }, 400);
      case 'items':
        if (contactId) return response({ items: await listPricingContactItems(context, contactId) });
        return term ? response({ items: await searchPricingItems(context, term) }) : response({ error: 'contactId or q is required' }, 400);
      case 'price':
        return contactId && itemCode
          ? response(await getPricingHistory(context, contactId, itemCode, offset, limit))
          : response({ error: 'contactId and itemCode are required' }, 400);
      case 'customers':
        return itemCode
          ? response(await listPricingItemCustomers(context, itemCode, offset, limit))
          : response({ error: 'itemCode is required' }, 400);
      default:
        return response({ error: 'Invalid view' }, 400);
    }
  } catch {
    return response({ error: 'Pricing lookup is unavailable' }, 503);
  }
}
