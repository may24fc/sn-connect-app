import { expenseKeys } from '@/hooks/useExpenses';
import { toApiError } from '@/lib/api-error';
import { downloadFromApi } from '@/lib/download';
import { requestInvalidate } from '@/lib/mutation-helpers';
import { stageFormDataFiles } from '@/lib/storage/stage-form-data';
import { useMutation, useQueryClient } from '@tanstack/react-query';

export interface ExpenseImportRowError {
  rowNumber: number;
  message: string;
}

export interface ExpenseImportSummary {
  importedCount: number;
  failedCount: number;
  totalRows: number;
  errors: Array<ExpenseImportRowError>;
}

/**
 * Uploads a CSV/XLSX file to `POST /api/expenses/import`.
 *
 * The route answers 207 when some rows fail, so a successful mutation can still
 * carry row errors — callers must surface `errors`, not just the row count.
 */
export function useImportExpenses() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (payload: {
      file: File;
      employeeId?: string | null;
    }): Promise<ExpenseImportSummary> => {
      const formData = new FormData();
      formData.append('file', payload.file);
      if (payload.employeeId) {
        formData.append('employeeId', payload.employeeId);
      }

      const response = await fetch('/api/expenses/import', {
        method: 'POST',
        body: await stageFormDataFiles(formData),
      });

      if (!response.ok && response.status !== 207) {
        throw await toApiError(response, 'Failed to import expenses');
      }

      const body = (await response.json()) as { data: ExpenseImportSummary };
      return body.data;
    },
    onSuccess: () => {
      requestInvalidate(queryClient, [expenseKeys.all]);
    },
  });
}

/** Downloads the expense import template; throws an `ApiError` with the server's message on failure. */
export function downloadExpenseImportTemplate(format: 'xlsx' | 'csv'): Promise<void> {
  return downloadFromApi(
    `/api/expenses/template?format=${format}`,
    `expense-import-template.${format}`
  );
}

/**
 * Downloads the consolidated monthly expense report.
 * `month` is `YYYY-MM`; omit it for the current month. Throws an `ApiError` on failure.
 */
export function downloadMonthlyExpenseReport(
  format: 'pdf' | 'json',
  month?: string
): Promise<void> {
  const params = new URLSearchParams({ format });
  if (month) {
    params.set('month', month);
  }
  return downloadFromApi(
    `/api/expenses/reports/monthly?${params.toString()}`,
    `expense-monthly-report.${format}`
  );
}
