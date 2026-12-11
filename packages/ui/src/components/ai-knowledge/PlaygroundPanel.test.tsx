import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaygroundPanel } from './PlaygroundPanel';

describe('PlaygroundPanel', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
  });

  it('exposes Debug Mode as a labelled switch that reports the new value', () => {
    const onDebugModeChange = vi.fn();
    render(<PlaygroundPanel debugMode={false} onDebugModeChange={onDebugModeChange} />);

    const toggle = screen.getByRole('switch', { name: 'Debug Mode' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    expect(onDebugModeChange).toHaveBeenCalledWith(true);
  });

  it('shows the checked state and the debug note when enabled', () => {
    render(<PlaygroundPanel debugMode onDebugModeChange={vi.fn()} />);

    expect(screen.getByRole('switch', { name: 'Debug Mode' }).getAttribute('aria-checked')).toBe(
      'true'
    );
    expect(screen.getByText(/Debug mode enabled/)).toBeTruthy();
  });

  it('toggles when the label is clicked', () => {
    const onDebugModeChange = vi.fn();
    render(<PlaygroundPanel debugMode={false} onDebugModeChange={onDebugModeChange} />);

    fireEvent.click(screen.getByText('Debug Mode'));
    expect(onDebugModeChange).toHaveBeenCalledWith(true);
  });
});
