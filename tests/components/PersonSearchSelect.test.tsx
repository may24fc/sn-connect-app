import { PersonSearchSelect } from '@/components/people/PersonSearchSelect';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
global.fetch = fetchMock as unknown as typeof fetch;

function directoryResponse(entries: Array<{ user_id: string; full_name: string }>) {
  return {
    ok: true,
    json: async () => ({
      data: entries.map((entry) => ({
        ...entry,
        avatar_url: null,
        position: null,
        department_name: null,
        role: 'employee',
      })),
      pagination: { page: 1, pageSize: 25, total: entries.length, totalPages: 1 },
    }),
  };
}

function renderWithClient(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe('PersonSearchSelect', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('shows the saved person resolved by id', async () => {
    fetchMock.mockResolvedValue(directoryResponse([{ user_id: 'mgr-1', full_name: 'Ana Reyes' }]));

    renderWithClient(<PersonSearchSelect id="manager" value="mgr-1" onChange={vi.fn()} />);

    expect(await screen.findByText('Ana Reyes')).toBeTruthy();
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('user_ids=mgr-1');
  });

  it('does not query until opened when nothing is selected, then reports the chosen user', async () => {
    const onChange = vi.fn();
    fetchMock.mockResolvedValue(
      directoryResponse([
        { user_id: 'self', full_name: 'Self Person' },
        { user_id: 'mgr-2', full_name: 'Ben Cruz' },
      ])
    );

    renderWithClient(
      <PersonSearchSelect id="manager" value={null} onChange={onChange} excludeUserIds={['self']} />
    );

    expect(screen.getByText('Not assigned')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Choose' }));
    fireEvent.click(await screen.findByText('Ben Cruz'));

    expect(onChange).toHaveBeenCalledWith('mgr-2');
    // The person being edited is never offered as their own manager.
    await waitFor(() => expect(screen.queryByText('Self Person')).toBeNull());
  });

  it('with `accept`, reads every page and keeps only the accepted people (nobody is cut off by paging)', async () => {
    const page = (
      entries: Array<{ user_id: string; full_name: string; department_name: string }>,
      pageNumber: number
    ) => ({
      ok: true,
      json: async () => ({
        data: entries.map((entry) => ({
          ...entry,
          avatar_url: null,
          position: null,
          role: 'employee',
        })),
        pagination: { page: pageNumber, pageSize: 100, total: 150, totalPages: 2 },
      }),
    });
    // Page 1 holds only people outside the rule; the eligible person is on page 2.
    fetchMock.mockImplementation(async (url: string) =>
      String(url).includes('page=2')
        ? page(
            [{ user_id: 'p2', full_name: 'Jordan Blake', department_name: 'Digital Marketing' }],
            2
          )
        : page([{ user_id: 'p1', full_name: 'Sam Lee', department_name: 'Operations' }], 1)
    );

    const onChange = vi.fn();
    renderWithClient(
      <PersonSearchSelect
        id="rf"
        value={null}
        onChange={onChange}
        accept={(entry) => (entry.department_name ?? '').toLowerCase().includes('marketing')}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Choose' }));
    fireEvent.click(await screen.findByText('Jordan Blake'));

    expect(onChange).toHaveBeenCalledWith('p2');
    expect(
      fetchMock.mock.calls.map((call) => String(call[0])).some((url) => url.includes('page=2'))
    ).toBe(true);
    expect(screen.queryByText('Sam Lee')).toBeNull();
  });
});
