import { newUhpImportRow, newUhpImportSheetRows } from '@/components/uhp/import/rows';
import { describe, expect, it } from 'vitest';

// Cleanup runs once, when a review row is built, from either source (CSV or OCR).
describe('review rows clean the email when they are built', () => {
  const messy = ' MAILTO:<Jane.Doe@Example.COM>; bob@example.com ';

  it('cleans a spreadsheet row, leaving name and phone as parsed', () => {
    const [row] = newUhpImportSheetRows([
      { name: 'Jane Doe', phone: '0412 345 678', email: messy },
    ]);
    expect(row).toMatchObject({
      name: 'Jane Doe',
      phone: '0412 345 678',
      email: 'Jane.Doe@example.com',
    });
  });

  it('cleans an OCR row', () => {
    const row = newUhpImportRow(
      { id: 'f1', order: 0 },
      { name: 'Jane Doe', phone: null, email: messy },
      'blob:preview'
    );
    expect(row.email).toBe('Jane.Doe@example.com');
  });

  it('turns a missing OCR email into an empty string', () => {
    const row = newUhpImportRow(
      { id: 'f1', order: 0 },
      { name: 'Jane Doe', phone: null, email: null },
      'blob:preview'
    );
    expect(row.email).toBe('');
  });

  it('starts every new row with no approval', () => {
    const [sheet] = newUhpImportSheetRows([{ name: 'Jane', phone: '', email: 'jane@example' }]);
    expect(sheet?.emailApproved ?? false).toBe(false);
  });
});
