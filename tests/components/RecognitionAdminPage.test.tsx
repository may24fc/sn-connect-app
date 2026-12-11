import { RecognitionAdminPage } from '@/components/recognition/RecognitionAdminPage';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const periodId = '22222222-2222-4222-8222-222222222222';
const personId = '11111111-1111-4111-8111-111111111111';

function workspace(status: 'draft' | 'approved') {
  const period = {
    id: periodId,
    period_type: 'weekly',
    period_start: '2026-10-12',
    period_end: '2026-10-18',
    status,
    public_intro: 'Here are this week’s Community Wins.',
  };
  return {
    period,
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
    periods: [period],
  };
}

function stubFetch(status: 'draft' | 'approved') {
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
});
