import { RedactingSpanExporter } from '@/lib/observability/redacting-span-exporter';
import { registerOTel } from '@vercel/otel';

export async function register() {
  if (!process.env.LANGWATCH_API_KEY || process.env.NEXT_RUNTIME !== 'nodejs') {
    return;
  }

  const { LangWatchExporter } = await import('langwatch/observability');

  registerOTel({
    serviceName: 'sn-connect-web',
    // Every span goes through the redacting exporter: fetch URLs carry Supabase filter values,
    // server spans carry the request's query string, storage URLs carry object keys.
    traceExporter: new RedactingSpanExporter(
      new LangWatchExporter({
        apiKey: process.env.LANGWATCH_API_KEY,
      })
    ),
  });
}
