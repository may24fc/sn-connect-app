/**
 * In-memory stand-in for the `telegram_ticket_delivery_events` table, covering only the
 * supabase-js chain the delivery code uses. A conditional `update` applies synchronously when
 * awaited, like a single SQL `UPDATE ... WHERE`, so two racing claims see one winner.
 */
export interface DeliveryRow {
  id: string;
  ticket_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'sending' | 'sent' | 'failed';
  attempts: number;
  last_error: string | null;
  telegram_message_id: number | null;
  sent_at: string | null;
  created_at: string;
  updated_at: string;
}

type Filter = (row: DeliveryRow) => boolean;

export function deliveryRow(overrides: Partial<DeliveryRow> & { id: string }): DeliveryRow {
  return {
    ticket_id: '00000000-0000-4000-8000-0000000000aa',
    event_type: 'in_progress',
    payload: { reference: 'AB12CD34', title: 'Printer offline', category: 'hardware' },
    status: 'pending',
    attempts: 0,
    last_error: null,
    telegram_message_id: null,
    sent_at: null,
    created_at: '2026-12-15T01:00:00.000Z',
    ...overrides,
    updated_at: overrides.updated_at ?? overrides.created_at ?? '2026-12-15T01:00:00.000Z',
  };
}

export function createDeliveryStore(initial: DeliveryRow[] = []) {
  const rows = initial.map((row) => ({ ...row }));
  let failNextSelect = false;
  const updateHooks: Array<(values: Partial<DeliveryRow>) => void> = [];
  const updateFailures: Array<{ match: (values: Partial<DeliveryRow>) => boolean; left: number }> =
    [];

  function builder() {
    const filters: Filter[] = [];
    let updateValues: Partial<DeliveryRow> | null = null;
    let limit = Number.POSITIVE_INFINITY;
    let ascending = true;

    const run = () => {
      if (failNextSelect && !updateValues) {
        failNextSelect = false;
        return { data: null, error: { code: 'XX000', message: 'boom' } };
      }
      if (updateValues) {
        const values = updateValues;
        for (const hook of updateHooks) hook(values);
        const failure = updateFailures.find((entry) => entry.left > 0 && entry.match(values));
        if (failure) {
          failure.left -= 1;
          return { data: null, error: { code: '57014', message: 'statement timeout' } };
        }
      }
      const matched = rows
        .filter((row) => filters.every((filter) => filter(row)))
        .sort((a, b) => (ascending ? 1 : -1) * a.created_at.localeCompare(b.created_at))
        .slice(0, limit);
      // Like the table's BEFORE UPDATE trigger, every write bumps `updated_at`.
      if (updateValues) {
        for (const row of matched) {
          Object.assign(row, updateValues, { updated_at: new Date().toISOString() });
        }
      }
      return { data: matched.map((row) => ({ ...row })), error: null };
    };

    const chain = {
      select: () => chain,
      update: (values: Partial<DeliveryRow>) => {
        updateValues = values;
        return chain;
      },
      eq: (column: keyof DeliveryRow, value: unknown) => {
        filters.push((row) => row[column] === value);
        return chain;
      },
      in: (column: keyof DeliveryRow, values: unknown[]) => {
        filters.push((row) => values.includes(row[column]));
        return chain;
      },
      lt: (column: keyof DeliveryRow, value: number | string) => {
        filters.push((row) => {
          const cell = row[column];
          return typeof value === 'string' ? String(cell) < value : Number(cell) < value;
        });
        return chain;
      },
      order: (_column: string, options: { ascending: boolean }) => {
        ascending = options.ascending;
        return chain;
      },
      limit: (count: number) => {
        limit = count;
        return chain;
      },
      maybeSingle: async () => {
        const result = run();
        return { data: result.data?.[0] ?? null, error: result.error };
      },
      // Lets `await query` resolve like a supabase-js builder; the store is a test double.
      // biome-ignore lint/suspicious/noThenProperty: mirrors the thenable supabase-js query builder
      then: <T>(resolve: (value: ReturnType<typeof run>) => T) =>
        Promise.resolve(run()).then(resolve),
    };
    return chain;
  }

  return {
    rows,
    client: {
      from: (table: string) => {
        if (table !== 'telegram_ticket_delivery_events')
          throw new Error(`Unexpected table ${table}`);
        return builder();
      },
    },
    failNextSelect: () => {
      failNextSelect = true;
    },
    /** Runs before every update is applied (for example to move a fake clock). */
    onUpdate: (hook: (values: Partial<DeliveryRow>) => void) => {
      updateHooks.push(hook);
    },
    /** The next `times` updates whose values satisfy `match` fail with a database error. */
    failUpdates: (match: (values: Partial<DeliveryRow>) => boolean, times: number) => {
      updateFailures.push({ match, left: times });
    },
  };
}
