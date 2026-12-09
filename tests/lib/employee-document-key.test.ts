import { randomUUID } from 'node:crypto';
import {
  buildEmployeeDocumentKey,
  EMPLOYEE_DOCUMENT_TYPES,
  isEmployeeDocumentKey,
} from '@/lib/storage/employee-document-key';
import { resolveOwnedEmployeeDocument } from '@/lib/storage/employee-document.server';
import { describe, expect, it, vi } from 'vitest';

const EMPLOYEE = randomUUID();
const OTHER_EMPLOYEE = randomUUID();
const ISSUED = `${EMPLOYEE}/contract/1767225600000_Signed_contract.pdf`;

describe('buildEmployeeDocumentKey', () => {
  it('builds `<employee>/<type>/<timestamp>_<sanitized name>`', () => {
    expect(buildEmployeeDocumentKey(EMPLOYEE, 'contract', 'My File (1).PDF', 1700)).toBe(
      `${EMPLOYEE}/contract/1700_My_File__1_.PDF`
    );
  });

  it('issues keys its own check accepts, for every document type', () => {
    for (const type of EMPLOYEE_DOCUMENT_TYPES) {
      const key = buildEmployeeDocumentKey(EMPLOYEE, type, '../../x y.pdf');
      expect(isEmployeeDocumentKey(key, EMPLOYEE, type), key).toBe(true);
      expect(isEmployeeDocumentKey(key, OTHER_EMPLOYEE)).toBe(false);
    }
  });

  it('refuses an employee id that is not one safe segment', () => {
    expect(() => buildEmployeeDocumentKey('../x', 'other', 'a.pdf')).toThrow();
    expect(() => buildEmployeeDocumentKey('', 'other', 'a.pdf')).toThrow();
  });
});

describe('isEmployeeDocumentKey', () => {
  it('accepts the key shape the upload route issues, in every type folder', () => {
    for (const type of EMPLOYEE_DOCUMENT_TYPES) {
      const key = `${EMPLOYEE}/${type}/1700_My_File__1_.PDF`;
      expect(isEmployeeDocumentKey(key, EMPLOYEE), key).toBe(true);
      expect(isEmployeeDocumentKey(key, EMPLOYEE, type), key).toBe(true);
    }
    expect(isEmployeeDocumentKey(`${EMPLOYEE}/other/1_a..b.pdf`, EMPLOYEE)).toBe(true);
  });

  it('requires the named type folder when one is given', () => {
    expect(isEmployeeDocumentKey(ISSUED, EMPLOYEE, 'other')).toBe(false);
  });

  it('rejects keys outside the employee folder or in any other shape', () => {
    const name = '1_doc.pdf';
    const rejected = [
      `${OTHER_EMPLOYEE}/other/${name}`,
      `${EMPLOYEE}/${name}`,
      `${EMPLOYEE}/unknown/${name}`,
      `${EMPLOYEE}/other/nested/${name}`,
      `${EMPLOYEE}/other/../${OTHER_EMPLOYEE}/other/${name}`,
      `${EMPLOYEE}/other/..`,
      `${EMPLOYEE}/other/.`,
      `${EMPLOYEE}/%2e%2e/${OTHER_EMPLOYEE}/${name}`,
      `${EMPLOYEE}/other/%2e%2e`,
      `${EMPLOYEE}/other/..%2f${name}`,
      `${EMPLOYEE}\\other\\${name}`,
      `${EMPLOYEE}/other//${name}`,
      `${EMPLOYEE}/other/`,
      `/${EMPLOYEE}/other/${name}`,
      '',
    ];
    for (const key of rejected) expect(isEmployeeDocumentKey(key, EMPLOYEE), key).toBe(false);
    expect(isEmployeeDocumentKey(null, EMPLOYEE)).toBe(false);
  });
});

type Row = {
  id: string;
  employee_id: string;
  file_path: string;
  file_name: string;
  mime_type: string;
};

function adminReturning(result: { data: Row | null; error: { message: string } | null }) {
  const query = {
    select: () => query,
    eq: () => query,
    is: () => query,
    maybeSingle: async () => result,
  };
  return { from: vi.fn(() => query) } as unknown as Parameters<
    typeof resolveOwnedEmployeeDocument
  >[0];
}

function row(overrides: Partial<Row> = {}): Row {
  return {
    id: randomUUID(),
    employee_id: EMPLOYEE,
    file_path: ISSUED,
    file_name: 'Signed contract.pdf',
    mime_type: 'application/pdf',
    ...overrides,
  };
}

describe('resolveOwnedEmployeeDocument', () => {
  it('returns a document owned by the employee with a key in their folder', async () => {
    const doc = row();
    const result = await resolveOwnedEmployeeDocument(
      adminReturning({ data: doc, error: null }),
      doc.id,
      EMPLOYEE
    );
    expect(result).toEqual({
      ok: true,
      document: {
        id: doc.id,
        filePath: ISSUED,
        fileName: 'Signed contract.pdf',
        mimeType: 'application/pdf',
      },
    });
  });

  it("refuses another employee's document", async () => {
    const doc = row({
      employee_id: OTHER_EMPLOYEE,
      file_path: `${OTHER_EMPLOYEE}/other/1_doc.pdf`,
    });
    const result = await resolveOwnedEmployeeDocument(
      adminReturning({ data: doc, error: null }),
      doc.id,
      EMPLOYEE
    );
    expect(result).toEqual({ ok: false, reason: 'not_owned' });
  });

  it('refuses an owned row whose key leaves the employee folder', async () => {
    for (const filePath of [
      `${EMPLOYEE}/other/../${OTHER_EMPLOYEE}/other/1_doc.pdf`,
      `${EMPLOYEE}/%2e%2e/${OTHER_EMPLOYEE}/1_doc.pdf`,
      `${OTHER_EMPLOYEE}/other/1_doc.pdf`,
    ]) {
      const doc = row({ file_path: filePath });
      const result = await resolveOwnedEmployeeDocument(
        adminReturning({ data: doc, error: null }),
        doc.id,
        EMPLOYEE
      );
      expect(result).toEqual({ ok: false, reason: 'not_owned' });
    }
  });

  it('reports missing rows and lookup failures separately', async () => {
    expect(
      await resolveOwnedEmployeeDocument(adminReturning({ data: null, error: null }), 'x', EMPLOYEE)
    ).toEqual({ ok: false, reason: 'not_found' });
    expect(
      await resolveOwnedEmployeeDocument(
        adminReturning({ data: null, error: { message: 'boom' } }),
        'x',
        EMPLOYEE
      )
    ).toEqual({ ok: false, reason: 'lookup_failed' });
  });
});
