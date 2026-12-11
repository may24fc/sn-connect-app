import type { InsightMessage, PendingInsightTurn } from '@/hooks/usePerformanceInsights';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InsightThread } from './InsightThread';

const ANSWER = '## Trends\n\nMost teammates improved.';

const baseProps = {
  isLoading: false,
  loadError: null,
  onRetryLoad: () => undefined,
  isStale: false,
  windowLabel: 'December 2026',
  onAskStarter: () => undefined,
};

function savedTurn(answerId: string): Array<InsightMessage> {
  return [
    {
      id: 'q1',
      role: 'user',
      content: 'Who improved?',
      status: 'complete',
      contextSnapshotHash: null,
      createdAt: '2026-12-10T00:00:00.000Z',
    },
    {
      id: answerId,
      role: 'assistant',
      content: ANSWER,
      status: 'complete',
      contextSnapshotHash: null,
      createdAt: '2026-12-10T00:00:01.000Z',
    },
  ];
}

function pendingTurn(overrides: Partial<PendingInsightTurn>): PendingInsightTurn {
  return {
    question: 'Who improved?',
    answer: ANSWER,
    context: null,
    messageId: null,
    finished: false,
    ...overrides,
  };
}

describe('InsightThread streaming handoff', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
  });

  it('keeps the same answer element when the saved turn replaces the finished pending one', () => {
    const { rerender } = render(
      <InsightThread
        {...baseProps}
        messages={[]}
        pending={pendingTurn({ messageId: 'a1', finished: true })}
        isStreaming
      />
    );
    const answer = screen.getByTestId('insight-answer');
    const heading = screen.getByRole('heading', { name: 'Trends' });

    // The reconcile refetch lands while the pending turn still exists: only one copy shows.
    rerender(
      <InsightThread
        {...baseProps}
        messages={savedTurn('a1')}
        pending={pendingTurn({ messageId: 'a1', finished: true })}
        isStreaming
      />
    );
    expect(screen.getAllByTestId('insight-answer')).toHaveLength(1);
    expect(screen.getAllByText('Who improved?')).toHaveLength(1);

    rerender(
      <InsightThread {...baseProps} messages={savedTurn('a1')} pending={null} isStreaming={false} />
    );
    // Same DOM nodes: React kept the element, so the answer was not re-mounted or re-parsed.
    expect(screen.getByTestId('insight-answer')).toBe(answer);
    expect(screen.getByRole('heading', { name: 'Trends' })).toBe(heading);
  });

  it('shows the full answer as soon as the stream finishes, before the saved turn arrives', () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <InsightThread
          {...baseProps}
          messages={[]}
          pending={pendingTurn({ answer: 'Partial' })}
          isStreaming
        />
      );
      rerender(
        <InsightThread
          {...baseProps}
          messages={[]}
          pending={pendingTurn({ answer: 'Partial answer, **done**', finished: true })}
          isStreaming
        />
      );
      // No throttle wait: streaming is off once the turn is finished.
      expect(screen.getByText('done').tagName).toBe('STRONG');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('InsightThread waiting state', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
  });

  it('shows a single "Thinking…" status, with no icon, until the first text arrives', () => {
    const { rerender, container } = render(
      <InsightThread
        {...baseProps}
        messages={[]}
        pending={pendingTurn({ answer: '' })}
        isStreaming
      />
    );
    expect(screen.getByRole('status').textContent).toBe('Thinking…');
    expect(container.querySelector('[data-testid="insight-answer"] svg')).toBeNull();

    rerender(
      <InsightThread
        {...baseProps}
        messages={[]}
        pending={pendingTurn({ answer: 'First words' })}
        isStreaming
      />
    );
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByText('First words')).toBeTruthy();
  });

  it('replaces it with the error state when the turn ends before any text', () => {
    render(
      <InsightThread
        {...baseProps}
        messages={[]}
        pending={pendingTurn({ answer: '', finished: true })}
        isStreaming
      />
    );
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByText('The AI could not answer this question.')).toBeTruthy();
  });
});
