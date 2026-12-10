import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';

// Placeholder: passes every span through unchanged. The redaction follows in the next commit.
export class RedactingSpanExporter implements SpanExporter {
  constructor(private readonly inner: SpanExporter) {}

  export(spans: Array<ReadableSpan>, resultCallback: Parameters<SpanExporter['export']>[1]): void {
    this.inner.export(spans, resultCallback);
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve();
  }
}
