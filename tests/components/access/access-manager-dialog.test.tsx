import {
  type AccessGrantsState,
  type AccessManagerAdapter,
  AccessManagerDialog,
  type AccessSaveInput,
} from '@/components/access/AccessManagerDialog';
import { ToastProvider } from '@hr-portal/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
global.fetch = fetchMock as unknown as typeof fetch;

const JORDAN = {
  user_id: '22222222-2222-4222-8222-222222222222',
  full_name: 'Jordan Blake',
  email: 'jordan.blake@example.com',
  avatar_url: null,
  position: 'Analyst',
  department_name: 'Marketing',
  role: 'employee',
};

const ALEX = {
  userId: '11111111-1111-4111-8111-111111111111',
  fullName: 'Alex Rivera',
  email: 'alex.rivera@example.com',
  avatarUrl: null,
  role: 'employee',
  position: 'Analyst',
  departmentName: 'Marketing',
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function adapterWith(
  state: AccessGrantsState,
  save: (input: AccessSaveInput) => Promise<void>,
  extra: Partial<AccessManagerAdapter> = {}
): AccessManagerAdapter {
  return {
    title: 'Manage test access',
    description: 'A test adapter.',
    subject: 'Test access',
    noun: { singular: 'platform', plural: 'platforms' },
    eligibility: { roles: ['employee', 'associate'] },
    useGrants: () => state,
    useSave: () => save,
    ...extra,
  };
}

function renderDialog(adapter: AccessManagerAdapter) {
  const onOpenChange = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AccessManagerDialog adapter={adapter} open onOpenChange={onOpenChange} />
      </ToastProvider>
    </QueryClientProvider>
  );
  return { onOpenChange };
}

function pressEscape() {
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape', code: 'Escape' });
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: [JORDAN],
      pagination: { page: 1, pageSize: 25, total: 1, totalPages: 1 },
    }),
  });
});

describe('closing the access manager while a write is in flight', () => {
  it('single-scope: refuses to close, says why, and closes once the write has finished', async () => {
    const save = deferred();
    const { onOpenChange } = renderDialog(
      adapterWith(
        { data: { people: [] }, isLoading: false, error: null, reload: async () => true },
        () => save.promise,
        { subject: 'ATS access' }
      )
    );

    fireEvent.click(screen.getByRole('button', { name: 'Choose' }));
    fireEvent.click(await screen.findByText('Jordan Blake'));
    fireEvent.click(await screen.findByRole('button', { name: 'Grant access' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Grant access' })).toBeDisabled()
    );

    pressEscape();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Saving access\. You can close this once it has finished/)
    ).toBeTruthy();
    // No "Discard unsaved changes?" prompt either: nothing may be thrown away mid-write.
    expect(screen.queryByText('Discard unsaved changes?')).toBeNull();

    await act(async () => {
      save.resolve();
    });
    await waitFor(() =>
      expect(screen.queryByText(/Saving access\. You can close this/)).toBeNull()
    );

    pressEscape();
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('multi-scope (the Ad Spend shape): the same, for a row saving a flag change', async () => {
    const save = deferred();
    const state: AccessGrantsState = {
      data: {
        scopes: [{ id: 'meta', label: 'Meta Ads' }],
        people: [
          {
            ...ALEX,
            version: 'a'.repeat(32),
            grants: [{ scopeId: 'meta', flags: { canSubmit: true, canViewOverview: true } }],
          },
        ],
      },
      isLoading: false,
      error: null,
      reload: async () => true,
    };
    const { onOpenChange } = renderDialog(
      adapterWith(state, () => save.promise, {
        flags: [
          { key: 'canSubmit', label: 'Add entries' },
          { key: 'canViewOverview', label: 'See overview' },
        ],
      })
    );

    fireEvent.click(screen.getByLabelText('Meta Ads: Add entries'));
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled());

    pressEscape();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Saving access\. You can close this once it has finished/)
    ).toBeTruthy();

    await act(async () => {
      save.resolve();
    });
    await waitFor(() =>
      expect(screen.queryByText(/Saving access\. You can close this/)).toBeNull()
    );
    pressEscape();
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('still asks "Discard unsaved changes?" when nothing is in flight', async () => {
    const { onOpenChange } = renderDialog(
      adapterWith(
        { data: { people: [] }, isLoading: false, error: null, reload: async () => true },
        async () => undefined
      )
    );
    fireEvent.click(screen.getByRole('button', { name: 'Choose' }));
    fireEvent.click(await screen.findByText('Jordan Blake'));
    await screen.findByRole('button', { name: 'Grant access' });

    pressEscape();
    expect(await screen.findByText('Discard unsaved changes?')).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
