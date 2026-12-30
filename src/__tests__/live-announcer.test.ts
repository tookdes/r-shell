import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { announce, resetAnnouncer } from '../lib/live-announcer';

describe('live-announcer', () => {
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
  });

  it('creates a polite status region and publishes reorder text', () => {
    announce('Server tab moved to position 2 of 3');
    const region = document.querySelector('[role="status"]');
    expect(region?.getAttribute('aria-live')).toBe('polite');
    expect(region?.getAttribute('aria-atomic')).toBe('true');
    expect(region?.textContent).toBe('Server tab moved to position 2 of 3');
  });

  it('creates a separate assertive alert region without overwriting polite messages', () => {
    announce('Connected to prod-1', 'polite');
    announce('Transfer failed: permission denied', 'assertive');

    const politeRegion = document.querySelector('[role="status"]');
    const assertiveRegion = document.querySelector('[role="alert"]');

    expect(politeRegion?.getAttribute('aria-live')).toBe('polite');
    expect(politeRegion?.textContent).toBe('Connected to prod-1');

    expect(assertiveRegion?.getAttribute('aria-live')).toBe('assertive');
    expect(assertiveRegion?.getAttribute('aria-atomic')).toBe('true');
    expect(assertiveRegion?.textContent).toBe('Transfer failed: permission denied');
  });

  it('throttles rapid updates sharing the same throttleKey', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    announce('archive.tar.gz: 25% transferred', {
      politeness: 'polite',
      throttleKey: 'transfer-1',
      throttleMs: 2000,
    });
    const region = document.querySelector('[role="status"]');
    expect(region?.textContent).toBe('archive.tar.gz: 25% transferred');

    // Within throttle window — suppressed
    vi.advanceTimersByTime(500);
    announce('archive.tar.gz: 50% transferred', {
      politeness: 'polite',
      throttleKey: 'transfer-1',
      throttleMs: 2000,
    });
    expect(region?.textContent).toBe('archive.tar.gz: 25% transferred');

    // Different throttleKey is not blocked
    announce('other.zip: 25% transferred', {
      politeness: 'polite',
      throttleKey: 'transfer-2',
      throttleMs: 2000,
    });
    expect(region?.textContent).toBe('other.zip: 25% transferred');

    // After throttle window expires — published
    vi.advanceTimersByTime(1600);
    announce('archive.tar.gz: 75% transferred', {
      politeness: 'polite',
      throttleKey: 'transfer-1',
      throttleMs: 2000,
    });
    expect(region?.textContent).toBe('archive.tar.gz: 75% transferred');
  });

  it('ignores empty or whitespace-only messages', () => {
    announce('   ');
    expect(document.querySelector('[role="status"]')).toBeNull();
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });
});
