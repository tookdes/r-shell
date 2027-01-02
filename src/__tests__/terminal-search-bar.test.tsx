import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SearchAddon } from '@xterm/addon-search';
import { TerminalSearchBar } from '../components/terminal/terminal-search-bar';

describe('TerminalSearchBar accessibility', () => {
  const findNext = vi.fn();
  const findPrevious = vi.fn();
  const searchAddon = {
    findNext,
    findPrevious,
  } as unknown as SearchAddon;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('pre-mounts a polite status live region and announces match / no-match without console.log or moving focus', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    render(
      <TerminalSearchBar
        searchAddon={searchAddon}
        visible
        focusTrigger={0}
        onClose={vi.fn()}
      />,
    );

    // Live region is mounted before any search occurs
    const statusRegion = screen.getByRole('status');
    expect(statusRegion.getAttribute('aria-live')).toBe('polite');
    expect(statusRegion.getAttribute('aria-atomic')).toBe('true');
    expect(statusRegion.textContent).toBe('');

    const input = screen.getByRole('textbox', { name: 'Find in terminal...' });
    input.focus();
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: 'error' } });

    // Match found via Enter
    findNext.mockReturnValueOnce(true);
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(findNext).toHaveBeenCalledWith('error', { caseSensitive: false, regex: false });
    expect(screen.getByRole('status')).toBe(statusRegion);
    expect(statusRegion.textContent).toBe('Match found');
    expect(document.activeElement).toBe(input);
    expect(logSpy).not.toHaveBeenCalled();

    // No match found via Shift+F3
    findPrevious.mockReturnValueOnce(false);
    fireEvent.keyDown(input, { key: 'F3', shiftKey: true });

    expect(findPrevious).toHaveBeenCalledWith('error', { caseSensitive: false, regex: false });
    expect(statusRegion.textContent).toBe('No match found');
    expect(document.activeElement).toBe(input);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it.each(['edit', 'close', 'change flags'] as const)('cancels a pending repeated result on %s in StrictMode', (action) => {
    const queue = new Map<number, FrameRequestCallback>();
    let id = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      queue.set(++id, cb);
      return id;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((n) => { queue.delete(n); });
    const bar = (visible: boolean) => <React.StrictMode>
      <TerminalSearchBar searchAddon={searchAddon} visible={visible} focusTrigger={0} onClose={vi.fn()} />
    </React.StrictMode>;
    const { rerender } = render(bar(true));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'first' } });
    findNext.mockReturnValue(true);
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(queue.size).toBeGreaterThan(0);
    if (action === 'edit') fireEvent.change(input, { target: { value: 'different' } });
    if (action === 'close') { rerender(bar(false)); rerender(bar(true)); }
    if (action === 'change flags') fireEvent.click(screen.getByRole('button', { name: /match case/i }));
    act(() => { for (const cb of [...queue.values()]) cb(0); queue.clear(); });
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('clears the status message when the query is edited', () => {
    render(
      <TerminalSearchBar
        searchAddon={searchAddon}
        visible
        focusTrigger={0}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByRole('textbox', { name: 'Find in terminal...' });
    const statusRegion = screen.getByRole('status');

    fireEvent.change(input, { target: { value: 'missing' } });
    findNext.mockReturnValueOnce(false);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(statusRegion.textContent).toBe('No match found');

    fireEvent.change(input, { target: { value: 'missing2' } });
    expect(statusRegion.textContent).toBe('');
  });
});
