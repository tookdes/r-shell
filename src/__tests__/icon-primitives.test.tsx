import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LayoutGrid, LocateFixed, X } from 'lucide-react';
import { IconButton } from '@/components/ui/icon-button';
import { IconToggle } from '@/components/ui/icon-toggle';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MenuBar } from '@/components/menu-bar';
import { Toolbar } from '@/components/toolbar';
import { TerminalSearchBar } from '@/components/terminal/terminal-search-bar';
import { ConnectionTabs } from '@/components/connection-tabs';

describe('IconButton and IconToggle primitives', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders IconButton with accessible name, 24px min target size, focus-visible opacity, and aria-hidden icon', () => {
    const ref = React.createRef<HTMLButtonElement>();
    const onClick = vi.fn();

    render(
      <IconButton
        ref={ref}
        aria-label="Close panel"
        aria-expanded={false}
        className="opacity-0 group-hover:opacity-100"
        onClick={onClick}
      >
        <X className="h-3 w-3" />
      </IconButton>
    );

    const button = screen.getByRole('button', { name: 'Close panel' });
    expect(ref.current).toBe(button);
    expect(button.className).toContain('min-h-6');
    expect(button.className).toContain('min-w-6');
    expect(button.className).toContain('focus-visible:opacity-100');
    expect(button.getAttribute('aria-expanded')).toBe('false');

    const svg = button.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute('aria-hidden')).toBe('true');

    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('respects native disabled and form behavior without swallowing explicit submit', () => {
    const click = vi.fn();
    const submit = vi.fn((e: React.FormEvent) => e.preventDefault());
    render(<form onSubmit={submit}>
      <IconButton aria-label="Refresh" onClick={click}><X /></IconButton>
      <IconButton disabled aria-label="Unavailable" onClick={click}><X /></IconButton>
      <IconButton type="submit" aria-label="Save"><X /></IconButton>
    </form>);
    screen.getByRole('button', { name: 'Unavailable' }).click();
    expect(click).not.toHaveBeenCalled();
    screen.getByRole('button', { name: 'Refresh' }).click();
    expect(click).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    screen.getByRole('button', { name: 'Save' }).click();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('renders IconToggle with accessible name, aria-pressed state, ref forwarding, and aria-hidden icon', () => {
    const ref = React.createRef<HTMLButtonElement>();
    const onPressedChange = vi.fn();

    render(
      <IconToggle
        ref={ref}
        aria-label="Follow terminal directory"
        pressed={false}
        onPressedChange={onPressedChange}
      >
        <LocateFixed className="h-3.5 w-3.5" />
      </IconToggle>
    );

    const toggle = screen.getByRole('button', { name: 'Follow terminal directory' });
    expect(ref.current).toBe(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.className).toContain('min-h-6');
    expect(toggle.className).toContain('min-w-6');
    expect(toggle.className).toContain('focus-visible:opacity-100');

    const svg = toggle.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute('aria-hidden')).toBe('true');

    fireEvent.click(toggle);
    expect(onPressedChange).toHaveBeenCalledWith(true);
  });

  it('composes cleanly inside nested Radix TooltipTrigger and DropdownMenuTrigger without ref warnings', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onSelect = vi.fn();

    render(
      <TooltipProvider>
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <IconButton aria-label="Layout presets" className="h-7 w-7 p-0">
                  <LayoutGrid className="h-4 w-4" />
                </IconButton>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent>Layout presets</TooltipContent>
          </Tooltip>
          <DropdownMenuContent>
            <DropdownMenuItem onSelect={onSelect}>Default Layout</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </TooltipProvider>
    );

    const trigger = screen.getByRole('button', { name: 'Layout presets' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const item = screen.getByRole('menuitem', { name: 'Default Layout' });
    expect(item).toBeTruthy();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('exposes accessible names and aria-pressed on migrated MenuBar, Toolbar, TerminalSearchBar, and ConnectionTabs controls', () => {
    const { unmount, rerender } = render(
      <MenuBar
        leftSidebarVisible
        bottomPanelVisible={false}
        rightSidebarVisible
        zenMode={false}
      />
    );

    expect(
      screen
        .getByRole('button', { name: 'Connection Manager' })
        .getAttribute('aria-pressed')
    ).toBe('true');
    expect(
      screen
        .getByRole('button', { name: 'File Browser' })
        .getAttribute('aria-pressed')
    ).toBe('false');
    expect(
      screen.getByRole('button', { name: 'Toggle Zen Mode' }).getAttribute('aria-pressed')
    ).toBe('false');
    expect(screen.getByRole('button', { name: 'Layout Presets' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Options' })).toBeTruthy();
    rerender(<MenuBar leftSidebarVisible={false} bottomPanelVisible rightSidebarVisible zenMode={false} />);
    expect(screen.getByRole('button', { name: 'Connection Manager' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: 'File Browser' }).getAttribute('aria-pressed')).toBe('true');
    unmount();

    const { unmount: unmountToolbar } = render(
      <Toolbar
        leftSidebarVisible={false}
        bottomPanelVisible
        rightSidebarVisible={false}
        zenMode
      />
    );
    expect(screen.getByRole('button', { name: 'New Connection' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Quick Connect' })).toBeTruthy();
    expect(
      screen
        .getByRole('button', { name: 'Toggle Zen Mode (Ctrl+K Z)' })
        .getAttribute('aria-pressed')
    ).toBe('true');
    unmountToolbar();

    const { unmount: unmountSearch } = render(
      <TerminalSearchBar
        searchAddon={{ findNext: vi.fn(), findPrevious: vi.fn() } as unknown as import('@xterm/addon-search').SearchAddon}
        visible
        focusTrigger={0}
        onClose={vi.fn()}
      />
    );
    const matchCase = screen.getByRole('button', { name: 'Match Case' });
    const useRegex = screen.getByRole('button', { name: 'Use Regular Expression' });
    expect(matchCase.getAttribute('aria-pressed')).toBe('false');
    expect(useRegex.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(matchCase);
    expect(matchCase.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(useRegex);
    expect(useRegex.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Previous Match (Shift+F3)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Next Match (F3)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Close (Esc)' })).toBeTruthy();
    unmountSearch();

    render(
      <ConnectionTabs
        tabs={[
          {
            id: 'tab-1',
            name: 'prod-1',
            protocol: 'SSH',
            host: '10.0.0.1',
            connectionStatus: 'connected',
          },
        ]}
        activeTabId="tab-1"
        onTabSelect={vi.fn()}
        onTabClose={vi.fn()}
        onNewTab={vi.fn()}
      />
    );
    const closeBtn = screen.getByRole('button', { name: 'Close Tab' });
    expect(closeBtn.className).toContain('min-h-6');
    expect(closeBtn.className).toContain('min-w-6');
    expect(closeBtn.className).toContain('focus-visible:opacity-100');
    expect(screen.getByRole('button', { name: 'New Tab' })).toBeTruthy();
  });
});
