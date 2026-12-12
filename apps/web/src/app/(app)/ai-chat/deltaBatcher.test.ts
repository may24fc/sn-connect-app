import { afterEach, describe, expect, it, vi } from 'vitest';
import { type FrameScheduler, browserFrameScheduler, createDeltaBatcher } from './deltaBatcher';

/** A scheduler the test steps by hand: one `tick()` is one animation frame. */
function manualScheduler() {
  let next = 1;
  const queue = new Map<number, () => void>();
  const scheduler: FrameScheduler = {
    request(callback) {
      const handle = next++;
      queue.set(handle, callback);
      return handle;
    },
    cancel(handle) {
      queue.delete(handle);
    },
  };
  return {
    scheduler,
    pending: () => queue.size,
    tick() {
      const callbacks = [...queue.values()];
      queue.clear();
      for (const callback of callbacks) callback();
    },
  };
}

describe('createDeltaBatcher', () => {
  it('delivers everything pushed between two frames as one update', () => {
    const frames = manualScheduler();
    const delivered: string[] = [];
    const batcher = createDeltaBatcher((text) => delivered.push(text), frames.scheduler);
    for (const token of ['Ten', ' days', ' of', ' leave']) batcher.push(token);
    expect(delivered).toEqual([]);
    expect(frames.pending()).toBe(1);
    frames.tick();
    expect(delivered).toEqual(['Ten days of leave']);
  });

  it('schedules a new frame for text that arrives after a delivery', () => {
    const frames = manualScheduler();
    const delivered: string[] = [];
    const batcher = createDeltaBatcher((text) => delivered.push(text), frames.scheduler);
    batcher.push('a');
    frames.tick();
    batcher.push('b');
    batcher.push('c');
    frames.tick();
    expect(delivered).toEqual(['a', 'bc']);
  });

  it('flush delivers waiting text now and cancels the scheduled frame', () => {
    const frames = manualScheduler();
    const delivered: string[] = [];
    const batcher = createDeltaBatcher((text) => delivered.push(text), frames.scheduler);
    batcher.push('waiting');
    batcher.flush();
    expect(delivered).toEqual(['waiting']);
    expect(frames.pending()).toBe(0);
    frames.tick();
    expect(delivered).toEqual(['waiting']);
  });

  it('flush with nothing waiting delivers nothing', () => {
    const frames = manualScheduler();
    const delivered: string[] = [];
    const batcher = createDeltaBatcher((text) => delivered.push(text), frames.scheduler);
    batcher.flush();
    expect(delivered).toEqual([]);
  });

  it('cancel drops waiting text and the scheduled frame', () => {
    const frames = manualScheduler();
    const delivered: string[] = [];
    const batcher = createDeltaBatcher((text) => delivered.push(text), frames.scheduler);
    batcher.push('abandoned');
    batcher.cancel();
    frames.tick();
    expect(delivered).toEqual([]);
    expect(frames.pending()).toBe(0);
    // Usable again afterwards.
    batcher.push('again');
    frames.tick();
    expect(delivered).toEqual(['again']);
  });

  it('ignores empty pushes', () => {
    const frames = manualScheduler();
    const batcher = createDeltaBatcher(() => {}, frames.scheduler);
    batcher.push('');
    expect(frames.pending()).toBe(0);
  });

  it('keeps arrival order when a flush lands between pushes', () => {
    const frames = manualScheduler();
    const delivered: string[] = [];
    const batcher = createDeltaBatcher((text) => delivered.push(text), frames.scheduler);
    batcher.push('one ');
    batcher.push('two ');
    batcher.flush();
    batcher.push('three');
    frames.tick();
    expect(delivered.join('')).toBe('one two three');
  });
});

describe('browserFrameScheduler', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('uses requestAnimationFrame when it exists', () => {
    const request = vi.fn((callback: FrameRequestCallback) => {
      callback(0);
      return 7;
    });
    const cancel = vi.fn();
    vi.stubGlobal('requestAnimationFrame', request);
    vi.stubGlobal('cancelAnimationFrame', cancel);
    const scheduler = browserFrameScheduler();
    const callback = vi.fn();
    expect(scheduler.request(callback)).toBe(7);
    expect(callback).toHaveBeenCalledTimes(1);
    scheduler.cancel(7);
    expect(cancel).toHaveBeenCalledWith(7);
  });

  it('falls back to a short timer where there is no animation frame', () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', undefined);
    vi.stubGlobal('cancelAnimationFrame', undefined);
    const scheduler = browserFrameScheduler();
    const callback = vi.fn();
    scheduler.request(callback);
    expect(callback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(16);
    expect(callback).toHaveBeenCalledTimes(1);
  });
});
