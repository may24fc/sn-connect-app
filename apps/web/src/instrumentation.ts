import { RedactingSpanExporter } from '@/lib/observability/redacting-span-exporter';
import { registerOTel } from '@vercel/otel';

export async function register() {
  if (!process.env.LANGWATCH_API_KEY || process.env.NEXT_RUNTIME !== 'nodejs') {
    return;
  }

  const { FilterableBatchSpanProcessor, LangWatchExporter } = await import(
    'langwatch/observability'
  );

  registerOTel({
    serviceName: 'sn-connect-web',
    // The only way a span leaves the process is through the redacting exporter. Passing
    // `spanProcessors` is what turns off @vercel/otel's default `auto` processors, which would
    // otherwise also export the original, unredacted span: to the Vercel runtime (Observability
    // and trace drains), to a local collector when VERCEL_OTEL_ENDPOINTS is set, and to an OTLP
    // collector when OTEL_EXPORTER_OTLP_ENDPOINT is set. Do not add `traceExporter` or another
    // processor here without wrapping its exporter in RedactingSpanExporter.
    // The empty filter list leaves LangWatch's own filtering (HTTP request spans) to its exporter.
    spanProcessors: [
      new FilterableBatchSpanProcessor(
        new RedactingSpanExporter(new LangWatchExporter({ apiKey: process.env.LANGWATCH_API_KEY })),
        []
      ),
    ],
  });
}
