import { WorkTrackerSectionNav } from '@/components/work-tracker/WorkTrackerSectionNav';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const navigationMocks = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => navigationMocks.searchParams,
}));

afterEach(cleanup);

describe('WorkTrackerSectionNav', () => {
  beforeEach(() => {
    navigationMocks.searchParams = new URLSearchParams();
  });

  it('links every section to its Work Tracker view', () => {
    render(<WorkTrackerSectionNav current="overview" />);

    expect(screen.getByRole('link', { name: 'Team Workload' })).toHaveAttribute(
      'href',
      '/work-tracker?view=team'
    );
    expect(screen.getByRole('link', { name: 'Project Roadmap' })).toHaveAttribute(
      'href',
      '/work-tracker?view=roadmap'
    );
    expect(screen.getByRole('link', { name: 'Execution Board' })).toHaveAttribute(
      'href',
      '/work-tracker?view=execution'
    );
    expect(screen.getByRole('link', { name: 'Department Requests' })).toHaveAttribute(
      'href',
      '/work-tracker?view=requests'
    );
  });

  it('marks the current section and preserves other query filters', () => {
    navigationMocks.searchParams = new URLSearchParams('view=roadmap&project=p1');

    render(<WorkTrackerSectionNav current="projects" />);

    expect(screen.getByRole('link', { name: 'Project Roadmap' })).toHaveAttribute(
      'aria-current',
      'page'
    );
    const overview = screen.getByRole('link', { name: 'Team Workload' });
    expect(overview).not.toHaveAttribute('aria-current');
    expect(overview).toHaveAttribute('href', '/work-tracker?view=team&project=p1');
  });

  it('shows a capped pending request count on the requests section', () => {
    render(<WorkTrackerSectionNav current="overview" pendingRequestCount={120} />);

    expect(screen.getByRole('link', { name: /^Department Requests/ })).toHaveTextContent(
      'Department Requests99+'
    );
  });
});
