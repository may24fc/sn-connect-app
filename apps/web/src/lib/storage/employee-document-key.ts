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

export function isEmployeeDocumentType(value: unknown): value is EmployeeDocumentType {
  return (EMPLOYEE_DOCUMENT_TYPES as ReadonlyArray<unknown>).includes(value);
}

/**
 * Builds the key for an employee document: `<employeeId>/<document type>/<timestamp>_<name>`,
 * with the name reduced to `[A-Za-z0-9.-]` (anything else becomes `_`). The only producer of
 * these keys; `isEmployeeDocumentKey` is its inverse. Pass the employee id from the authorised
 * database row, never from the request.
 */
export function buildEmployeeDocumentKey(
  employeeId: string,
  documentType: EmployeeDocumentType,
  fileName: string,
  timestamp: number = Date.now()
): string {
  const key = `${employeeId}/${documentType}/${timestamp}_${fileName.replace(/[^a-zA-Z0-9.-]/g, '_')}`;
  if (!isEmployeeDocumentKey(key, employeeId, documentType)) {
    throw new Error('Invalid employee document key');
  }
  return key;
}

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
