import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@hr-portal/ui';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

function renderItem(checked: boolean | 'indeterminate') {
  render(
    <DropdownMenu open modal={false}>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuCheckboxItem checked={checked}>Select all</DropdownMenuCheckboxItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  return screen.getByRole('menuitemcheckbox', { name: 'Select all' });
}

describe('DropdownMenuCheckboxItem', () => {
  it('shows a minus and aria-checked="mixed" when indeterminate', () => {
    const item = renderItem('indeterminate');
    expect(item).toHaveAttribute('aria-checked', 'mixed');
    expect(item.querySelector('svg.lucide-minus')).not.toBeNull();
    expect(item.querySelector('svg.lucide-check')).toBeNull();
  });

  it('keeps the check for a checked item (existing callers unchanged)', () => {
    const item = renderItem(true);
    expect(item).toHaveAttribute('aria-checked', 'true');
    expect(item.querySelector('svg.lucide-check')).not.toBeNull();
    expect(item.querySelector('svg.lucide-minus')).toBeNull();
  });

  it('shows no indicator when unchecked', () => {
    const item = renderItem(false);
    expect(item).toHaveAttribute('aria-checked', 'false');
    expect(item.querySelector('svg')).toBeNull();
  });
});
