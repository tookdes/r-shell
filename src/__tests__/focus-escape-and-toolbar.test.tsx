import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, within } from '@testing-library/react';
import {
  escapeFocusFromView,
  isFocusEscapeKey,
  resetInputModality,
} from '../lib/focus-escape';
import { resetAnnouncer } from '../lib/live-announcer';
import { DesktopViewer } from '../components/desktop-viewer';
import { CodeEditor } from '../components/code-editor';

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

const ptyMocks = vi.hoisted(() => {
  const terminals: Array<MockTerminal> = [];
  const webSockets: Array<MockWebSocket> = [];

  class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    textarea: HTMLTextAreaElement;
    element: HTMLDivElement;
    customKeyEventHandler: ((event: KeyboardEvent) => boolean) | null = null;
    buffer = {
      active: {
        length: 0,
        getLine: vi.fn(),
      },
    };
    unicode = { activeVersion: '6', register: vi.fn() };
    parser = {
      registerOscHandler: vi.fn(() => ({ dispose: vi.fn() })),
    };

    constructor() {
      this.element = document.createElement('div');
      this.element.className = 'xterm';
      this.textarea = document.createElement('textarea');
      this.textarea.className = 'xterm-helper-textarea';
      this.element.appendChild(this.textarea);
    }

    loadAddon = vi.fn();
    open = vi.fn((parent: HTMLElement) => {
      parent.appendChild(this.element);
    });
    focus = vi.fn(() => {
      this.textarea.focus();
    });
    refresh = vi.fn();
    writeln = vi.fn();
    write = vi.fn((_data: string, callback?: () => void) => callback?.());
    paste = vi.fn();
    onSelectionChange = vi.fn(() => ({ dispose: vi.fn() }));
    onLineFeed = vi.fn(() => ({ dispose: vi.fn() }));
    attachCustomKeyEventHandler = vi.fn(
      (handler: (event: KeyboardEvent) => boolean) => {
        this.customKeyEventHandler = handler;
      },
    );
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    onResize = vi.fn(() => ({ dispose: vi.fn() }));
    hasSelection = vi.fn(() => false);
    getSelection = vi.fn(() => '');
    selectAll = vi.fn();
    clear = vi.fn();
    reset = vi.fn();
    dispose = vi.fn();
  }

  class MockWebSocket {
    static OPEN = 1;
    readyState = MockWebSocket.OPEN;
    send = vi.fn();
    close = vi.fn();
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onclose: (() => void) | null = null;

    constructor(public url: string) {
      webSockets.push(this);
    }
  }

  const Terminal = vi.fn(function Terminal() {
    const term = new MockTerminal();
    terminals.push(term);
    return term;
  });

  return { terminals, webSockets, Terminal, MockWebSocket };
});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauriMocks.invoke,
}));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: vi.fn().mockResolvedValue(''),
  writeText: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: vi.fn().mockResolvedValue(null),
  open: vi.fn().mockResolvedValue(null),
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  writeTextFile: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/websocket-endpoint', () => ({
  getWebSocketUrl: vi.fn(() => new Promise(() => {})),
}));

vi.mock('../lib/websocket-endpoint', () => ({
  getWebSocketUrl: vi.fn(() => new Promise(() => {})),
}));

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: ptyMocks.Terminal,
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn(function FitAddon() {
    return { fit: vi.fn(), dispose: vi.fn() };
  }),
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: vi.fn(function WebLinksAddon() {
    return { dispose: vi.fn() };
  }),
}));

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: vi.fn(function WebglAddon() {
    return { dispose: vi.fn(), onContextLoss: vi.fn() };
  }),
}));

vi.mock('@xterm/addon-search', () => ({
  SearchAddon: vi.fn(function SearchAddon() {
    return { findNext: vi.fn(), findPrevious: vi.fn(), dispose: vi.fn() };
  }),
}));

vi.mock('@xterm/addon-clipboard', () => ({
  ClipboardAddon: vi.fn(function ClipboardAddon() {
    return { dispose: vi.fn() };
  }),
}));

vi.mock('@xterm/addon-unicode11', () => ({
  Unicode11Addon: vi.fn(function Unicode11Addon() {
    return { dispose: vi.fn() };
  }),
}));

vi.mock('../components/terminal/terminal-context-menu', () => ({
  TerminalContextMenu: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));

vi.mock('../components/terminal/terminal-search-bar', () => ({
  TerminalSearchBar: () => null,
}));

vi.mock('../lib/terminal-callbacks-context', () => ({
  useTerminalCallbacks: () => ({
    onReconnectTab: undefined,
    onWorkingDirectoryChange: vi.fn(),
  }),
}));

vi.mock('../lib/terminal-mac-input', () => ({
  registerMacTerminalInput: vi.fn(() => ({ dispose: vi.fn() })),
}));

import { PtyTerminal } from '../components/pty-terminal';

function renderInAppShell(tabId: string, child: React.ReactNode) {
  return render(
    <div>
      <header>
        <button id="header-menu-btn" type="button">
          File
        </button>
      </header>
      <nav aria-label="Connections">
        <button id="nav-conn-btn" type="button">
          Production SSH
        </button>
      </nav>
      <main id="main-workspace" tabIndex={-1}>
        <div role="tablist">
          <button
            id={`terminal-tab-${tabId}`}
            role="tab"
            type="button"
            aria-selected="true"
          >
            Tab {tabId}
          </button>
        </div>
        <div
          role="tabpanel"
          id={`terminal-panel-${tabId}`}
          aria-labelledby={`terminal-tab-${tabId}`}
          data-terminal-tab-host={tabId}
        >
          {child}
        </div>
      </main>
      <aside aria-label="Monitor">
        <button id="aside-monitor-btn" type="button">
          Monitor
        </button>
      </aside>
    </div>,
  );
}

describe('Shared focus-escape shortcut and focus-aware DesktopToolbar', () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    resetAnnouncer();
    resetInputModality();
    tauriMocks.invoke.mockClear();
    ptyMocks.terminals.length = 0;
    ptyMocks.webSockets.length = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    globalThis.WebSocket = ptyMocks.MockWebSocket as unknown as typeof WebSocket;
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    resetAnnouncer();
    resetInputModality();
    vi.restoreAllMocks();
    globalThis.WebSocket = originalWebSocket;
  });

  describe('focus-escape utility', () => {
    it('reserves Ctrl+F6 without Alt/Meta and preserves ordinary F6', () => {
      expect(
        isFocusEscapeKey({ key: 'F6', ctrlKey: false, altKey: false, metaKey: false }),
      ).toBe(false);
      expect(
        isFocusEscapeKey({ key: 'F6', ctrlKey: true, altKey: false, metaKey: false }),
      ).toBe(true);
      expect(
        isFocusEscapeKey({ key: 'F6', ctrlKey: false, altKey: true, metaKey: false }),
      ).toBe(false);
      expect(
        isFocusEscapeKey({ key: 'F5', ctrlKey: false, altKey: false, metaKey: false }),
      ).toBe(false);
    });

    it('skips unfocusable labels and controls under a hidden ancestor', () => {
      const { container } = render(
        <div>
          <span id="panel-label">View</span>
          <nav style={{ display: 'none' }}><button>Hidden</button></nav>
          <div role="tabpanel" aria-labelledby="panel-label">
            <div id="view" tabIndex={0} />
          </div>
          <aside><button id="visible-action">Visible</button></aside>
        </div>,
      );
      const view = container.querySelector<HTMLElement>('#view')!;
      view.focus();
      expect(escapeFocusFromView(view)).toBe(true);
      expect(document.activeElement?.id).toBe('visible-action');
    });

    it('moves focus to owning tab on Ctrl+F6 and previous landmark on Ctrl+Shift+F6', () => {
      renderInAppShell('tab-1', <div id="inner-view" tabIndex={0} />);
      const inner = document.getElementById('inner-view')!;
      inner.focus();
      expect(document.activeElement).toBe(inner);

      expect(escapeFocusFromView(inner, { reverse: false })).toBe(true);
      expect(document.activeElement?.id).toBe('terminal-tab-tab-1');

      inner.focus();
      expect(escapeFocusFromView(inner, { reverse: true })).toBe(true);
      expect(document.activeElement?.id).toBe('nav-conn-btn');
    });
  });

  describe('PtyTerminal focus escape and hint', () => {
    it('intercepts Ctrl+(Shift+)F6 on keydown, respects IME & non-keydown guards, and announces hint once', () => {
      const { container } = renderInAppShell(
        'ssh-1',
        <PtyTerminal
          connectionId="ssh-1"
          connectionName="Prod Box"
          isActive={false}
        />,
      );

      const term = ptyMocks.terminals[0];
      expect(term).toBeDefined();
      expect(term.customKeyEventHandler).toBeTypeOf('function');

      // Hint is linked to xterm helper textarea via aria-describedby
      const hint = container.querySelector('[data-focus-escape-hint="terminal"]');
      expect(hint).toBeTruthy();
      expect(hint?.textContent).toBe('Press Ctrl+F6 to leave terminal');
      expect(term.textarea.getAttribute('aria-describedby')).toBe(hint?.id);

      // Keyboard focus entry reveals hint and announces once
      fireEvent.focus(term.textarea);
      expect(hint?.className).toContain('opacity-100');
      const liveStatus = document.body.querySelector('div.sr-only[role="status"]');
      expect(liveStatus?.textContent).toContain('Press Ctrl+F6 to leave terminal');

      // Terminal function keys (e.g. tmux/midnight commander) are not host shortcuts.
      for (const shiftKey of [false, true]) {
        const plain = new KeyboardEvent('keydown', { key: 'F6', shiftKey, cancelable: true });
        expect(term.customKeyEventHandler!(plain)).toBe(true);
        expect(plain.defaultPrevented).toBe(false);
      }

      // IME composition guard must return true and NOT escape focus
      act(() => {
        term.textarea.focus();
      });
      const imeEvent = new KeyboardEvent('keydown', {
        key: 'F6',
        ctrlKey: true,
        isComposing: true,
        cancelable: true,
      });
      expect(term.customKeyEventHandler!(imeEvent)).toBe(true);
      expect(document.activeElement).toBe(term.textarea);

      // Non-keydown (keyup) must return true and NOT escape focus
      const keyupEvent = new KeyboardEvent('keyup', {
        key: 'F6',
        ctrlKey: true,
        cancelable: true,
      });
      expect(term.customKeyEventHandler!(keyupEvent)).toBe(true);
      expect(document.activeElement).toBe(term.textarea);

      // Ctrl+F6 on keydown escapes to owning tab button and returns false (no PTY bytes)
      const f6Event = new KeyboardEvent('keydown', {
        key: 'F6',
        ctrlKey: true,
        cancelable: true,
      });
      act(() => {
        expect(term.customKeyEventHandler!(f6Event)).toBe(false);
      });
      expect(f6Event.defaultPrevented).toBe(true);
      expect(document.activeElement?.id).toBe('terminal-tab-ssh-1');
      for (const ws of ptyMocks.webSockets) {
        expect(ws.send).not.toHaveBeenCalled();
      }

      // Ctrl+Shift+F6 escapes to previous landmark (nav)
      act(() => {
        term.textarea.focus();
      });
      const shiftF6Event = new KeyboardEvent('keydown', {
        key: 'F6',
        ctrlKey: true,
        shiftKey: true,
        cancelable: true,
      });
      act(() => {
        expect(term.customKeyEventHandler!(shiftF6Event)).toBe(false);
      });
      expect(document.activeElement?.id).toBe('nav-conn-btn');
    });
  });

  describe('DesktopViewer and DesktopToolbar focus escape & focus-aware visibility', () => {
    it('releases held keys on Ctrl+F6, reveals and focuses toolbar, keeps toolbar visible past 3s, escapes on second Ctrl+F6, and dismisses on Escape', () => {
      vi.useFakeTimers();

      const { container } = renderInAppShell(
        'rdp-1',
        <DesktopViewer
          connectionId="rdp-1"
          connectionName="WinBox"
          host="10.0.0.5"
          protocol="RDP"
          isConnected={true}
        />,
      );

      const viewport = container.querySelector<HTMLElement>('[role="application"]')!;
      const toolbar = container.querySelector<HTMLElement>('[role="toolbar"]')!;
      const hint = container.querySelector<HTMLElement>('[data-focus-escape-hint="desktop"]')!;

      // aria-describedby links viewport to focus-exit hint
      expect(viewport.getAttribute('aria-describedby')).toBe(hint.id);
      expect(hint.textContent).toContain('F6');

      // Keyboard focus entry announces hint
      fireEvent.focus(viewport);
      expect(hint.className).toContain('opacity-100');
      const liveStatus = document.body.querySelector('div.sr-only[role="status"]');
      expect(liveStatus?.textContent).toContain('F6');

      // Wait 3.5s so toolbar auto-hides initially
      act(() => {
        vi.advanceTimersByTime(3500);
      });
      expect(toolbar.className).toContain('opacity-0');
      expect(toolbar.className).toContain('pointer-events-none');

      // Modifier changes between down and up must not leave F6 stuck on the guest.
      for (const shiftKey of [false, true]) {
        tauriMocks.invoke.mockClear();
        fireEvent.keyDown(viewport, { key: 'F6', keyCode: 117, shiftKey });
        fireEvent.keyUp(viewport, { key: 'F6', keyCode: 117, ctrlKey: true });
        expect(tauriMocks.invoke).toHaveBeenCalledWith('desktop_send_key', { connectionId: 'rdp-1', keyCode: 117, down: true });
        expect(tauriMocks.invoke).toHaveBeenCalledWith('desktop_send_key', { connectionId: 'rdp-1', keyCode: 117, down: false });
      }

      // Hold a key ('a', keyCode 65) inside viewport
      viewport.focus();
      fireEvent.keyDown(viewport, { key: 'a', keyCode: 65 });
      expect(tauriMocks.invoke).toHaveBeenCalledWith('desktop_send_key', {
        connectionId: 'rdp-1',
        keyCode: 65,
        down: true,
      });
      tauriMocks.invoke.mockClear();

      // Press Ctrl+F6: releases held key 65, does NOT send F6 to remote, reveals toolbar and focuses first button
      fireEvent.keyDown(viewport, { key: 'F6', keyCode: 117, ctrlKey: true });
      expect(tauriMocks.invoke).toHaveBeenCalledWith('desktop_send_key', {
        connectionId: 'rdp-1',
        keyCode: 65,
        down: false,
      });
      expect(tauriMocks.invoke).not.toHaveBeenCalledWith(
        'desktop_send_key',
        expect.objectContaining({ keyCode: 117 }),
      );

      const firstToolbarButton = within(toolbar).getAllByRole('button')[0];
      expect(document.activeElement).toBe(firstToolbarButton);
      expect(toolbar.className).toContain('opacity-100');
      expect(toolbar.className).not.toContain('pointer-events-none');

      // Advance well past 3 seconds while toolbar button is focused: must remain visible & interactive
      act(() => {
        vi.advanceTimersByTime(10000);
      });
      expect(toolbar.className).toContain('opacity-100');
      expect(toolbar.className).not.toContain('pointer-events-none');

      // Press Escape inside toolbar: hides toolbar and restores focus to DesktopViewer viewport
      fireEvent.keyDown(firstToolbarButton, { key: 'Escape' });
      expect(toolbar.className).toContain('opacity-0');
      expect(document.activeElement).toBe(viewport);

      // Press Ctrl+F6 again to enter toolbar, then Ctrl+F6 a second time to leave DesktopViewer to host tab bar
      fireEvent.keyDown(viewport, { key: 'F6', keyCode: 117, ctrlKey: true });
      expect(document.activeElement).toBe(firstToolbarButton);
      fireEvent.keyDown(firstToolbarButton, { key: 'F6', keyCode: 117, ctrlKey: true });
      expect(document.activeElement?.id).toBe('terminal-tab-rdp-1');
    });
  });

  describe('CodeEditor Ctrl+F6 escape and Ctrl+Shift+M Tab-focus toggle', () => {
    it('exits editor on Ctrl+F6 / Ctrl+Shift+F6 and toggles indentWithTab with Ctrl+Shift+M and polite announcement', () => {
      const handleChange = vi.fn();
      const { container } = renderInAppShell(
        'edit-1',
        <CodeEditor
          value="hello"
          onChange={handleChange}
          filename="app.ts"
        />,
      );

      const cmContent = container.querySelector<HTMLElement>('.cm-content')!;
      const hint = container.querySelector<HTMLElement>('[data-focus-escape-hint="editor"]')!;
      expect(cmContent).toBeTruthy();
      expect(cmContent.getAttribute('aria-describedby')).toBe(hint.id);

      // Keyboard focus entry shows hint and announces once
      act(() => {
        cmContent.focus();
      });
      fireEvent.focus(cmContent);
      expect(hint.className).toContain('opacity-100');
      const liveStatus = document.body.querySelector('div.sr-only[role="status"]');
      expect(liveStatus?.textContent).toContain('F6');

      // Plain Ctrl+m (without Shift) must NOT toggle Tab-moves-focus (reserved for toggleRightSidebar)
      fireEvent.keyDown(cmContent, {
        key: 'm',
        code: 'KeyM',
        ctrlKey: true,
        shiftKey: false,
      });
      expect(liveStatus?.textContent).not.toContain('Tab key now moves focus');

      // By default, Tab indents text
      fireEvent.keyDown(cmContent, { key: 'Tab', code: 'Tab' });
      expect(handleChange).toHaveBeenCalled();
      const afterIndent = handleChange.mock.calls.at(-1)?.[0] as string;
      expect(afterIndent.length).toBeGreaterThan('hello'.length);
      handleChange.mockClear();

      // Toggle Tab-moves-focus with Ctrl+Shift+M
      fireEvent.keyDown(cmContent, {
        key: 'M',
        code: 'KeyM',
        ctrlKey: true,
        shiftKey: true,
      });
      expect(liveStatus?.textContent).toContain('Tab key now moves focus out of the editor');

      // Now Tab does NOT indent text (indentWithTab is removed from Compartment)
      const tabEvent = new KeyboardEvent('keydown', {
        key: 'Tab',
        code: 'Tab',
        bubbles: true,
        cancelable: true,
      });
      cmContent.dispatchEvent(tabEvent);
      expect(handleChange).not.toHaveBeenCalled();
      expect(tabEvent.defaultPrevented).toBe(false);

      // Toggle back with Ctrl+Shift+M
      fireEvent.keyDown(cmContent, {
        key: 'M',
        code: 'KeyM',
        ctrlKey: true,
        shiftKey: true,
      });
      expect(liveStatus?.textContent).toContain('Tab key now indents text in the editor');

      // Ctrl+F6 exits editor to owning tab button
      fireEvent.keyDown(cmContent, { key: 'F6', ctrlKey: true, code: 'F6' });
      expect(document.activeElement?.id).toBe('terminal-tab-edit-1');

      // Ctrl+Shift+F6 exits editor to previous landmark
      act(() => {
        cmContent.focus();
      });
      fireEvent.keyDown(cmContent, { key: 'F6', ctrlKey: true, code: 'F6', shiftKey: true });
      expect(document.activeElement?.id).toBe('nav-conn-btn');
    });
  });
});
