import { RecognitionAdminPage } from '@/components/recognition/RecognitionAdminPage';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const periodId = '22222222-2222-4222-8222-222222222222';
const otherPeriodId = '33333333-3333-4333-8333-333333333333';
const personId = '11111111-1111-4111-8111-111111111111';

function period(id: string, status: string) {
  return {
    id,
    period_type: 'weekly',
    period_start: id === periodId ? '2026-10-12' : '2026-10-05',
    period_end: id === periodId ? '2026-10-18' : '2026-10-11',
    status,
    public_intro: 'Here are this week’s Community Wins.',
  };
}

function workspace(status: 'draft' | 'approved', id = periodId) {
  return {
    period: period(id, status),
    selections: [
      {
        recipient_user_id: personId,
        category: null,
        public_reason: 'Delivered a cross-team handoff.',
        evidence_refs: ['project:1'],
      },
    ],
    categories: { impact_delivery: 'Impact & Delivery' },
    evidence: [
      {
        id: 'project:1',
        source: 'Projects',
        userId: personId,
        category: 'impact_delivery',
        summary: 'Completed an approved complex milestone.',
        person: { name: 'Alex Rivera' },
        recentlyRecognized: false,
      },
    ],
    people: [{ userId: personId, name: 'Alex Rivera', position: 'Operations' }],
    periods: [period(periodId, status), period(otherPeriodId, 'draft')],
  };
}

function stubFetch(status: 'draft' | 'approved', otherPeriodResponse?: Promise<void>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    if (url.includes('/api/admin/recognition/publish') && init?.method === 'POST') {
      return json({ data: { published: true } });
    }
    if (url.includes(`periodId=${otherPeriodId}`)) {
      await otherPeriodResponse;
      return json(workspace('draft', otherPeriodId));
    }
    return json(workspace(status));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const publishCalls = (fetchMock: ReturnType<typeof stubFetch>) =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes('/recognition/publish'));

describe('RecognitionAdminPage confirmations', () => {
  const nativeConfirm = vi.fn(() => true);

  beforeEach(() => {
    vi.stubGlobal('confirm', nativeConfirm);
    window.confirm = nativeConfirm;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    nativeConfirm.mockClear();
  });

  it('publishes only after the in-app dialog is confirmed', async () => {
    const fetchMock = stubFetch('approved');
    render(<RecognitionAdminPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Publish to Community Highlights' }));
    expect(
      await screen.findByText('Publish this approved recognition to Community Highlights now?')
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Publish' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(
        screen.queryByText('Publish this approved recognition to Community Highlights now?')
      ).not.toBeInTheDocument()
    );
    expect(publishCalls(fetchMock)).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Publish to Community Highlights' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Publish' }));
    expect(
      await screen.findByText('Recognition published to Community Highlights.')
    ).toBeInTheDocument();
    expect(publishCalls(fetchMock)).toHaveLength(1);
    expect(nativeConfirm).not.toHaveBeenCalled();
  });

  it('asks before discarding unsaved draft changes when switching tabs', async () => {
    stubFetch('draft');
    render(<RecognitionAdminPage />);

    fireEvent.change(await screen.findByLabelText(/Introduction/), {
      target: { value: 'Edited introduction, not saved.' },
    });
    const historyTab = screen.getByRole('tab', { name: 'History' });
    fireEvent.mouseDown(historyTab, { button: 0 });
    expect(
      await screen.findByText('Discard unsaved recognition draft changes?')
    ).toBeInTheDocument();

    // Cancel keeps the edit and the current tab.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(
        screen.queryByText('Discard unsaved recognition draft changes?')
      ).not.toBeInTheDocument()
    );
    expect(screen.getByLabelText(/Introduction/)).toHaveValue('Edited introduction, not saved.');

    // Discard continues to the requested tab.
    fireEvent.mouseDown(historyTab, { button: 0 });
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    expect(await screen.findByText('Recognition history')).toBeInTheDocument();
    expect(nativeConfirm).not.toHaveBeenCalled();
  });

  it('cancels with Escape without sending a request and restores focus to the invoker', async () => {
    const fetchMock = stubFetch('approved');
    render(<RecognitionAdminPage />);

    const publishButton = await screen.findByRole('button', {
      name: 'Publish to Community Highlights',
    });
    publishButton.focus();
    fireEvent.click(publishButton);
    expect(
      await screen.findByText('Publish this approved recognition to Community Highlights now?')
    ).toBeInTheDocument();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() =>
      expect(
        screen.queryByText('Publish this approved recognition to Community Highlights now?')
      ).not.toBeInTheDocument()
    );
    await waitFor(() => expect(publishButton).toHaveFocus());
    expect(publishCalls(fetchMock)).toHaveLength(0);
  });

  it('does not let Publish act on a period that is still loading', async () => {
    let releaseOther: () => void = () => undefined;
    const otherLoaded = new Promise<void>((resolve) => {
      releaseOther = resolve;
    });
    const fetchMock = stubFetch('approved', otherLoaded);
    render(<RecognitionAdminPage />);

    const publishButton = await screen.findByRole('button', {
      name: 'Publish to Community Highlights',
    });
    // Open another period from History; its response is delayed.
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'History' }), { button: 0 });
    const openButtons = await screen.findAllByRole('button', { name: 'Open' });
    fireEvent.click(openButtons[1] as HTMLElement);

    // While the other period loads, period-specific actions are disabled.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Publish to Community Highlights' })).toBeDisabled()
    );
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Community Highlights' }));
    expect(
      screen.queryByText('Publish this approved recognition to Community Highlights now?')
    ).not.toBeInTheDocument();

    releaseOther();
    // The draft period is now on screen: Publish is gone and nothing was published.
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Publish to Community Highlights' })
      ).not.toBeInTheDocument()
    );
    expect(publishCalls(fetchMock)).toHaveLength(0);
    expect(publishButton).not.toBeInTheDocument();
  });

  it('keeps the outgoing draft read-only and navigation off while an accepted Discard loads', async () => {
    let releaseOther: () => void = () => undefined;
    const otherLoaded = new Promise<void>((resolve) => {
      releaseOther = resolve;
    });
    stubFetch('draft', otherLoaded);
    render(<RecognitionAdminPage />);

    // Make the draft dirty, leave for History (Discard), then open another weekly period.
    fireEvent.change(await screen.findByLabelText(/Introduction/), {
      target: { value: 'Edited introduction, not saved.' },
    });
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'History' }), { button: 0 });
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    const openButtons = await screen.findAllByRole('button', { name: 'Open' });
    fireEvent.click(openButtons[1] as HTMLElement);
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));

    // The accepted load is in flight: the old draft cannot be edited and no second prompt opens.
    await waitFor(() => expect(screen.getByLabelText(/Introduction/)).toBeDisabled());
    fireEvent.change(screen.getByLabelText(/Introduction/), { target: { value: 'Lost edit' } });
    expect(screen.getByLabelText(/Introduction/)).toHaveValue('Edited introduction, not saved.');
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'History' }), { button: 0 });
    expect(
      screen.queryByText('Discard unsaved recognition draft changes?')
    ).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'History' })).toBeDisabled();

    releaseOther();
    // The other period replaces the draft and the page is editable again.
    await waitFor(() => expect(screen.getByLabelText(/Introduction/)).toBeEnabled());
    expect(
      screen.queryByText('Discard unsaved recognition draft changes?')
    ).not.toBeInTheDocument();
  });
});
