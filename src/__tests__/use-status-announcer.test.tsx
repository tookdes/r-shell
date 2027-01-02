import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAnnouncer } from '../lib/live-announcer';
import { useStatusAnnouncer } from '../hooks/use-status-announcer';

describe('useStatusAnnouncer', () => {
  beforeEach(() => {
    resetAnnouncer();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    resetAnnouncer();
  });

  it('publishes polite and assertive announcements via live-announcer', () => {
    const { result } = renderHook(() => useStatusAnnouncer());

    act(() => {
      result.current.announcePolite('Search complete');
      result.current.announceAssertive('Connection lost');
    });

    expect(document.querySelector('[role="status"]')?.textContent).toBe('Search complete');
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('Connection lost');
  });

  it('debounces rapid filter announcements and cancels pending timers on unmount', () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useStatusAnnouncer({ debounceMs: 250 }));

    act(() => {
      result.current.announceDebounced('10 lines');
      vi.advanceTimersByTime(100);
      result.current.announceDebounced('5 lines');
      vi.advanceTimersByTime(100);
      result.current.announceDebounced('2 lines');
    });

    // Still within debounce window
    expect(document.querySelector('[role="status"]')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(document.querySelector('[role="status"]')?.textContent).toBe('2 lines');

    // Pending announcement cancelled on unmount
    act(() => {
      result.current.announceDebounced('should not fire');
    });
    unmount();
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(document.querySelector('[role="status"]')?.textContent).toBe('2 lines');
  });

  it('deduplicates repeated transition keys until reset', () => {
    const { result } = renderHook(() => useStatusAnnouncer());

    act(() => {
      result.current.announceTransition('comparing', 'Comparing directories…');
    });
    expect(document.querySelector('[role="status"]')?.textContent).toBe('Comparing directories…');

    act(() => {
      // Same transition key is suppressed even with different text
      result.current.announceTransition('comparing', 'Should be ignored');
    });
    expect(document.querySelector('[role="status"]')?.textContent).toBe('Comparing directories…');

    act(() => {
      result.current.resetTransitions();
      result.current.announceTransition('comparing', 'Comparing again');
    });
    expect(document.querySelector('[role="status"]')?.textContent).toBe('Comparing again');
  });

  it('scopes progress throttles to the job and retries a suppressed milestone on the next update', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(0);
    const { result } = renderHook(() => useStatusAnnouncer({ throttleMs: 1000 }));
    const call = (n: number) => act(() => result.current.announceProgress(n, (m) => `${m}%`));
    call(25);
    vi.setSystemTime(100);
    call(50);
    expect(document.querySelector('[role="status"]')?.textContent).toBe('25%');
    vi.setSystemTime(1100);
    call(55);
    expect(document.querySelector('[role="status"]')?.textContent).toBe('50%');
    act(() => result.current.resetProgress());
    call(25);
    expect(document.querySelector('[role="status"]')?.textContent).toBe('25%');
  });

  it('throttles progress updates to configured milestones and respects throttleMs', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const { result } = renderHook(() =>
      useStatusAnnouncer({ milestones: [25, 50, 75], throttleMs: 1000 }),
    );

    act(() => {
      // Below first milestone -> silent
      result.current.announceProgress(10, (m) => `${m}% complete`, { key: 'job-1' });
    });
    expect(document.querySelector('[role="status"]')).toBeNull();

    act(() => {
      // Crosses 25% -> announced
      result.current.announceProgress(30, (m) => `${m}% complete`, { key: 'job-1' });
    });
    expect(document.querySelector('[role="status"]')?.textContent).toBe('25% complete');

    act(() => {
      // Still in same 25% bucket -> ignored
      result.current.announceProgress(40, (m) => `${m}% complete`, { key: 'job-1' });
    });
    expect(document.querySelector('[role="status"]')?.textContent).toBe('25% complete');

    act(() => {
      // Crosses 50% within throttle window -> suppressed by live-announcer throttle
      vi.advanceTimersByTime(200);
      result.current.announceProgress(55, (m) => `${m}% complete`, { key: 'job-1' });
    });
    expect(document.querySelector('[role="status"]')?.textContent).toBe('25% complete');

    act(() => {
      // Crosses 75% after throttle window -> announced
      vi.advanceTimersByTime(1000);
      result.current.announceProgress(80, (m) => `${m}% complete`, { key: 'job-1' });
    });
    expect(document.querySelector('[role="status"]')?.textContent).toBe('75% complete');

    act(() => {
      // Resetting progress allows 25% to announce on a new run
      vi.advanceTimersByTime(1100);
      result.current.resetProgress('job-1');
      result.current.announceProgress(25, (m) => `Run 2: ${m}%`, { key: 'job-1' });
    });
    expect(document.querySelector('[role="status"]')?.textContent).toBe('Run 2: 25%');
  });
});
