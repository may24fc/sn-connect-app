import { fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type FollowLatest, useFollowLatest } from './use-follow-latest';

let api: FollowLatest | null = null;

function Harness() {
  const follow = useFollowLatest();
  api = follow;
  return (
    <div data-testid="list" onScroll={follow.onScroll}>
      <div ref={follow.endRef} />
    </div>
  );
}

/** jsdom has no layout, so the scroll geometry is set by hand before each scroll event. */
function scrollTo(list: HTMLElement, scrollTop: number): void {
  Object.defineProperty(list, 'scrollHeight', { value: 2000, configurable: true });
  Object.defineProperty(list, 'clientHeight', { value: 500, configurable: true });
  list.scrollTop = scrollTop;
  fireEvent.scroll(list);
}

describe('useFollowLatest', () => {
  const scrollIntoView = vi.fn();

  beforeEach(() => {
    scrollIntoView.mockClear();
    Element.prototype.scrollIntoView = scrollIntoView;
  });

  it('scrolls to the end while the reader is following', () => {
    render(<Harness />);
    api?.scrollToLatest();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('stops following when the reader scrolls up, and resumes at the bottom', () => {
    const { getByTestId } = render(<Harness />);
    const list = getByTestId('list');

    scrollTo(list, 1500); // at the bottom
    scrollTo(list, 900); // the reader scrolls up
    api?.scrollToLatest();
    expect(scrollIntoView).not.toHaveBeenCalled();

    scrollTo(list, 1480); // back within the threshold of the bottom
    api?.scrollToLatest();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('keeps following when content grows or a scroll moves down', () => {
    const { getByTestId } = render(<Harness />);
    const list = getByTestId('list');

    scrollTo(list, 200); // moving down (e.g. a smooth scroll in progress), far from the bottom
    api?.scrollToLatest();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('scrolls anyway with force, and resumes following', () => {
    const { getByTestId } = render(<Harness />);
    const list = getByTestId('list');

    scrollTo(list, 1500);
    scrollTo(list, 300);
    api?.scrollToLatest({ force: true });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    api?.scrollToLatest();
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });
});
