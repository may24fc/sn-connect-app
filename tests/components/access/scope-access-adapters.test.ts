import { crmAccessAdapter } from '@/components/admin/CrmAccessManagerDialog';
import { uhpAccessAdapter } from '@/components/uhp/UhpAccessManagerDialog';
import { describe, expect, it } from 'vitest';

// The dialog lowercases `subject` mid-sentence unless `inlineSubject` is set, which would
// read "will lose all uhp access" / "Failed to update crm access".
describe('UHP and CRM access adapters', () => {
  it.each([
    ['UHP', uhpAccessAdapter, 'UHP access'],
    ['CRM', crmAccessAdapter, 'CRM access'],
  ])('%s keeps its acronym mid-sentence', (_name, adapter, expected) => {
    expect(adapter.subject).toBe(expected);
    expect(adapter.inlineSubject).toBe(expected);
  });
});
