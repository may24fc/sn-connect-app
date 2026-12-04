import { toApiError } from '@/lib/api-error';

function filenameFromContentDisposition(header: string | null): string | null {
  const match = header?.match(/filename="?([^";]+)"?/i);
  return match?.[1]?.trim() || null;
}

/**
 * Downloads a file produced by an API route without navigating away, so failures
 * (401/403/429/500) can be shown in the page instead of as raw JSON in a tab.
 * Throws an `ApiError` carrying the route's `error` message.
 */
export async function downloadFromApi(url: string, fallbackFilename: string): Promise<void> {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw await toApiError(response, 'Download failed. Please try again.');

  const objectUrl = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download =
    filenameFromContentDisposition(response.headers.get('Content-Disposition')) ?? fallbackFilename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(objectUrl);
}
