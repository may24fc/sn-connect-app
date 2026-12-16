import {
  isCrmMarketingDepartment,
  isMarketingOrFinanceDepartment,
} from '@/lib/access/department-rules';
import { describe, expect, it } from 'vitest';

describe('isMarketingOrFinanceDepartment', () => {
  it.each([
    'Marketing',
    'Finance',
    'finance',
    'MARKETING',
    'Marketing & Sales',
    'Digital Marketing',
    'Finance and Accounting',
    '  Marketing  ',
  ])('accepts %j', (department) => {
    expect(isMarketingOrFinanceDepartment(department)).toBe(true);
  });

  it.each(['Operations', 'Human Resources', 'UHP', '', '   '])('rejects %j', (department) => {
    expect(isMarketingOrFinanceDepartment(department)).toBe(false);
  });

  it('rejects a missing department', () => {
    expect(isMarketingOrFinanceDepartment(null)).toBe(false);
    expect(isMarketingOrFinanceDepartment(undefined)).toBe(false);
  });
});

// The same cases as `crm_department_is_marketing` in
// tests/rls/uhp-crm-access-grants-set.rls.test.ts, so the picker and the trigger agree.
describe('isCrmMarketingDepartment (mirrors SQL crm_department_is_marketing)', () => {
  it.each([
    'Marketing',
    ' marketing ',
    'MARKETING',
    'Digital Marketing',
    'Sales and Marketing Operations',
  ])('accepts %j', (department) => {
    expect(isCrmMarketingDepartment(department)).toBe(true);
  });

  it.each(['Finance', 'Operations', 'Marketplace', 'Market', '', '   '])(
    'rejects %j',
    (department) => {
      expect(isCrmMarketingDepartment(department)).toBe(false);
    }
  );

  it('rejects a missing department (SQL NULL)', () => {
    expect(isCrmMarketingDepartment(null)).toBe(false);
    expect(isCrmMarketingDepartment(undefined)).toBe(false);
  });
});
