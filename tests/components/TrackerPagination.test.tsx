import { TrackerPagination } from '@/components/data-display/TrackerPagination';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

describe('TrackerPagination', () => {
  it('shows the shared page indicator and disables the first-page boundary', () => {
    render(<TrackerPagination page={1} totalPages={3} onPageChange={vi.fn()} />);

    expect(screen.getByRole('navigation', { name: 'Pagination' })).toBeInTheDocument();
    expect(screen.getByText('1 / 3')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();
  });

  it('moves one page at a time and stops at the last page', () => {
    const onPageChange = vi.fn();
    const { rerender } = render(
      <TrackerPagination page={2} totalPages={3} onPageChange={onPageChange} />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    expect(onPageChange).toHaveBeenLastCalledWith(1);
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(onPageChange).toHaveBeenLastCalledWith(3);

    rerender(<TrackerPagination page={3} totalPages={3} onPageChange={onPageChange} />);
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
  });

  it('disables both controls while loading', () => {
    render(<TrackerPagination page={2} totalPages={3} onPageChange={vi.fn()} isLoading />);

    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
  });
});
