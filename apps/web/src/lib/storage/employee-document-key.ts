import { isRecordStorageKey } from './record-storage-key';

export const EMPLOYEE_DOCUMENTS_BUCKET = 'employee-documents';

export const EMPLOYEE_DOCUMENT_TYPES = [
  'contract',
  'id',
  'certificate',
  'performance_review',
  'resume',
  'medical_record',
  'tax_document',
  'nda',
  'handbook_acknowledgment',
  'other',
] as const;

export type EmployeeDocumentType = (typeof EMPLOYEE_DOCUMENT_TYPES)[number];

/**
 * True only for a key in the shape the document upload route issues:
 * `<employeeId>/<document type>/<file name>`, every segment checked by
 * `isRecordStorageKey`. Pass `documentType` to require that exact folder;
 * omit it to accept any known type folder (a row's type can change after upload).
 */
export function isEmployeeDocumentKey(
  key: unknown,
  employeeId: string,
  documentType?: EmployeeDocumentType
): key is string {
  const types = documentType ? [documentType] : EMPLOYEE_DOCUMENT_TYPES;
  return types.some((type) => isRecordStorageKey(key, [employeeId, type]));
}
