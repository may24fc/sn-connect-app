import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TextShimmer } from './TextShimmer';

describe('TextShimmer', () => {
  it('renders its text with the CSS shimmer and no icon', () => {
    const { container } = render(<TextShimmer>Thinking…</TextShimmer>);
    const text = screen.getByText('Thinking…');
    expect(text.className).toContain('animate-text-shimmer');
    expect(text.className).toContain('bg-clip-text');
    expect(container.querySelector('svg')).toBeNull();
  });

  it('falls back to static muted text when the user prefers reduced motion', () => {
    render(<TextShimmer>Thinking…</TextShimmer>);
    const classes = screen.getByText('Thinking…').className.split(' ');
    expect(classes).toContain('motion-reduce:animate-none');
    expect(classes).toContain('motion-reduce:bg-none');
    expect(classes).toContain('motion-reduce:text-muted-foreground');
  });

  it('announces once, politely, only when asked to', () => {
    const { rerender } = render(<TextShimmer status>Thinking…</TextShimmer>);
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('Thinking…');
    expect(status.getAttribute('aria-live')).toBe('polite');

    rerender(<TextShimmer>Thinking…</TextShimmer>);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('renders as the element it is asked to', () => {
    render(
      <TextShimmer as="span" className="text-sm">
        Thinking…
      </TextShimmer>
    );
    const text = screen.getByText('Thinking…');
    expect(text.tagName).toBe('SPAN');
    expect(text.className).toContain('text-sm');
  });
});
