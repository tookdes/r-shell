import React from 'react';
import { useTranslation } from 'react-i18next';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { SearchAddon } from '@xterm/addon-search';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { invoke } from '@tauri-apps/api/core';
import { readText as readClipboardText, writeText as writeClipboardText } from '@tauri-apps/plugin-clipboard-manager';
import { save } from '@tauri-apps/plugin-dialog';
import { writeTextFile } from '@tauri-apps/plugin-fs';
import { loadAppearanceSettings, getThemeAwareTerminalOptions, getThemeAwareTerminalTheme, terminalThemes, defaultTerminalTheme } from '../lib/terminal-config';
import { TerminalContextMenu } from './terminal/terminal-context-menu';
import { TerminalSearchBar, type TerminalSearchState } from './terminal/terminal-search-bar';
import { toast } from 'sonner';
import { signalReady } from '../lib/restoration-manager';
import { useTerminalCallbacks } from '../lib/terminal-callbacks-context';
import { loadConnectionTransportSettings } from '../lib/connection-transport-settings';
import {
  buildPtyInputFrame,
  encodeModifiedEnterCsiU,
  normalizePtyInput,
  waitForPtySendCapacity,
  PtyInputBarrier,
} from '../lib/pty-input';
import { routePtyOutputFrame } from '../lib/pty-output-frame';
import { getWebSocketUrl } from '../lib/websocket-endpoint';
import {
  configureTerminalDiagnostics,
  flushTerminalDiagnostics,
  recordTerminalDiagnostic,
  shortConnectionHash,
} from '../lib/terminal-diagnostics';
import i18n from '../lib/i18n';
import { registerMacTerminalInput } from '../lib/terminal-mac-input';
import { registerTerminalWorkingDirectoryHandler } from '../lib/terminal-working-directory';
import { TERMINAL_COMMAND_EVENT, type TerminalCommandDetail } from '../lib/terminal-commands';
import {
  createZmodemTransferController,
  type ZmodemTransferController,
} from '../lib/zmodem-transfer';
import { announce } from '../lib/live-announcer';
import {
  escapeFocusFromView,
  isFocusEscapeKey,
  isKeyboardInputModality,
} from '../lib/focus-escape';
import { cn } from './ui/utils';
import '@xterm/xterm/css/xterm.css';

interface PtyTerminalProps {
  connectionId: string;
  connectionName: string;
  host?: string;
  username?: string;
  appearanceKey?: number;
  themeKey?: number;
  isActive?: boolean;
  onConnectionStatusChange?: (connectionId: string, status: 'connected' | 'connecting' | 'disconnected' | 'pending') => void;
  onOutput?: (connectionId: string) => void;
}

/**
 * PTY-based Interactive Terminal Component
 * 
 * This terminal uses a persistent PTY (pseudo-terminal) session for full interactivity.
 * It supports all interactive commands like vim, less, more, top, etc.
 * 
 * Communication is done via WebSocket for low-latency bidirectional streaming.
 */

function isAutoReconnectEnabled(): boolean {
  return loadConnectionTransportSettings().autoReconnect;
}

export function PtyTerminal({
  connectionId,
  connectionName,
  host = 'localhost', 
  username = 'user',
  appearanceKey = 0,
  themeKey = 0,
  isActive = true,
  onConnectionStatusChange,
  onOutput,
}: PtyTerminalProps) {
  const { t } = useTranslation();
  const { onReconnectTab, onWorkingDirectoryChange } = useTerminalCallbacks();
  const onReconnectTabRef = React.useRef(onReconnectTab);
  React.useEffect(() => {
    onReconnectTabRef.current = onReconnectTab;
  }, [onReconnectTab]);
  const terminalRef = React.useRef<HTMLDivElement | null>(null);
  const xtermRef = React.useRef<XTerm | null>(null);
  const fitRef = React.useRef<FitAddon | null>(null);
  const searchRef = React.useRef<SearchAddon | null>(null);
  const wsRef = React.useRef<WebSocket | null>(null);
  const rendererRef = React.useRef<string>('dom');
  const clipboardAddonRef = React.useRef<ClipboardAddon | null>(null);
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const initialIsActiveRef = React.useRef(isActive);
  const wasActiveRef = React.useRef(false);
  const onOutputRef = React.useRef(onOutput);
  const activeRef = React.useRef(isActive);
  const framesReceivedRef = React.useRef(0);
  const bytesReceivedRef = React.useRef(0);
  const wrongConnectionFramesDroppedRef = React.useRef(0);
  const outputWatermarkRef = React.useRef(0);
  
  // Search bar state
  const [searchVisible, setSearchVisible] = React.useState(false);
  const searchVisibleRef = React.useRef(false);
  React.useEffect(() => {
    searchVisibleRef.current = searchVisible;
  }, [searchVisible]);
  const [searchFocusTrigger, setSearchFocusTrigger] = React.useState(0);
  const searchStateRef = React.useRef<TerminalSearchState>({ query: '', caseSensitive: false, regex: false });
  const [hasSelection, setHasSelection] = React.useState(false);

  // Scrollbar visibility — only show when buffer overflows the visible rows
  const [hasScrollableContent, setHasScrollableContent] = React.useState(false);

  // Unique CSS scoping class for this instance — prevents dynamic scrollbar rules
  // injected via <style> from bleeding across multiple mounted terminals on the page.
  const scopeId = React.useId().replace(/:/g, '');
  const focusHintId = `pty-focus-hint-${scopeId}`;
  const [showFocusHint, setShowFocusHint] = React.useState(false);
  
  // Track whether terminal was created with background image (determines renderer choice)
  // Track connection status to avoid duplicate notifications
  const connectionStatusRef = React.useRef<'connected' | 'connecting' | 'disconnected'>('connecting');

  React.useEffect(() => {
    onOutputRef.current = onOutput;
  }, [onOutput]);

  React.useEffect(() => {
    activeRef.current = isActive;
  }, [isActive]);

  React.useEffect(() => {
    configureTerminalDiagnostics((events) =>
      invoke<void>('append_terminal_diagnostics', { events }),
    );

    const connectionHash = shortConnectionHash(connectionId);
    const snapshot = (
      event: string,
      flags: { fit?: boolean; resize?: boolean; dispose?: boolean; reconnect?: boolean } = {},
    ) => {
      const term = xtermRef.current;
      const ws = wsRef.current;
      const websocketState = ws
        ? ['connecting', 'open', 'closing', 'closed'][ws.readyState] ?? `unknown-${ws.readyState}`
        : 'none';
      recordTerminalDiagnostic({
        event,
        connectionHash,
        renderer: rendererRef.current,
        active: activeRef.current,
        cols: term?.cols,
        rows: term?.rows,
        websocketState,
        ptyGeneration: ptyGenerationRef.current ?? undefined,
        framesReceived: framesReceivedRef.current,
        bytesReceived: bytesReceivedRef.current,
        wrongConnectionFramesDropped: wrongConnectionFramesDroppedRef.current,
        outputWatermark: outputWatermarkRef.current,
        ...flags,
      });
    };

    snapshot('component_mounted');
    const heartbeat = window.setInterval(() => snapshot('heartbeat'), 5000);
    const flush = () => { void flushTerminalDiagnostics(); };
    const flushWhenHidden = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('beforeunload', flush);
    document.addEventListener('visibilitychange', flushWhenHidden);

    return () => {
      window.clearInterval(heartbeat);
      window.removeEventListener('beforeunload', flush);
      document.removeEventListener('visibilitychange', flushWhenHidden);
      snapshot('component_disposed', { dispose: true });
      flush();
    };
  }, [connectionId]);
  
  // PTY session generation — used in Close to avoid stale-close races
  const ptyGenerationRef = React.useRef<number | null>(null);
  
  // Reconnect key — incrementing this forces the main effect to tear down and rebuild
  const [reconnectKey, setReconnectKey] = React.useState(0);
  
  // Exponential backoff reconnection tracking
  const reconnectAttemptsRef = React.useRef(0);
  const MAX_RECONNECT_ATTEMPTS = 5;
  
  // Auto-reconnect tracking after a successful session drops (e.g. sleep/wake, server timeout)
  const autoReconnectAfterDropRef = React.useRef(0);
  const MAX_AUTO_RECONNECT_AFTER_DROP = 5;

  const inputEncoderRef = React.useRef(new TextEncoder());
  // Cached UTF-8 bytes of the connection id — the binary frame format needs
  // them on every keystroke, so encode once instead of per-keystroke.
  const connectionIdBytesRef = React.useRef<Uint8Array | null>(null);
  if (connectionIdBytesRef.current === null) {
    connectionIdBytesRef.current = inputEncoderRef.current.encode(connectionId);
  }
  // Whether modified Enter (Shift/Ctrl/Alt/Meta+Enter) should be sent as a
  // CSI u key sequence. Kept in a ref so the key handler (attached once per
  // mount) always reads the current preference without rebuilding the session.
  const sendModifiedEnterRef = React.useRef(false);

  const sendRawInputToPty = React.useCallback((dataBytes: Uint8Array): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    const frame = buildPtyInputFrame(connectionIdBytesRef.current!, dataBytes);
    try {
      ws.send(frame.buffer);
      return true;
    } catch (_error) {
      return false;
    }
  }, [connectionId]);

  const sendInputToPty = React.useCallback((data: string): boolean => {

    // PTY shells expect CR as the line terminator. Never forward CRLF:
    // after a trailing `\`, bash line-continuation is "backslash + single
    // newline". Sending `\r\n` becomes two line ends (continue, then empty
    // submit), so `ls \` + Enter + `-a` runs as two commands (#37).
    //
    const normalizedInput = normalizePtyInput(data);
    const dataBytes = inputEncoderRef.current.encode(normalizedInput);
    return sendRawInputToPty(dataBytes);
  }, [sendRawInputToPty]);

  const pasteClipboardIntoPty = React.useCallback(async () => {
    try {
      const text = await readClipboardText();
      if (!text) return;
      const term = xtermRef.current;
      if (!term) {
        toast.error(t('ptyTerminal.terminalNotConnected'));
        return;
      }
      // term.paste() routes through xterm's onData handler,
      // which calls sendInputToPty with proper bracketed paste wrapping
      term.paste(text);
    } catch (_error) {
      toast.error(t('ptyTerminal.failedToReadClipboard'));
    }
  }, []);


  // Get appearance settings - reloads when appearanceKey changes
  const appearance = React.useMemo(() => loadAppearanceSettings(), [appearanceKey]);

  const completeVisibleActivation = React.useCallback((): boolean => {
    if (!activeRef.current) return false;
    if (wasActiveRef.current) return true;

    const term = xtermRef.current;
    const fitAddon = fitRef.current;
    const container = containerRef.current;
    if (!term || !fitAddon || !container) return false;
    if (container.offsetWidth <= 0 || container.offsetHeight <= 0) return false;

    fitAddon.fit();
    recordTerminalDiagnostic({
      event: 'fit_active_tab',
      connectionHash: shortConnectionHash(connectionId),
      renderer: rendererRef.current,
      active: true,
      cols: term.cols,
      rows: term.rows,
      fit: true,
    });
    if (term.rows > 0) {
      term.refresh(0, term.rows - 1);
    }
    term.focus();
    wasActiveRef.current = true;
    return true;
  }, [connectionId]);
  
  React.useEffect(() => {
    if (!terminalRef.current) return;

    // Load appearance settings
    const appearance = loadAppearanceSettings();
    const termOptions = getThemeAwareTerminalOptions(appearance);

    // Create terminal with user's appearance settings
    const term = new XTerm(termOptions);
    const workingDirectoryDisposable = registerTerminalWorkingDirectoryHandler(
      term.parser,
      (path) => onWorkingDirectoryChange?.(connectionId, path),
    );

    const fitAddon = new FitAddon();
    const webLinks = new WebLinksAddon();
    const searchAddon = new SearchAddon();
    const unicode11Addon = new Unicode11Addon();
    
    term.loadAddon(fitAddon);
    term.loadAddon(webLinks);
    term.loadAddon(searchAddon);
    term.loadAddon(unicode11Addon);
    if (term.unicode) {
      term.unicode.activeVersion = '11';
    }
    const clipboardAddon = new ClipboardAddon();
    term.loadAddon(clipboardAddon);
    clipboardAddonRef.current = clipboardAddon;
    
    term.open(terminalRef.current);
    const macInputDisposable = registerMacTerminalInput(term);
    
    // WebGL is intentionally disabled on the current stable xterm stack.
    // Equal Terminal instances can share a WebGL texture atlas; clearing that
    // atlas from one tab can corrupt glyph rendering in sibling tabs. The xterm
    // default DOM renderer does not share that GPU atlas and is the safe fallback.
    rendererRef.current = 'dom';
    recordTerminalDiagnostic({
      event: 'renderer_ready',
      connectionHash: shortConnectionHash(connectionId),
      renderer: 'dom',
      active: activeRef.current,
      cols: term.cols,
      rows: term.rows,
    });

    fitAddon.fit();
    recordTerminalDiagnostic({
      event: 'fit',
      connectionHash: shortConnectionHash(connectionId),
      renderer: 'dom',
      active: activeRef.current,
      cols: term.cols,
      rows: term.rows,
      fit: true,
    });

    // Store refs
    xtermRef.current = term;
    fitRef.current = fitAddon;
    searchRef.current = searchAddon;

    // Link xterm's helper textarea to the keyboard focus-exit hint for screen readers.
    term.textarea?.setAttribute('aria-describedby', focusHintId);

    // Scrollbar visibility: show only when content overflows the viewport.
    const checkScrollability = () => {
      setHasScrollableContent(term.buffer.active.length > term.rows);
    };
    const lineFeedDisposable = term.onLineFeed(checkScrollability);

    // Focus terminal to enable keyboard input when this tab is mounted active.
    if (initialIsActiveRef.current) {
      term.focus();
    }
    
    // Track selection changes for context menu
    term.onSelectionChange(() => {
      setHasSelection(term.hasSelection());
    });

    // NOTE: No custom paste event listener needed — xterm.js registers its own
    // paste handler on the textarea that reads clipboard data, applies bracketed
    // paste mode wrapping (ESC[200~/ESC[201~), and fires onData → sendInputToPty.
    // Adding a second listener here caused double-paste on Ctrl+V.
    // The context menu paste path (handlePaste → pasteClipboardIntoPty → term.paste())
    // remains intact for right-click paste.

    // Custom key event handler to allow certain shortcuts to pass through to the app
    term.attachCustomKeyEventHandler((event) => {
      // During IME composition (Chinese/Japanese/Korean input methods, or any
      // input-method software), hand the event straight to xterm's internal
      // CompositionHelper.  Returning `true` means "let xterm process it",
      // and xterm will then check `_compositionHelper.keydown()` which knows
      // how to handle composition key events (keyCode 229, etc.).
      //
      // Without this guard, fast typing during composition or pressing Space
      // to select a candidate can race with the custom-handler logic and
      // cause characters to be swallowed or duplicated.
      //
      // Reference: VS Code terminal does the same early-return.
      if (event.isComposing || event.keyCode === 229) {
        return true;
      }

      // xterm.js invokes this handler for keydown, keypress, AND keyup events.
      // Without this guard, clipboard shortcuts (Ctrl+C copy, Ctrl+V paste, etc.)
      // fire once per event type — causing 2-3× duplicate operations.
      // Only process keydown; let xterm handle keypress/keyup normally.
      if (event.type !== 'keydown') {
        return true;
      }

      // Focus-escape shortcut (WCAG 2.2 SC 2.1.2): Ctrl+F6 moves focus to the owning
      // tab button and Ctrl+Shift+F6 moves to the previous landmark without sending
      // any bytes to the PTY.
      if (isFocusEscapeKey(event) && escapeFocusFromView(containerRef.current, {
        reverse: event.shiftKey,
        fallbackTabId: connectionId,
      })) {
        event.preventDefault();
        event.stopPropagation();
        return false;
      }

      // Modified Enter (Shift/Ctrl/Alt/Meta+Enter) is folded by xterm into a
      // plain `\r`, so terminal apps like opencode cannot tell it apart from a
      // regular Enter (which they treat as "send message"). When the setting
      // is enabled, send the standard CSI u key sequence (e.g. Shift+Enter →
      // ESC[13;2u) instead, matching Windows Terminal's sendInput mapping.
      if (event.key === 'Enter' && (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)) {
        if (sendModifiedEnterRef.current) {
          event.preventDefault();
          sendInputToPty(encodeModifiedEnterCsiU(event));
          return false;
        }
        // Setting disabled: keep xterm's default behaviour (plain Enter).
        return true;
      }

      // Prevent the ContextMenu key from sending unintended sequences to the remote PTY.
      if (event.key === 'ContextMenu') {
        return false;
      }

      const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
      const modKey = isMac ? event.metaKey : event.ctrlKey;
      const key = event.key.toLowerCase();
      
      // Handle copy shortcut
      if (modKey && key === 'c' && term.hasSelection()) {
        // Allow copy to happen
        const selection = term.getSelection();
        writeClipboardText(selection).catch(() => {
          console.error('Failed to copy');
        });
        return false;
      }

      // Windows/Linux: xterm interprets Ctrl+V as the control byte 0x16
      // instead of a clipboard paste. Route the plain shortcut through the
      // existing clipboard path exactly once. macOS keeps native Cmd+V and
      // literal Ctrl+V (quoted-insert) behavior.
      if (!isMac && event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && key === 'v') {
        event.preventDefault();
        void pasteClipboardIntoPty();
        return false;
      }

      // Handle search shortcut
      if (modKey && key === 'f') {
        event.preventDefault();
        setSearchVisible(true);
        setSearchFocusTrigger(prev => prev + 1);
        return false;
      }
      
      // Intentionally do NOT intercept Ctrl/Cmd+A: shells use it for "beginning of line".
      // Select-all remains available via the terminal context menu when implemented.
      
      // Search navigation owns F3 only while the search bar is open.
      // Otherwise remote TUIs/applications must receive F3 unchanged.
      if (event.key === 'F3') {
        if (!searchVisibleRef.current) {
          return true;
        }
        event.preventDefault();
        const search = searchRef.current;
        const { query, caseSensitive, regex } = searchStateRef.current;
        if (search && query) {
          if (event.shiftKey) {
            search.findPrevious(query, { caseSensitive, regex });
          } else {
            search.findNext(query, { caseSensitive, regex });
          }
        } else {
          setSearchFocusTrigger(prev => prev + 1);
        }
        return false;
      }
      
      // Let terminal handle all other keys normally
      return true;
    });

    // WKWebView can swallow the native `mouseup` entirely — it never reaches any
    // JS listener (not xterm's document listener, nor a container-level relay).
    // When that happens xterm.js's SelectionService stays stuck in "drag" mode:
    // its document-level mousemove listener keeps extending the selection even
    // though no button is held, and only ESC (which fires onUserInput →
    // clearSelection) recovers.
    //
    // mouseup-based relays cannot fix this because the event never arrives. But
    // `mousemove` IS still delivered (that's exactly what causes the runaway
    // selection). So we track the drag ourselves and detect the swallowed
    // mouseup on the next mousemove: if the mouse moves with no buttons held
    // (`e.buttons === 0`) while a left-button drag is supposedly active, the
    // mouseup was lost. We then dispatch a synthetic mouseup on the document so
    // xterm's SelectionService._handleMouseUp runs and removes its stuck
    // document-level mousemove/mouseup listeners — without clearing the visible
    // selection (unlike clearSelection()).
    //
    // Capture-phase listeners are used so they run before xterm's own
    // bubble-phase handlers, guaranteeing the stuck listener is removed before
    // it can extend the selection for the current event.
    const selectionDoc = term.element?.ownerDocument;
    let selectionDragInProgress = false;
    const trackSelectionDragStart = (e: MouseEvent) => {
      if (e.button === 0) selectionDragInProgress = true;
    };
    const trackSelectionDragEnd = () => {
      selectionDragInProgress = false;
    };
    const detectStuckSelectionDrag = (e: MouseEvent) => {
      if (selectionDragInProgress && e.buttons === 0 && selectionDoc) {
        selectionDragInProgress = false;
        selectionDoc.dispatchEvent(new MouseEvent('mouseup', {
          bubbles: true,
          cancelable: true,
          view: window,
          button: 0,
          buttons: 0,
          clientX: e.clientX,
          clientY: e.clientY,
          detail: e.detail,
        }));
      }
    };
    if (selectionDoc) {
      selectionDoc.addEventListener('mousedown', trackSelectionDragStart, true);
      selectionDoc.addEventListener('mouseup', trackSelectionDragEnd, true);
      selectionDoc.addEventListener('mousemove', detectStuckSelectionDrag, true);
    }

    // Welcome message
    term.writeln('\x1b[1;32m━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\x1b[0m');
    term.writeln(`\x1b[1;36m  ${connectionName}\x1b[0m`);
    term.writeln(`\x1b[90m  ${username}@${host}\x1b[0m`);
    term.writeln('\x1b[1;32m━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\x1b[0m');
    term.write('\r\n');

    let isRunning = true;
    // Last geometry known to have reached the PTY. A resize observed while
    // the WebSocket is unavailable is kept pending rather than marked sent.
    let lastSentCols = term.cols;
    let lastSentRows = term.rows;
    let pendingResize: { cols: number; rows: number } | null = null;
    // Tracks whether a PTY session has been successfully established in this
    // effect run. Reset to false when we initiate an auto-reconnect after a
    // drop so the reconnect loop can function normally.
    let hasEverConnected = false;
    // Set when a drop triggers auto-reconnect, so the Success message can
    // warn the user that a fresh shell was started.
    let isReconnectAfterDrop = false;

    // RAF write batching state — lifted to effect scope so cleanup can cancel.
    let writeBuffer = '';
    let watermark = 0;
    let bufferedFrameBytes: number[] = [];
    let rafId: number | null = null;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let flushWhenBackgrounded = () => {};
    const onVisibilityChange = () => {
      if (document.hidden) flushWhenBackgrounded();
    };
    const onWindowBlur = () => flushWhenBackgrounded();
    const clearScheduledFlush = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (flushTimer !== null) clearTimeout(flushTimer);
      rafId = null;
      flushTimer = null;
    };
    let zmodemController: ZmodemTransferController | null = null;
    let inputBarrier: PtyInputBarrier | null = null;
    let zmodemActive = false;

    // If StartPty never confirms, escalate to the fork's full reconnect path
    // instead of leaving the tab stuck indefinitely.
    const START_PTY_WATCHDOG_MS = 8000;
    let startPtyWatchdog: ReturnType<typeof setTimeout> | null = null;
    let ptyHandshakeDone = false;
        
    // CRITICAL: Wait for terminal to have proper dimensions before connecting
    // Hidden terminals (display: none) may have cols=10, rows=5 which breaks PTY
    const waitForProperSize = () => {
      return new Promise<void>((resolve) => {
        const MAX_WAIT_MS = 10_000; // Give up after 10 seconds (tab is probably hidden)
        const startTime = Date.now();

        const checkSize = () => {
          if (!isRunning) return;

          // Refit to get latest dimensions
          fitAddon.fit();
          
          // Consider terminal properly sized if it has reasonable dimensions
          // Typical minimum: 80x24, but we'll accept 40x10 as minimum
          if (term.cols >= 40 && term.rows >= 10) {
            console.log(`[PTY Terminal] [${connectionId}] Terminal properly sized: ${term.cols}x${term.rows}`);
            resolve();
          } else if (Date.now() - startTime > MAX_WAIT_MS) {
            // Tab is likely hidden (display: none). Proceed with fallback size;
            // the terminal will re-fit and send Resize when it becomes visible.
            console.log(`[PTY Terminal] [${connectionId}] Size wait timed out (${term.cols}x${term.rows}), proceeding with fallback`);
            resolve();
          } else {
            // Terminal still too small (probably hidden), retry after 100ms
            setTimeout(checkSize, 100);
          }
        };
        
        // Start checking after a brief delay
        setTimeout(checkSize, 50);
      });
    };

    // Connect to WebSocket server
    const connectWebSocket = async () => {
      // Geometry carried by the current StartPty request. PtyStarted uses
      // this to detect a fit that raced the backend SSH-channel setup.
      let startPtyDims: { cols: number; rows: number } | null = null;
      // CRITICAL: Wait for terminal to be properly sized before starting PTY
      await waitForProperSize();
      if (!isRunning) return;
      
      // Notify parent that we're connecting
      if (connectionStatusRef.current !== 'connecting') {
        connectionStatusRef.current = 'connecting';
        onConnectionStatusChange?.(connectionId, 'connecting');
      }
      
      // Wait for the backend to publish the authenticated WebSocket endpoint.
      // Never guess a port or omit the per-launch token.
      let wsUrl: string | null = null;
      for (let attempt = 0; attempt < 12; attempt += 1) {
        if (!isRunning) return;
        try {
          wsUrl = await getWebSocketUrl();
          break;
        } catch (_error) {
          if (!isRunning) return;
          if (attempt === 11) {
            term.write('\r\n\x1b[31m[Failed to resolve WebSocket endpoint]\x1b[0m\r\n');
            connectionStatusRef.current = 'disconnected';
            onConnectionStatusChange?.(connectionId, 'disconnected');
            return;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      }
      if (!isRunning) return;
      if (!wsUrl) {
        term.write('\r\n\x1b[31m[WebSocket endpoint unavailable]\x1b[0m\r\n');
        connectionStatusRef.current = 'disconnected';
        onConnectionStatusChange?.(connectionId, 'disconnected');
        return;
      }

      console.log(`[PTY Terminal] [${connectionId}] Connecting to WebSocket...`);
      const ws = new WebSocket(wsUrl);
      // Receive PTY output as ArrayBuffer so we can avoid the JSON overhead of
      // encoding Vec<u8> as integer arrays.  The backend sends binary output
      // frames with the format: [0x01][id_len: u16 BE][connection_id][payload]
      ws.binaryType = 'arraybuffer';
      // One streaming TextDecoder per WebSocket connection: preserves UTF-8
      // multi-byte sequences that may be split across successive output frames.
      const outputDecoder = new TextDecoder('utf-8');
      wsRef.current = ws;
      // A socket can be replaced without remounting this effect, and already-
      // dispatched frame/timer callbacks may run after cancellation.
      let socketClosed = false;
      const isCurrentSocket = () => isRunning && !socketClosed && wsRef.current === ws;
      const socketClosedError = () => new Error(i18n.t('ptyTerminal.zmodem.socketClosed'));
      const writerBarrier = new PtyInputBarrier(barrier_id => {
        if (!isCurrentSocket() || ws.readyState !== WebSocket.OPEN) throw socketClosedError();
        ws.send(JSON.stringify({ type: 'InputBarrier', connection_id: connectionId, barrier_id }));
      });
      inputBarrier = writerBarrier;

      ws.onopen = () => {
        if (!isCurrentSocket()) return;
        console.log(`[PTY Terminal] [${connectionId}] WebSocket connected`);
        recordTerminalDiagnostic({
          event: 'websocket_open',
          connectionHash: shortConnectionHash(connectionId),
          renderer: rendererRef.current,
          active: activeRef.current,
          cols: term.cols,
          rows: term.rows,
          websocketState: 'open',
          ptyGeneration: ptyGenerationRef.current ?? undefined,
          framesReceived: framesReceivedRef.current,
          bytesReceived: bytesReceivedRef.current,
          wrongConnectionFramesDropped: wrongConnectionFramesDroppedRef.current,
          outputWatermark: outputWatermarkRef.current,
        });
        term.writeln('\x1b[32m✓ WebSocket connected\x1b[0m');
        
        // Start PTY session with a stable geometry snapshot.
        const startCols = term.cols;
        const startRows = term.rows;
        startPtyDims = { cols: startCols, rows: startRows };
        const startMsg = {
          type: 'StartPty',
          connection_id: connectionId,
          cols: startCols,
          rows: startRows,
        };
        console.log(`[PTY Terminal] [${connectionId}] Starting PTY connection with ${startCols}x${startRows}`);
        ws.send(JSON.stringify(startMsg));

        ptyHandshakeDone = false;
        if (startPtyWatchdog) clearTimeout(startPtyWatchdog);
        startPtyWatchdog = setTimeout(() => {
          if (!isCurrentSocket() || ptyHandshakeDone) return;
          startPtyWatchdog = null;
          console.warn(`[PTY Terminal] [${connectionId}] StartPty handshake timed out; escalating to full reconnect`);
          if (connectionStatusRef.current !== 'disconnected') {
            connectionStatusRef.current = 'disconnected';
            onConnectionStatusChange?.(connectionId, 'disconnected');
          }
          const fullReconnect = onReconnectTabRef.current;
          if (fullReconnect) {
            void fullReconnect(connectionId);
          } else {
            reconnectAttemptsRef.current = 0;
            setReconnectKey((previous) => previous + 1);
          }
          if (ws.readyState === WebSocket.OPEN) ws.close();
        }, START_PTY_WATCHDOG_MS);

        // Flush the latest resize observed before this socket became OPEN.
        if (pendingResize) {
          const { cols, rows } = pendingResize;
          pendingResize = null;
          if (cols !== startCols || rows !== startRows) {
            ws.send(JSON.stringify({ type: 'Resize', connection_id: connectionId, cols, rows }));
          }
          lastSentCols = cols;
          lastSentRows = rows;
        }
      };

      // =========================================================================
      // RAF-Based Write Batching + Watermark Flow Control
      //
      // Based on xterm.js best practices:
      // - http://xtermjs.org/docs/guides/flowcontrol/
      // - https://github.com/github/copilot-cli/issues/1805 (4-layer solution)
      //
      // Problem: calling term.write() for every WebSocket frame creates hundreds
      // of write operations per second, each with its own callback. This
      // overwhelms xterm's internal write buffer (hardcoded 50 MB limit) and
      // creates massive GC pressure from per-chunk closures.
      //
      // Solution:
      // 1. Accumulate all incoming frames in a string buffer.
      // 2. Flush once per requestAnimationFrame (~60 writes/s instead of 100+).
      // 3. Return exactly one Resume credit per backend output frame after
      //    xterm processes the RAF batch. This keeps the backend semaphore bounded
      //    without shrinking the window when several frames coalesce into one write.
      // =========================================================================

      // The initial window is seeded without a byte count. Subsequent Resume
      // messages identify the actual consumed payload size, so SSH can reopen
      // only the corresponding receive window after disk/xterm processing.
      const grantCredit = (outputBytes?: number) => {
        if (!isCurrentSocket() || ws.readyState !== WebSocket.OPEN) return;
        ws.send(JSON.stringify({
          type: 'Resume',
          connection_id: connectionId,
          ...(outputBytes === undefined ? {} : { output_bytes: outputBytes }),
        }));
      };

      const flushWriteBuffer = () => {
        if (!isCurrentSocket()) return;
        flushTimer = null;
        if (!writeBuffer) return;

        const data = writeBuffer;
        const bytesToReturn = bufferedFrameBytes;
        writeBuffer = '';
        bufferedFrameBytes = [];

        // Single write per animation frame — the key optimisation.
        // Reduces term.write() calls from hundreds/s to ~60/s.
        term.write(data, () => {
          if (!isRunning) return;
          // xterm finished processing this batch — update the diagnostic byte
          // watermark, then return one backend permit for every frame batched.
          watermark = Math.max(watermark - data.length, 0);
          outputWatermarkRef.current = watermark;
          for (const outputBytes of bytesToReturn) grantCredit(outputBytes);
        });

        // If more data arrived during the write, schedule another flush
        if (writeBuffer) {
          scheduleOutputFlush();
        }
      };

      const scheduleOutputFlush = () => {
        if (!isCurrentSocket() || flushTimer !== null) return;
        // A frame still pending after its timer fired means rendering is
        // paused. Drain subsequent credit windows without another 1s wait.
        if (document.hidden || rafId !== null) {
          flushTimer = setTimeout(flushWriteBuffer, 0);
          return;
        }
        rafId = requestAnimationFrame(() => {
          if (!isCurrentSocket()) return;
          rafId = null;
          if (flushTimer !== null) clearTimeout(flushTimer);
          flushWriteBuffer();
        });
        // WKWebView can pause frames even when the page reports visible.
        // Keep this frame queued so its arrival restores normal batching.
        flushTimer = setTimeout(flushWriteBuffer, 1000);
      };

      flushWhenBackgrounded = () => {
        if (!isCurrentSocket() || !writeBuffer) return;
        if (flushTimer !== null) clearTimeout(flushTimer);
        flushTimer = setTimeout(flushWriteBuffer, 0);
      };

      const enqueueOutput = (text: string, outputBytes = 0) => {
        if (!isCurrentSocket()) return;
        // A streaming TextDecoder can retain an incomplete UTF-8 sequence and
        // produce no text for a consumed frame. Return that frame's permit now
        // or the two-credit pipeline can stall on a split multibyte character.
        if (!text) {
          if (outputBytes > 0) grantCredit(outputBytes);
          return;
        }
        writeBuffer += text;
        watermark += text.length;
        if (outputBytes > 0) bufferedFrameBytes.push(outputBytes);
        outputWatermarkRef.current = watermark;
        scheduleOutputFlush();
      };

      // ZMODEM detection runs as a side-channel. Normal terminal output is
      // displayed immediately and byte-identically to the pre-ZMODEM build —
      // it is never buffered and never routed through the sentry while idle.
      // The sentry only takes over when a real ZMODEM session is active.
      void createZmodemTransferController({
        send(bytes) {
          // A ZMODEM session belongs to the WebSocket that detected it. Never
          // spill queued protocol bytes into a replacement socket after reconnect.
          if (wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) {
            return false;
          }
          const frame = buildPtyInputFrame(connectionIdBytesRef.current!, bytes);
          try {
            ws.send(frame.buffer);
            return true;
          } catch (_error) {
            return false;
          }
        },
        async waitForSendDrain(signal) {
          if (!isCurrentSocket() || ws.readyState !== WebSocket.OPEN) throw socketClosedError();
          const ready = await waitForPtySendCapacity(ws, { signal });
          if (!ready || !isCurrentSocket()) throw socketClosedError();
          // Ordered behind all binary writes for this 64 KiB file chunk,
          // not merely behind writes to WebView's local TCP queue.
          await writerBarrier.wait(signal);
        },
        writeTerminal(bytes) {
          if (bytes.length > 0) {
            enqueueOutput(outputDecoder.decode(bytes, { stream: true }), 0);
          }
        },
        setActive(active) {
          zmodemActive = active;
        },
        notifySuccess(message) {
          toast.success(message);
        },
        notifyError(message) {
          toast.error(message);
        },
        notifyInfo(message) {
          toast.info(message);
        },
      }).then((controller) => {
        if (!isRunning || wsRef.current !== ws || ws.readyState >= WebSocket.CLOSING) {
          // A never-installed, idle controller has nothing to abort; its
          // setActive callback would stomp the new socket's transfer state.
          return;
        }
        zmodemController = controller;
      }).catch((error: unknown) => {
        console.error('[PTY Terminal] Failed to initialize ZMODEM support:', error);
      });

      ws.onmessage = (event) => {
        if (!isCurrentSocket()) return;
        // Binary frames carry raw PTY output.
        // Format: [0x01][id_len: u16 BE][connection_id bytes][payload bytes]
        if (event.data instanceof ArrayBuffer) {
          const routed = routePtyOutputFrame(event.data, connectionId);
          if (routed.wrongConnection) {
            wrongConnectionFramesDroppedRef.current += 1;
            recordTerminalDiagnostic({
              event: 'wrong_connection_frame_dropped',
              connectionHash: shortConnectionHash(connectionId),
              renderer: rendererRef.current,
              active: activeRef.current,
              cols: term.cols,
              rows: term.rows,
              websocketState: 'open',
              ptyGeneration: ptyGenerationRef.current ?? undefined,
              framesReceived: framesReceivedRef.current,
              bytesReceived: bytesReceivedRef.current,
              wrongConnectionFramesDropped: wrongConnectionFramesDroppedRef.current,
              outputWatermark: outputWatermarkRef.current,
            });
            return;
          }
          const payload = routed.payload;
          if (!payload || payload.length === 0) return;
          framesReceivedRef.current += 1;
          bytesReceivedRef.current += routed.payloadBytes;
          onOutputRef.current?.(connectionId);
          // A protocol frame may complete asynchronously or throw. The
          // exact same payload is acknowledged at most once in either case.
          let released = false;
          const releaseZmodemFrame = () => {
            if (released) return;
            released = true;
            grantCredit(payload.byteLength);
          };
          if (zmodemController) {
            const wasActive = zmodemController.isActive();
            if (!wasActive) {
              // No active ZMODEM session: display this frame immediately and
              // byte-identically to the pre-ZMODEM build, then feed the sentry
              // as a detection side-channel (its echo is suppressed while idle).
              enqueueOutput(outputDecoder.decode(payload, { stream: true }), payload.byteLength);
            }
            try {
              // Data frames earn their credit only after the file sink consumes
              // their bytes. Control-only frames earn it immediately: deferring
              // them until ZEOF (or the dialog closes) would stall the protocol.
              zmodemController.consume(payload, wasActive ? releaseZmodemFrame : undefined);
            } catch (error) {
              console.error('[PTY Terminal] ZMODEM protocol error:', error);
              if (wasActive) {
                // Never lose terminal output: recover this frame directly.
                // Return its credit once in this error path.
                enqueueOutput(outputDecoder.decode(payload, { stream: true }), 0);
              }
              zmodemController.abort(true, error);
              if (wasActive) releaseZmodemFrame();
            }
          } else {
            // ZMODEM not initialized yet: display immediately, never buffer.
            enqueueOutput(outputDecoder.decode(payload, { stream: true }), payload.byteLength);
          }
          return;
        }

        try {
          const msg = JSON.parse(event.data);
          
          switch (msg.type) {
            case 'Success':
              console.log(`[PTY Terminal] [${connectionId}]`, msg.message);
              if (msg.message.includes('PTY connection started')) {
                ptyHandshakeDone = true;
                if (startPtyWatchdog) { clearTimeout(startPtyWatchdog); startPtyWatchdog = null; }
                reconnectAttemptsRef.current = 0;
                autoReconnectAfterDropRef.current = 0; // Reset drop-reconnect counter on success
                if (hasEverConnected || isReconnectAfterDrop) {
                  // Reconnected after a drop — warn that a fresh shell was started
                  term.writeln(`\x1b[33m! ${i18n.t('ptyTerminal.previousSessionLost')}\x1b[0m`);
                } else {
                  term.writeln(`\x1b[32m* ${i18n.t('ptyTerminal.ptyStarted')}\x1b[0m`);
                  term.writeln(`\x1b[90m${i18n.t('ptyTerminal.interactiveCommandsHint')}\x1b[0m`);
                }
                hasEverConnected = true;
                isReconnectAfterDrop = false;
                term.write('\r\n');
                if (connectionStatusRef.current !== 'connected') {
                  connectionStatusRef.current = 'connected';
                  onConnectionStatusChange?.(connectionId, 'connected');
                }
              }
              break;
            
            case 'PtyStarted': {
              if (msg.connection_id === connectionId && typeof msg.generation === 'number') {
                ptyGenerationRef.current = msg.generation;
                console.log(`[PTY Terminal] [${connectionId}] PTY generation: ${msg.generation}`);
                recordTerminalDiagnostic({
                  event: 'pty_started',
                  connectionHash: shortConnectionHash(connectionId),
                  renderer: rendererRef.current,
                  active: activeRef.current,
                  cols: term.cols,
                  rows: term.rows,
                  websocketState: 'open',
                  ptyGeneration: msg.generation,
                  framesReceived: framesReceivedRef.current,
                  bytesReceived: bytesReceivedRef.current,
                  wrongConnectionFramesDropped: wrongConnectionFramesDroppedRef.current,
                  outputWatermark: outputWatermarkRef.current,
                });
                signalReady(connectionId);
                // Credit-based flow control: seed the pipeline with initial
                // credits so the PTY reader can start sending immediately.
                // Ongoing credits are managed by the watermark-based flow
                // control in the flush callback above.
                const INITIAL_WINDOW = 2;
                for (let index = 0; index < INITIAL_WINDOW; index++) grantCredit();
                ptyHandshakeDone = true;
                if (startPtyWatchdog) { clearTimeout(startPtyWatchdog); startPtyWatchdog = null; }

                // A fit may have occurred after StartPty was sent but before
                // the backend finished creating the PTY. Reconcile once the
                // generation proves the session exists.
                const needsResizeSync =
                  startPtyDims !== null &&
                  (term.cols !== startPtyDims.cols || term.rows !== startPtyDims.rows) &&
                  (term.cols !== lastSentCols || term.rows !== lastSentRows);
                if (needsResizeSync) {
                  const liveWs = wsRef.current;
                  if (liveWs && liveWs.readyState === WebSocket.OPEN) {
                    liveWs.send(JSON.stringify({
                      type: 'Resize',
                      connection_id: connectionId,
                      cols: term.cols,
                      rows: term.rows,
                    }));
                    lastSentCols = term.cols;
                    lastSentRows = term.rows;
                  }
                }
                startPtyDims = null;
              }
              break;
            }
              
            case 'InputBarrierAck':
              if (msg.connection_id === connectionId && Number.isSafeInteger(msg.barrier_id)) {
                writerBarrier.acknowledge(msg.barrier_id, typeof msg.error === 'string' ? msg.error : null);
              }
              break;

            case 'Output':
              if (msg.data && msg.data.length > 0) {
                onOutputRef.current?.(connectionId);
                enqueueOutput(new TextDecoder().decode(new Uint8Array(msg.data)), msg.data.length);
              }
              break;
              
            case 'Error': {
              console.error('[PTY Terminal] Error:', msg.message);
              term.write(`\r\n\x1b[31m[Error: ${msg.message}]\x1b[0m\r\n`);
              const errorMsgLower = String(msg.message ?? '').toLowerCase();
              // Only treat clearly fatal session failures as disconnects.
              // Transient write/resize/flow-control errors must not kill the tab.
              const isPermanentFailure =
                errorMsgLower.includes('not found') ||
                errorMsgLower.includes('failed to open') ||
                errorMsgLower.includes('session not found') ||
                errorMsgLower.includes('connection closed') ||
                errorMsgLower.includes('disconnected') ||
                errorMsgLower.includes('channel closed');
              if (isPermanentFailure) {
                reconnectAttemptsRef.current = MAX_RECONNECT_ATTEMPTS;
                if (connectionStatusRef.current !== 'disconnected') {
                  connectionStatusRef.current = 'disconnected';
                  onConnectionStatusChange?.(connectionId, 'disconnected');
                }
                if (ws.readyState === WebSocket.OPEN) {
                  ws.close();
                }
              }
              break;
            }
              
            default:
              console.log('[PTY Terminal] Unknown message type:', msg.type);
          }
        } catch (e) {
          console.error('[PTY Terminal] Failed to parse message:', e);
        }
      };

      ws.onerror = (error) => {
        if (!isCurrentSocket()) return;
        console.error('[PTY Terminal] WebSocket error (will trigger onclose reconnect):', error);
        term.write('\r\n\x1b[31m[WebSocket error]\x1b[0m\r\n');
        // Report disconnected status on WebSocket error
        if (connectionStatusRef.current !== 'disconnected') {
          connectionStatusRef.current = 'disconnected';
          onConnectionStatusChange?.(connectionId, 'disconnected');
        }
      };

      ws.onclose = (event) => {
        if (!isCurrentSocket()) return;
        // Preserve the last received text, but neither pending credits nor a
        // stalled RAF belongs to the replacement WebSocket.
        clearScheduledFlush();
        flushWriteBuffer();
        socketClosed = true;
        flushWhenBackgrounded = () => {};
        if (startPtyWatchdog) {
          clearTimeout(startPtyWatchdog);
          startPtyWatchdog = null;
        }
        writerBarrier.cancel(socketClosedError().message);
        if (inputBarrier === writerBarrier) inputBarrier = null;
        zmodemController?.abort();
        zmodemController = null;
        zmodemActive = false;
        console.log('[PTY Terminal] WebSocket closed', {
          code: event?.code,
          reason: event?.reason,
          wasClean: event?.wasClean,
          hadEverConnected: hasEverConnected,
        });
        recordTerminalDiagnostic({
          event: 'websocket_closed',
          connectionHash: shortConnectionHash(connectionId),
          renderer: rendererRef.current,
          active: activeRef.current,
          cols: term.cols,
          rows: term.rows,
          websocketState: 'closed',
          ptyGeneration: ptyGenerationRef.current ?? undefined,
          framesReceived: framesReceivedRef.current,
          bytesReceived: bytesReceivedRef.current,
          wrongConnectionFramesDropped: wrongConnectionFramesDroppedRef.current,
          reconnect: isRunning && isAutoReconnectEnabled(),
          outputWatermark: outputWatermarkRef.current,
        });
        if (isRunning) {
          if (!isAutoReconnectEnabled()) {
            term.write(`\r\n\x1b[31m[${i18n.t('ptyTerminal.connectionClosedManualReconnect')}]\x1b[0m\r\n`);
            if (connectionStatusRef.current !== 'disconnected') {
              connectionStatusRef.current = 'disconnected';
              onConnectionStatusChange?.(connectionId, 'disconnected');
            }
            return;
          }

          // If a session was successfully established, a WS drop means the
          // remote shell is gone (e.g. sleep/wake cycle, server timeout).
          // Auto-reconnect with exponential backoff so the user doesn't have
          // to manually click Reconnect every time the network hiccups.
          if (hasEverConnected) {
            console.warn('[PTY Terminal] WS dropped after established session - scheduling FULL reconnect (new shell)', { code: event?.code, reason: event?.reason, dropAttempt: autoReconnectAfterDropRef.current });
            const dropAttempt = autoReconnectAfterDropRef.current;
            if (dropAttempt >= MAX_AUTO_RECONNECT_AFTER_DROP) {
              // Exhausted auto-reconnect attempts — ask user to act manually.
              term.write(`\r\n\x1b[31m[${i18n.t('ptyTerminal.autoReconnectFailed', { count: MAX_AUTO_RECONNECT_AFTER_DROP })}]\x1b[0m\r\n`);
              if (connectionStatusRef.current !== 'disconnected') {
                connectionStatusRef.current = 'disconnected';
                onConnectionStatusChange?.(connectionId, 'disconnected');
              }
              return;
            }

            const delay = Math.min(2000 * Math.pow(2, dropAttempt), 30000);
            autoReconnectAfterDropRef.current = dropAttempt + 1;

            // Full reconnect: re-establish the backend SSH session first.
            // WS-only reconnect cannot revive a dead SSH connection after sleep/NAT timeout.
            term.write(
              `\r\n\x1b[33m[${i18n.t('ptyTerminal.autoReconnecting', {
                seconds: Math.round(delay / 1000),
                attempt: dropAttempt + 1,
                max: MAX_AUTO_RECONNECT_AFTER_DROP,
              })}]\x1b[0m\r\n`,
            );
            if (connectionStatusRef.current !== 'connecting') {
              connectionStatusRef.current = 'connecting';
              onConnectionStatusChange?.(connectionId, 'connecting');
            }

            isReconnectAfterDrop = true;
            hasEverConnected = false;
            reconnectAttemptsRef.current = 0;

            setTimeout(() => {
              if (!isRunning || wsRef.current !== ws) return;
              const fullReconnect = onReconnectTabRef.current;
              if (fullReconnect) {
                void fullReconnect(connectionId);
              } else {
                // Fallback: remount local PTY/WS only.
                setReconnectKey((previous) => previous + 1);
              }
            }, delay);
            return;
          }

          const attempts = reconnectAttemptsRef.current;
          
          if (attempts >= MAX_RECONNECT_ATTEMPTS) {
            term.write(`\r\n\x1b[31m[${i18n.t('ptyTerminal.connectionFailedPermanently')}]\x1b[0m\r\n`);
            if (connectionStatusRef.current !== 'disconnected') {
              connectionStatusRef.current = 'disconnected';
              onConnectionStatusChange?.(connectionId, 'disconnected');
            }
            return;
          }
          
          const delay = Math.min(1000 * Math.pow(2, attempts), 30000);
          reconnectAttemptsRef.current = attempts + 1;
          
          if (connectionStatusRef.current !== 'connecting') {
            connectionStatusRef.current = 'connecting';
            onConnectionStatusChange?.(connectionId, 'connecting');
          }
          term.write(`\r\n\x1b[33m[${i18n.t('ptyTerminal.autoReconnecting', { seconds: Math.round(delay / 1000), attempt: attempts + 1, max: MAX_RECONNECT_ATTEMPTS })}]\x1b[0m\r\n`);
          setTimeout(() => {
            if (isRunning && wsRef.current === ws) {
              connectWebSocket();
            }
          }, delay);
        }
      };
    };

    connectWebSocket();

    // Handle user input
    const inputDisposable = term.onData((data: string) => {
      // Protocol bytes and keyboard input cannot safely share the PTY while a
      // ZMODEM transfer is active. Ctrl+C is handled via transfer cancellation.
      if (zmodemActive) {
        if (data === '\x03') zmodemController?.abort(false);
        return;
      }
      sendInputToPty(data);
    });

    // Handle terminal resize — deduplicate to avoid flooding the PTY with
    // identical resize signals when the layout is settling (e.g. after closing
    // an adjacent terminal group). Each redundant SIGWINCH causes the remote
    // shell to redraw its prompt, producing the repeated "root@host:~#" lines.
    const resizeDisposable = term.onResize(({ cols, rows }) => {
      if (cols === lastSentCols && rows === lastSentRows) return;
      checkScrollability(); // row count changed — re-evaluate scrollability

      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        lastSentCols = cols;
        lastSentRows = rows;
        pendingResize = null;
        const resizeMsg = {
          type: 'Resize',
          connection_id: connectionId,
          cols,
          rows,
        };
        ws.send(JSON.stringify(resizeMsg));
        recordTerminalDiagnostic({
          event: 'resize',
          connectionHash: shortConnectionHash(connectionId),
          renderer: rendererRef.current,
          active: activeRef.current,
          cols,
          rows,
          websocketState: 'open',
          ptyGeneration: ptyGenerationRef.current ?? undefined,
          framesReceived: framesReceivedRef.current,
          bytesReceived: bytesReceivedRef.current,
          wrongConnectionFramesDropped: wrongConnectionFramesDroppedRef.current,
          resize: true,
          outputWatermark: outputWatermarkRef.current,
        });
      } else {
        pendingResize = { cols, rows };
      }
    });

    // Debounced fit: coalesce rapid resize events into a single fit + PTY resize message.
    // After fitting, schedule a follow-up fit to catch CSS transitions that may still
    // be settling. This ensures the terminal gets the final correct dimensions.
    // Note: duplicate resize messages are already filtered in the onResize handler above,
    // so even if fitAddon.fit() fires multiple times, only actual size changes reach the PTY.
    let fitTimer: ReturnType<typeof setTimeout> | null = null;
    const debouncedFit = () => {
      if (fitTimer) clearTimeout(fitTimer);
      fitTimer = setTimeout(() => {
        fitTimer = null;
        const container = containerRef.current;
        if (container && container.offsetWidth > 0 && container.offsetHeight > 0) {
          fitAddon.fit();
          // Schedule a follow-up fit after layout fully settles (CSS transitions)
          fitTimer = setTimeout(() => {
            fitTimer = null;
            if (containerRef.current && containerRef.current.offsetWidth > 0) {
              fitAddon.fit();
            }
          }, 300);
        }
      }, 150);
    };

    // Handle window resize
    const handleWindowResize = () => {
      debouncedFit();
    };
    window.addEventListener('resize', handleWindowResize);

    // Handle tab visibility changes using ResizeObserver
    // When tab becomes visible again or panel is resized, fit the terminal
    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        // Activation repair must accept any non-zero pane size. Deeply split
        // panes can legitimately be smaller than the normal debounced-fit gate.
        if (
          entry.contentRect.width > 0 &&
          entry.contentRect.height > 0 &&
          activeRef.current &&
          !wasActiveRef.current
        ) {
          completeVisibleActivation();
        }
        // Ordinary resize fits keep the existing noise-reduction threshold.
        if (entry.contentRect.width > 100 && entry.contentRect.height > 100) {
          debouncedFit();
        }
      }
    });
    
    // Observe the outer container for more reliable resize detection during panel splits
    if (containerRef.current) {
      resizeObserver.observe(containerRef.current);
    }
    if (terminalRef.current) {
      resizeObserver.observe(terminalRef.current);
    }

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('blur', onWindowBlur);

    // Cleanup
    return () => {
      console.log(`[PTY Terminal] [${connectionId}] Cleaning up`);
      isRunning = false;
      if (startPtyWatchdog) { clearTimeout(startPtyWatchdog); startPtyWatchdog = null; }

      // Cancel any pending RAF write batch and discard queued data so no
      // stale writes reach a terminal that is about to be disposed.
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('blur', onWindowBlur);
      clearScheduledFlush();
      writeBuffer = '';
      watermark = 0;
      bufferedFrameBytes = [];
      outputWatermarkRef.current = 0;
      inputBarrier?.cancel(i18n.t('ptyTerminal.zmodem.socketClosed'));
      inputBarrier = null;
      zmodemController?.abort();
      zmodemController = null;
      zmodemActive = false;

      // Close PTY connection via WebSocket — include generation so the
      // backend can ignore this close if a newer session already exists.
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        const closeMsg: Record<string, unknown> = {
          type: 'Close',
          connection_id: connectionId,
        };
        if (ptyGenerationRef.current !== null) {
          closeMsg.generation = ptyGenerationRef.current;
        }
        ws.send(JSON.stringify(closeMsg));
        ws.close();
      }
      recordTerminalDiagnostic({
        event: 'terminal_dispose',
        connectionHash: shortConnectionHash(connectionId),
        renderer: rendererRef.current,
        active: activeRef.current,
        cols: term.cols,
        rows: term.rows,
        websocketState: ws ? ['connecting', 'open', 'closing', 'closed'][ws.readyState] ?? 'unknown' : 'none',
        ptyGeneration: ptyGenerationRef.current ?? undefined,
        framesReceived: framesReceivedRef.current,
        bytesReceived: bytesReceivedRef.current,
        wrongConnectionFramesDropped: wrongConnectionFramesDroppedRef.current,
        dispose: true,
        outputWatermark: outputWatermarkRef.current,
      });
      void flushTerminalDiagnostics();
      ptyGenerationRef.current = null;

      // CRITICAL: Null out WebSocket handlers to break closure reference chains.
      // The onmessage/onclose/onerror handlers capture `term`, `outputDecoder`,
      // and `enqueueOutput` via closures. Without nulling them out, V8 cannot GC
      // these objects even after term.dispose(), causing ~1 GB of retained heap.
      if (ws) {
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        ws.onopen = null;
      }
      wsRef.current = null;
      
      inputDisposable.dispose();
      macInputDisposable?.dispose();
      resizeDisposable.dispose();
      lineFeedDisposable.dispose();
      workingDirectoryDisposable.dispose();
      window.removeEventListener('resize', handleWindowResize);
      resizeObserver.disconnect();
      if (selectionDoc) {
        selectionDoc.removeEventListener('mousedown', trackSelectionDragStart, true);
        selectionDoc.removeEventListener('mouseup', trackSelectionDragEnd, true);
        selectionDoc.removeEventListener('mousemove', detectStuckSelectionDrag, true);
      }
      if (fitTimer) clearTimeout(fitTimer);
      
      if (clipboardAddonRef.current) {
        try { clipboardAddonRef.current.dispose(); } catch (_e) { /* already disposed */ }
        clipboardAddonRef.current = null;
      }
      term.reset(); // clear scrollback + viewport so GC can reclaim xterm buffers sooner
      term.dispose();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, host, username, reconnectKey, sendInputToPty, sendRawInputToPty, onWorkingDirectoryChange, completeVisibleActivation]);
  // NOTE: themeKey, appearanceKey, background-image changes, and connectionName
  // are intentionally NOT in the deps above. The DOM renderer supports transparency,
  // so appearance changes must not tear down the WebSocket + PTY
  // session on every theme change (e.g. macOS auto Dark/Light switch), killing
  // any running remote processes. Including connectionName would do the same
  // when the user renames the connection via edit dialog — the tab title
  // already updates via UPDATE_TAB_NAME without reconnecting.

  // Update terminal colors and font in-place when theme or appearance changes.
  React.useEffect(() => {
    const term = xtermRef.current;
    if (!term) return;
    const currentAppearance = loadAppearanceSettings();
    sendModifiedEnterRef.current = currentAppearance.sendModifiedEnterAsCsiU;
    const opts = getThemeAwareTerminalOptions(currentAppearance);
    term.options.theme = opts.theme;
    term.options.fontSize = opts.fontSize;
    term.options.fontFamily = opts.fontFamily;
    term.options.cursorStyle = opts.cursorStyle;
    term.options.cursorBlink = opts.cursorBlink;
    term.options.scrollback = opts.scrollback;
    // Refit so any font-size change propagates as a PTY resize.
    fitRef.current?.fit();
  }, [themeKey, appearanceKey]);

  React.useEffect(() => {
    if (!isActive) {
      wasActiveRef.current = false;
      return;
    }

    if (wasActiveRef.current) return;

    let cancelled = false;
    let frameId = 0;
    let attempts = 0;
    const MAX_ACTIVATION_FRAMES = 120;

    const tryActivate = () => {
      if (cancelled) return;
      if (completeVisibleActivation()) return;
      attempts += 1;
      if (attempts < MAX_ACTIVATION_FRAMES) {
        frameId = window.requestAnimationFrame(tryActivate);
      }
      // If the retry budget expires while the pane remains 0x0, deliberately
      // leave wasActiveRef false. ResizeObserver is the late-visibility backstop.
    };

    frameId = window.requestAnimationFrame(tryActivate);
    return () => {
      cancelled = true;
      if (frameId) window.cancelAnimationFrame(frameId);
    };
  }, [isActive, completeVisibleActivation]);

  // Context menu handlers
  const handleCopy = React.useCallback(() => {
    const term = xtermRef.current;
    if (term?.hasSelection()) {
      const selection = term.getSelection();
      writeClipboardText(selection).then(() => {
        toast.success(t('ptyTerminal.copiedToClipboard'));
      }).catch(() => {
        toast.error(t('ptyTerminal.failedToCopyClipboard'));
      });
    }
  }, []);

  const handlePaste = React.useCallback(async () => {
    await pasteClipboardIntoPty();
  }, [pasteClipboardIntoPty]);

  const handleClear = React.useCallback(() => {
    xtermRef.current?.clear();
    setHasScrollableContent(false);
  }, []);

  const handleClearScrollback = React.useCallback(() => {
    const term = xtermRef.current;
    if (!term) return;
    // xterm.js clear() only clears the viewport. Temporarily zeroing
    // scrollback forces the buffer to drop history as well.
    const previousScrollback = term.options.scrollback ?? 0;
    term.options.scrollback = 0;
    term.clear();
    term.options.scrollback = previousScrollback;
    term.scrollToBottom();
    setHasScrollableContent(false);
  }, []);

  const handleSearch = React.useCallback(() => {
    setSearchVisible(true);
    setSearchFocusTrigger(prev => prev + 1);
  }, []);

  const handleFindNext = React.useCallback(() => {
    const search = searchRef.current;
    const { query, caseSensitive, regex } = searchStateRef.current;
    if (search && query) {
      search.findNext(query, { caseSensitive, regex });
    } else {
      handleSearch();
    }
  }, [handleSearch]);

  const handleFindPrevious = React.useCallback(() => {
    const search = searchRef.current;
    const { query, caseSensitive, regex } = searchStateRef.current;
    if (search && query) {
      search.findPrevious(query, { caseSensitive, regex });
    } else {
      handleSearch();
    }
  }, [handleSearch]);

  const handleSelectAll = React.useCallback(() => {
    xtermRef.current?.selectAll();
  }, []);

  const handleSearchStateChange = React.useCallback((state: TerminalSearchState) => {
    searchStateRef.current = state;
  }, []);

  React.useEffect(() => {
    const handleTerminalCommand = (event: Event) => {
      const { tabId, command } = (event as CustomEvent<TerminalCommandDetail>).detail;
      if (tabId !== connectionId) return;

      switch (command) {
        case 'copy': handleCopy(); break;
        case 'paste': void handlePaste(); break;
        case 'select-all': handleSelectAll(); break;
        case 'find': handleSearch(); break;
        case 'find-next': handleFindNext(); break;
        case 'find-previous': handleFindPrevious(); break;
        case 'clear-screen': handleClear(); break;
      }
    };

    window.addEventListener(TERMINAL_COMMAND_EVENT, handleTerminalCommand);
    return () => window.removeEventListener(TERMINAL_COMMAND_EVENT, handleTerminalCommand);
  }, [connectionId, handleClear, handleCopy, handleFindNext, handleFindPrevious, handlePaste, handleSearch, handleSelectAll]);

  const handleReconnect = React.useCallback(() => {
    if (onReconnectTab) {
      // Delegate to App.tsx which re-establishes the SSH session before
      // remounting this component via the RECONNECT_TAB reducer action.
      void onReconnectTab(connectionId);
    } else {
      // Fallback: reconnect only the WebSocket/PTY loop (no SSH re-auth).
      toast.info(t('ptyTerminal.reconnectingTerminal'));
      reconnectAttemptsRef.current = 0;
      connectionStatusRef.current = 'connecting';
      onConnectionStatusChange?.(connectionId, 'connecting');
      setReconnectKey((k) => k + 1);
    }
  }, [connectionId, onConnectionStatusChange, onReconnectTab]);

  const handleSaveToFile = React.useCallback(async () => {
    const term = xtermRef.current;
    if (!term) return;

    try {
      // Get all buffer content
      const buffer = term.buffer.active;
      let content = '';
      
      for (let i = 0; i < buffer.length; i++) {
        const line = buffer.getLine(i);
        if (line) {
          content += line.translateToString(true) + '\n';
        }
      }

      const filePath = await save({
        defaultPath: `terminal-output-${new Date().toISOString().slice(0, 10)}.txt`,
        filters: [{ name: 'Text', extensions: ['txt', 'log'] }],
      });
      if (!filePath) return;

      await writeTextFile(filePath, content);
      
      toast.success(t('ptyTerminal.outputSaved'));
    } catch (error) {
      toast.error(t('ptyTerminal.failedToSaveOutput'));
      console.error('Save error:', error);
    }
  }, []);

  return (
    <TerminalContextMenu
      onCopy={handleCopy}
      onPaste={handlePaste}
      onClear={handleClear}
      onClearScrollback={handleClearScrollback}
      onSearch={handleSearch}
      onFindNext={handleFindNext}
      onFindPrevious={handleFindPrevious}
      onSelectAll={handleSelectAll}
      onSaveToFile={handleSaveToFile}
      onReconnect={handleReconnect}
      hasSelection={hasSelection}
      searchActive={searchVisible}
    >
    <div
      ref={containerRef}
      role="presentation"
      className={`relative h-full w-full pty-terminal-container pty-term-${scopeId} overflow-hidden`}
      onMouseDownCapture={() => setShowFocusHint(false)}
      onFocusCapture={(e) => {
        const target = e.target as HTMLElement;
        if (target.closest('[data-search-bar]')) {
          return;
        }
        if (e.currentTarget.contains(e.relatedTarget)) {
          return;
        }
        if (isKeyboardInputModality()) {
          setShowFocusHint(true);
          announce(t('ptyTerminal.focusExitHint'), {
            politeness: 'polite',
            throttleKey: 'focus-escape:terminal',
            throttleMs: Number.POSITIVE_INFINITY,
          });
        }
      }}
      onBlurCapture={(e) => {
        if (e.currentTarget.contains(e.relatedTarget)) {
          return;
        }
        setShowFocusHint(false);
      }}
      onClick={(e) => {
        // Don't refocus terminal if clicking on search bar or other interactive elements
        const target = e.target as HTMLElement;
        if (target.closest('[data-search-bar]') || target.closest('[data-terminal-actions]')) {
          return;
        }
        xtermRef.current?.focus();
      }}
      style={{
        opacity: appearance.allowTransparency ? appearance.opacity / 100 : 1,
        // Use the theme-aware resolved background so the container matches the
        // xterm theme exactly. The raw terminalThemes[appearance.theme] lookup
        // skips light-mode auto-switching, which left a mismatched dark strip at
        // the bottom of a light terminal (and vice versa).
        backgroundColor: getThemeAwareTerminalTheme(appearance).background || (terminalThemes[appearance.theme] || defaultTerminalTheme).background || '#1e1e1e',
      }}
    >
      {/* Background image layer */}
      {appearance.backgroundImage && (
        <div 
          className="absolute inset-0 pointer-events-none"
          style={{
            backgroundImage: `url(${appearance.backgroundImage})`,
            backgroundSize: appearance.backgroundImagePosition === 'tile' ? 'auto' : appearance.backgroundImagePosition,
            backgroundPosition: 'center',
            backgroundRepeat: appearance.backgroundImagePosition === 'tile' ? 'repeat' : 'no-repeat',
            opacity: appearance.backgroundImageOpacity / 100,
            filter: appearance.backgroundImageBlur > 0 ? `blur(${appearance.backgroundImageBlur}px)` : 'none',
            zIndex: 0,
          }}
        />
      )}
      
      {/* Search bar */}
      {searchRef.current && (
        <TerminalSearchBar
          searchAddon={searchRef.current}
          visible={searchVisible}
          focusTrigger={searchFocusTrigger}
          onClose={() => setSearchVisible(false)}
          onSearchStateChange={handleSearchStateChange}
        />
      )}
      
      {/* Terminal wrapper — inset-0 fills the entire container so the terminal
           occupies all available space. The container background matches the
           terminal theme so any partial-row gap at the bottom is invisible. */}
      <div className="absolute inset-0 z-10">
        <div ref={terminalRef} aria-describedby={focusHintId} className="h-full w-full" />
      </div>
      <div
        id={focusHintId}
        data-focus-escape-hint="terminal"
        className={cn(
          'pointer-events-none absolute bottom-2 right-2 z-20 rounded border border-border bg-background/95 px-2 py-0.5 text-[11px] font-medium text-foreground shadow-sm transition-opacity duration-150',
          showFocusHint ? 'opacity-100' : 'opacity-0',
        )}
      >
        {t('ptyTerminal.focusExitHint')}
      </div>
      <style>{`
        /* Scrollbar appearance — scoped to this terminal instance */
        .pty-term-${scopeId} .xterm-viewport {
          scrollbar-color: rgba(148, 163, 184, 0.55) transparent;
          scrollbar-width: ${hasScrollableContent ? 'thin' : 'none'};
          scrollbar-gutter: ${hasScrollableContent ? 'stable' : 'auto'};
          overflow-y: ${hasScrollableContent ? 'auto' : 'hidden'};
        }
        ${hasScrollableContent ? `
        .pty-term-${scopeId} .xterm-viewport::-webkit-scrollbar {
          width: 10px;
          height: 10px;
        }
        .pty-term-${scopeId} .xterm-viewport::-webkit-scrollbar-thumb {
          background-color: rgba(148, 163, 184, 0.55);
          border: 2px solid transparent;
          border-radius: 999px;
          background-clip: content-box;
          min-height: 40px;
        }
        .pty-term-${scopeId} .xterm-viewport::-webkit-scrollbar-thumb:hover {
          background-color: rgba(148, 163, 184, 0.75);
        }
        .pty-term-${scopeId} .xterm-viewport::-webkit-scrollbar-track {
          background: transparent;
          border-radius: 999px;
          margin: 4px 0;
        }` : ''}
        /* Make xterm background transparent when background image is set */
        ${appearance.backgroundImage ? `
        .pty-term-${scopeId} .xterm {
          background-color: transparent !important;
          background: transparent !important;
        }
        .pty-term-${scopeId} .xterm-viewport {
          background-color: transparent !important;
          background: transparent !important;
        }
        .pty-term-${scopeId} .xterm-screen {
          background-color: transparent !important;
          background: transparent !important;
        }
        .pty-term-${scopeId} .xterm-rows {
          background-color: transparent !important;
          background: transparent !important;
        }
        .pty-term-${scopeId} canvas {
          background-color: transparent !important;
          background: transparent !important;
        }
        .pty-term-${scopeId} .xterm-helper-textarea {
          background-color: transparent !important;
        }
        ` : ''}
      `}</style>
    </div>
    </TerminalContextMenu>
  );
}
