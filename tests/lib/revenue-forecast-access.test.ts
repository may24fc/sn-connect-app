import { isMarketingOrFinanceDepartment } from '@/lib/revenue-forecast-access';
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
