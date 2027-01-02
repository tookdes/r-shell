import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { applyLanguageFromPreference } from './lib/i18n';
import { formatDocumentTitle, formatFileViewerTitle, useDocumentTitle } from './lib/document-metadata';
import { folderPathFromArg } from './lib/connection-folder';
import { useLazyTabs } from './lib/use-lazy-tabs';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import * as RestoreDialog from '@radix-ui/react-dialog';
import { HostKeyDialog } from './components/host-key-dialog';
import { MenuBar } from './components/menu-bar';
import { ConnectionManager } from './components/connection-manager';
import { SystemMonitor } from './components/system-monitor';
import { LogMonitor } from './components/log-monitor';
import { StatusBar } from './components/status-bar';
import { ConnectionDialog, ConnectionConfig } from './components/connection-dialog';
import { SettingsModal } from './components/settings-modal';
import { IntegratedFileBrowser } from './components/integrated-file-browser';
import { WelcomeScreen } from './components/welcome-screen';
import { UpdateChecker } from './components/update-checker';
import { toConnectionConfig } from './lib/connection-config';
import { beginConnect, endConnect, nextDuplicateId } from './lib/connect-guard';
import { ActiveConnectionsManager, ConnectionStorageManager } from './lib/connection-storage';
import { isDesktopProtocol, isProtocolImplemented, isRdpProtocol } from './lib/protocol-config';
import { registerRestoration, clearAllRestorations } from './lib/restoration-manager';
import {
  connectionHasCredentials,
  mergeWithSessionCredentials,
  rememberSessionCredentials,
} from './lib/connection-credentials';
import { buildSshConnectRequest } from './lib/connection-invoke';
import { buildTransportInvokeFields, loadConnectionTransportSettings } from './lib/connection-transport-settings';
import { decryptConnectionSecrets } from './lib/secrets';
import { useLayout, LayoutProvider } from './lib/layout-context';
import {
  APP_SETTINGS_CHANGED_EVENT,
  APP_SETTINGS_STORAGE_KEY,
  createLayoutShortcuts,
  createSplitViewShortcuts,
  loadKeyboardShortcutSettings,
  useKeyboardShortcuts,
} from './lib/keyboard-shortcuts';
import type { SplitViewShortcutBindings } from './lib/keyboard-shortcuts';
import { TerminalGroupProvider, useTerminalGroups } from './lib/terminal-group-context';
import { TerminalCallbacksProvider } from './lib/terminal-callbacks-context';
import { GridRenderer } from './components/terminal/grid-renderer';
import { ErrorBoundary } from './components/error-boundary';
import type { TerminalTab } from './lib/terminal-group-types';
import { Toaster } from './components/ui/sonner';
import { toast } from 'sonner';
import { dispatchTerminalCommand, type TerminalCommand } from './lib/terminal-commands';
import { announce } from './lib/live-announcer';
import { backupConnectionsNow, restoreConnectionsIfEmpty } from './lib/connection-backup';
import { useTabCloseFocus } from './hooks/use-tab-close-focus';

import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from './components/ui/resizable';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './components/ui/tabs';
import { cn, FOCUS_VISIBLE_RING_CLASS } from './components/ui/utils';
import { History, ShieldCheck, PlugZap, Activity, Loader2 } from 'lucide-react';

interface ConnectionNode {
  id: string;
  name: string;
  type: 'folder' | 'connection';
  path?: string;
  protocol?: string;
  host?: string;
  port?: number;
  username?: string;
  isConnected?: boolean;
  children?: ConnectionNode[];
  isExpanded?: boolean;
}

function AppContent() {
  const { t } = useTranslation();
  const [selectedConnection, setSelectedConnection] = useState<ConnectionNode | null>(null);

  // Terminal group state from context
  const { state, dispatch, activeGroup, activeTab, activeConnection } = useTerminalGroups();
  const workingDirectorySequenceRef = useRef(0);
  const [terminalWorkingDirectories, setTerminalWorkingDirectories] = useState<
    Record<string, { path: string; sequence: number }>
  >({});

  const handleWorkingDirectoryChange = useCallback((connectionId: string, path: string) => {
    setTerminalWorkingDirectories((previous) => ({
      ...previous,
      [connectionId]: {
        path,
        sequence: ++workingDirectorySequenceRef.current,
      },
    }));
  }, []);

  // Modal states
  const [connectionDialogOpen, setConnectionDialogOpen] = useState(false);
  const [connectionInitialFolder, setConnectionInitialFolder] = useState<string | undefined>();
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [editingConnection, setEditingConnection] = useState<ConnectionConfig | null>(null);
  // Track whether the edit dialog was opened due to a failed connection attempt (double-click)
  // vs. direct edit (right-click). When non-null and matches saved config id, auto-connect after save.
  const [pendingConnectionId, setPendingConnectionId] = useState<string | null>(null);
  // Incremented after any save/connect dialog close to trigger sidebar refresh
  const [connectionSaveTrigger, setConnectionSaveTrigger] = useState(0);
  const [updateCheckSignal, setUpdateCheckSignal] = useState(0);
  const [keyboardShortcutSettings, setKeyboardShortcutSettings] = useState<SplitViewShortcutBindings>(
    () => loadKeyboardShortcutSettings(),
  );
  const [showStatusBar, setShowStatusBar] = useState(() => {
    try {
      const raw = localStorage.getItem(APP_SETTINGS_STORAGE_KEY);
      if (!raw) return true;
      return (JSON.parse(raw) as { showStatusBar?: unknown }).showStatusBar !== false;
    } catch {
      return true;
    }
  });

  // Right sidebar tab & log monitor integration
  const rightSidebar = useLazyTabs("monitor");
  const [externalLog, setExternalLog] = useState<{ connectionId: string; path: string }>();
  const [externalLogPathKey, setExternalLogPathKey] = useState(0);

  // Restoration state
  const [isRestoring, setIsRestoring] = useState(false);
  const [restoringProgress, setRestoringProgress] = useState({ current: 0, total: 0 });
  const [currentRestoreTarget, setCurrentRestoreTarget] = useState<{ name: string; host?: string; username?: string } | null>(null);
  const restoreCancelRef = useRef(false);
  const restoreCancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const mainContentRef = useRef<HTMLElement | null>(null);
  const { prepareTabCloseFocus } = useTabCloseFocus({
    groups: state.groups,
    mainContentRef,
  });


  // Layout management
  const {
    layout,
    toggleLeftSidebar,
    toggleRightSidebar,
    toggleBottomPanel,
    toggleZenMode,
    setLeftSidebarVisible,
    setRightSidebarVisible,
    setLeftSidebarSize,
    setRightSidebarSize,
    setBottomPanelSize,
    applyPreset,
  } = useLayout();

  // Collect all tabs across all groups for compatibility with existing features
  const allTabs = useMemo(() => {
    return Object.values(state.groups).flatMap(g => g.tabs);
  }, [state.groups]);

  // Async SSH connects can settle after their tab is closed. Keep a live view
  // of tab ids so stale completions stay silent instead of reopening dialogs.
  const liveTabIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    liveTabIdsRef.current = new Set(allTabs.map(tab => tab.id));
  }, [allTabs]);

  // Memoized set of active connection IDs — stable reference prevents
  // ConnectionManager from rebuilding its tree on every parent render.
  const activeConnectionIds = useMemo(
    () => new Set(allTabs.map(tab => tab.id)),
    [allTabs],
  );

  const activeTerminalId = activeTab
    && (activeTab.tabType === undefined || activeTab.tabType === 'terminal')
    && activeTab.connectionStatus !== 'pending'
    ? activeTab.id
    : null;

  const showUnsupportedProtocolToast = useCallback((protocol: string | undefined | null) => {
    toast.error(t('app.protocolUnavailable', { protocol: protocol || t('app.unknownProtocol') }), {
      description: t('app.protocolUnavailableDesc'),
    });
  }, [t]);

  const runActiveTerminalCommand = useCallback((command: TerminalCommand) => {
    if (activeTerminalId) {
      dispatchTerminalCommand(activeTerminalId, command);
    }
  }, [activeTerminalId]);

  // Apply stored language preference (follows OS locale when set to "auto")
  useEffect(() => {
    void applyLanguageFromPreference();
  }, []);

  useDocumentTitle(formatDocumentTitle(t, activeTab?.name));

  // Restore connection data from the on-disk backup if localStorage was reset
  // (e.g. a WebView2 data reset, or an older installer that wiped
  // %LOCALAPPDATA%/<bundle-id> on upgrade). Then keep a periodic backup as a
  // safety net so connections survive any future storage loss.
  useEffect(() => {
    let disposed = false;
    const timer = window.setInterval(() => {
      void backupConnectionsNow();
    }, 60_000);
    const onBeforeUnload = () => {
      void backupConnectionsNow();
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    void restoreConnectionsIfEmpty().then((restored) => {
      if (disposed) return;
      if (restored) {
        // Let the connection manager re-read the restored data.
        window.dispatchEvent(new Event('r-shell:connections-restored'));
      }
      // Snapshot right away so the backup exists even if the app never
      // changes anything else.
      void backupConnectionsNow();
    });

    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, []);

  useEffect(() => {
    const refreshKeyboardShortcutSettings = () => {
      setKeyboardShortcutSettings(loadKeyboardShortcutSettings());
    };

    const refreshInterfaceSettings = () => {
      try {
        const raw = localStorage.getItem(APP_SETTINGS_STORAGE_KEY);
        if (!raw) {
          setShowStatusBar(true);
          return;
        }
        const parsed = JSON.parse(raw) as {
          showStatusBar?: unknown;
          showConnectionManager?: unknown;
          showSystemMonitor?: unknown;
        };
        setShowStatusBar(parsed.showStatusBar !== false);
        if (typeof parsed.showConnectionManager === 'boolean') {
          setLeftSidebarVisible(parsed.showConnectionManager);
        }
        if (typeof parsed.showSystemMonitor === 'boolean') {
          setRightSidebarVisible(parsed.showSystemMonitor);
        }
      } catch {
        setShowStatusBar(true);
      }
    };

    const refreshFromSettings = () => {
      refreshKeyboardShortcutSettings();
      refreshInterfaceSettings();
    };

    window.addEventListener(APP_SETTINGS_CHANGED_EVENT, refreshFromSettings);
    window.addEventListener('storage', refreshFromSettings);
    return () => {
      window.removeEventListener(APP_SETTINGS_CHANGED_EVENT, refreshFromSettings);
      window.removeEventListener('storage', refreshFromSettings);
    };
  }, [setLeftSidebarVisible, setRightSidebarVisible]);

  const disconnectAndRemoveTab = useCallback(async (tabId: string) => {
    // Mark it gone synchronously so any in-flight connect completion is stale
    // even before React commits the reducer update.
    liveTabIdsRef.current.delete(tabId);

    // Find which group contains this tab, tear down backend resources, then remove it.
    for (const group of Object.values(state.groups)) {
      const tab = group.tabs.find(t => t.id === tabId);
      if (!tab) continue;

      try {
        if (tab.tabType === 'file-browser') {
          if (tab.protocol === 'SFTP') {
            try { await invoke('abort_connection_transfers', { connectionId: tabId }); } catch { /* ignore */ }
            await invoke('sftp_standalone_disconnect', { connection_id: tabId });
          } else if (tab.protocol === 'FTP') {
            await invoke('ftp_disconnect', { connection_id: tabId });
          }
        } else if (tab.tabType === 'desktop') {
          try {
            await invoke('desktop_disconnect', { connection_id: tabId });
          } catch {
            // Desktop backends may not be implemented for every protocol.
          }
        } else {
          // SSH terminal (default) — also cancels any open PTY on the backend.
          await invoke('ssh_disconnect', { connection_id: tabId });
        }
      } catch {
        // Ignore disconnect errors on tab close; still remove the tab UI.
      }

      dispatch({ type: 'REMOVE_TAB', groupId: group.id, tabId });
      break;
    }
  }, [state.groups, dispatch]);

  const handleTabClose = useCallback(async (
    tabId: string,
    options?: { fromShortcut?: boolean },
  ) => {
    prepareTabCloseFocus([tabId], options);
    await disconnectAndRemoveTab(tabId);
  }, [prepareTabCloseFocus, disconnectAndRemoveTab]);

  // Keyboard shortcuts: layout + split view
  const splitViewShortcuts = useMemo(() => {
    const groupIds = Object.keys(state.groups);
    const moveActiveTab = (delta: -1 | 1) => {
      if (!activeGroup?.activeTabId || activeGroup.tabs.length < 2) return;
      const fromIndex = activeGroup.tabs.findIndex((tab) => tab.id === activeGroup.activeTabId);
      if (fromIndex < 0) return;
      const toIndex = fromIndex + delta;
      if (toIndex < 0 || toIndex >= activeGroup.tabs.length) return;
      dispatch({ type: 'REORDER_TAB', groupId: activeGroup.id, fromIndex, toIndex });
      const tabName = activeGroup.tabs[fromIndex]?.name ?? 'Tab';
      announce(`${tabName} moved to position ${toIndex + 1} of ${activeGroup.tabs.length}`);
    };
    return createSplitViewShortcuts(
      {
        splitRight: () => {
          if (state.activeGroupId) {
            dispatch({ type: 'SPLIT_GROUP', groupId: state.activeGroupId, direction: 'right' });
          }
        },
        splitDown: () => {
          if (state.activeGroupId) {
            dispatch({ type: 'SPLIT_GROUP', groupId: state.activeGroupId, direction: 'down' });
          }
        },
        focusGroup: (index: number) => {
          if (index < groupIds.length) {
            dispatch({ type: 'ACTIVATE_GROUP', groupId: groupIds[index] });
          }
        },
        closeTab: () => {
          if (activeGroup && activeGroup.activeTabId) {
            void handleTabClose(activeGroup.activeTabId, { fromShortcut: true });
          }
        },
        nextTab: () => {
          if (activeGroup && activeGroup.activeTabId && activeGroup.tabs.length > 1) {
            const currentIndex = activeGroup.tabs.findIndex(t => t.id === activeGroup.activeTabId);
            const nextIndex = (currentIndex + 1) % activeGroup.tabs.length;
            dispatch({ type: 'ACTIVATE_TAB', groupId: activeGroup.id, tabId: activeGroup.tabs[nextIndex].id });
          }
        },
        prevTab: () => {
          if (activeGroup && activeGroup.activeTabId && activeGroup.tabs.length > 1) {
            const currentIndex = activeGroup.tabs.findIndex(t => t.id === activeGroup.activeTabId);
            const prevIndex = (currentIndex - 1 + activeGroup.tabs.length) % activeGroup.tabs.length;
            dispatch({ type: 'ACTIVATE_TAB', groupId: activeGroup.id, tabId: activeGroup.tabs[prevIndex].id });
          }
        },
        moveTabLeft: () => moveActiveTab(-1),
        moveTabRight: () => moveActiveTab(1),
      },
      keyboardShortcutSettings,
    );
  }, [state.activeGroupId, state.groups, activeGroup, dispatch, handleTabClose, keyboardShortcutSettings]);

  const layoutShortcuts = useMemo(() => createLayoutShortcuts({
    toggleLeftSidebar,
    toggleRightSidebar,
    toggleBottomPanel,
    toggleZenMode,
  }), [toggleLeftSidebar, toggleRightSidebar, toggleBottomPanel, toggleZenMode]);

  useKeyboardShortcuts([...layoutShortcuts, ...splitViewShortcuts], true);

  // Save active connections when tabs change (for restore on next launch)
  useEffect(() => {
    // Editor tabs are transient — exclude them from persistence
    const persistableTabs = allTabs.filter(tab => tab.tabType !== 'editor');
    if (persistableTabs.length > 0) {
      const activeConnections = persistableTabs.map((tab, index) => ({
        tabId: tab.id,
        connectionId: tab.id,
        order: index,
        originalConnectionId: tab.originalConnectionId,
        tabType: tab.tabType,
        protocol: tab.protocol,
      }));
      ActiveConnectionsManager.saveActiveConnections(activeConnections);
    } else {
      ActiveConnectionsManager.clearActiveConnections();
    }
  }, [allTabs]);

  // Restore connections on mount
  useEffect(() => {
    /** Race a promise against a timeout; rejects with a clear message on expiry. */
    function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          reject(new Error(`Timeout: ${label} did not complete within ${ms / 1000}s`));
        }, ms);

        promise.then(
          (value) => {
            window.clearTimeout(timer);
            resolve(value);
          },
          (error) => {
            window.clearTimeout(timer);
            reject(new Error(error instanceof Error ? error.message : String(error)));
          },
        );
      });
    }

    const transportSettings = loadConnectionTransportSettings();
    // Prefer the user-configured connection timeout (seconds) for restore attempts.
    const CONNECT_TIMEOUT_MS = Math.max(5, transportSettings.connectionTimeout) * 1000;
    const OVERALL_RESTORE_TIMEOUT_MS = Math.max(60_000, CONNECT_TIMEOUT_MS * 4);
    const restoreCancelledRef = restoreCancelRef;
    let restoreTimedOut = false;
    let currentPendingSshConnectionId: string | null = null;

    const restoreConnections = async () => {
      restoreCancelledRef.current = false;
      const activeConnections = ActiveConnectionsManager.getActiveConnections();

      if (activeConnections.length === 0) {
        return;
      }

      // Collect tab IDs already present in the restored layout state to avoid duplicates.
      // The TerminalGroupProvider may have loaded tabs from localStorage, so we only need
      // to re-establish SSH connections for those tabs, not add them again.
      const existingTabIds = new Set(
        Object.values(state.groups).flatMap(g => g.tabs.map(t => t.id))
      );

      console.log('Previous connections found:', activeConnections);

      setIsRestoring(true);
      setRestoringProgress({ current: 0, total: activeConnections.length });

      const sortedConnections = [...activeConnections].sort((a, b) => a.order - b.order);

      let restoredCount = 0;
      let failedCount = 0;

      for (let i = 0; i < sortedConnections.length; i++) {
        if (restoreCancelledRef.current) {
          console.log('Session restore cancelled by user');
          break;
        }
        const activeConn = sortedConnections[i];
        const connectionIdToLoad = activeConn.originalConnectionId || activeConn.connectionId;
        const connectionDataRaw = ConnectionStorageManager.getConnection(connectionIdToLoad);

        setRestoringProgress({ current: i + 1, total: sortedConnections.length });

        if (!connectionDataRaw) {
          console.warn(`Connection ${connectionIdToLoad} not found in storage`);
          failedCount++;
          continue;
        }

        const connectionData = mergeWithSessionCredentials(
          connectionIdToLoad,
          await decryptConnectionSecrets(connectionDataRaw),
        );
        rememberSessionCredentials(connectionIdToLoad, connectionData);

        const tabAlreadyExists = existingTabIds.has(activeConn.connectionId);
        if (!isProtocolImplemented(connectionData.protocol)) {
          console.warn(`Skipping restore for ${connectionData.name}: protocol ${connectionData.protocol} is not available in this build`);
          if (tabAlreadyExists) {
            dispatch({ type: 'UPDATE_TAB_STATUS', tabId: activeConn.connectionId, status: 'disconnected' });
          }
          failedCount++;
          continue;
        }

        const isDesktopProto = connectionData.protocol === 'RDP' || connectionData.protocol === 'VNC';
        if (!isDesktopProto && !connectionHasCredentials(connectionData)) {
          console.log(`Connection ${connectionData.name} has no saved credentials, skipping restore`);
          failedCount++;
          continue;
        }

        setCurrentRestoreTarget({
          name: connectionData.name,
          host: connectionData.host,
          username: connectionData.username,
        });

        const isSftp = activeConn.protocol === 'SFTP' || connectionData.protocol === 'SFTP';
        const isFtp = activeConn.protocol === 'FTP' || connectionData.protocol === 'FTP';
        const isFileBrowser = isSftp || isFtp;
        const isDesktopRestore = activeConn.tabType === 'desktop' ||
          connectionData.protocol === 'RDP' || connectionData.protocol === 'VNC';

        try {
          if (isDesktopRestore) {
            // Desktop restoration for supported desktop protocols.
            const proto = connectionData.protocol;
            await withTimeout(
              invoke('desktop_connect', {
                request: {
                  connection_id: activeConn.connectionId,
                  host: connectionData.host,
                  port: connectionData.port || (proto === 'RDP' ? 3389 : 5900),
                  protocol: proto.toLowerCase(),
                  username: connectionData.username || '',
                  password: connectionData.password || '',
                  domain: connectionData.domain || null,
                  resolution: connectionData.rdpResolution || '1920x1080',
                  color_depth: connectionData.vncColorDepth ? parseInt(connectionData.vncColorDepth) : 24,
                }
              }),
              CONNECT_TIMEOUT_MS,
              `desktop_connect ${connectionData.name}`,
            );

            if (!activeConn.originalConnectionId) {
              ConnectionStorageManager.updateLastConnected(connectionData.id);
            }

            if (tabAlreadyExists) {
              dispatch({ type: 'UPDATE_TAB_STATUS', tabId: activeConn.connectionId, status: 'connected' });
            } else {
              const newTab: TerminalTab = {
                id: activeConn.connectionId,
                name: connectionData.name,
                tabType: 'desktop',
                protocol: connectionData.protocol,
                host: connectionData.host,
                username: connectionData.username,
                originalConnectionId: activeConn.originalConnectionId,
                connectionStatus: 'connected',
                reconnectCount: 0,
              };
              dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: newTab });
            }

            restoredCount++;
            console.log(`✓ Restored ${proto} desktop connection: ${connectionData.name}${tabAlreadyExists ? ' (reconnected existing tab)' : ''}`);
          } else if (isFileBrowser) {
            // SFTP/FTP restoration
            if (isSftp) {
              await withTimeout(
                invoke('sftp_connect', {
                  request: {
                    connection_id: activeConn.connectionId,
                    host: connectionData.host,
                    port: connectionData.port || 22,
                    username: connectionData.username,
                    auth_method: connectionData.authMethod || 'password',
                    password: connectionData.password || '',
                    key_path: connectionData.privateKeyPath || null,
                    passphrase: connectionData.passphrase || null,
                    ...buildTransportInvokeFields(),
                    key_data: connectionData.privateKeyData || null,
                    proxy_type: connectionData.proxyType && connectionData.proxyType !== 'none' ? connectionData.proxyType : null,
                    proxy_host: connectionData.proxyHost || null,
                    proxy_port: connectionData.proxyPort || null,
                    proxy_username: connectionData.proxyUsername || null,
                    proxy_password: connectionData.proxyPassword || null,
                    startup_command: connectionData.startupCommand || null,
                  }
                }),
                CONNECT_TIMEOUT_MS,
                `sftp_connect ${connectionData.name}`,
              );
            } else {
              await withTimeout(
                invoke('ftp_connect', {
                  request: {
                    connection_id: activeConn.connectionId,
                    host: connectionData.host,
                    port: connectionData.port || 21,
                    username: connectionData.username || '',
                    password: connectionData.password || '',
                    ftps_enabled: connectionData.ftpsEnabled ?? false,
                    anonymous: connectionData.authMethod === 'anonymous',
                  }
                }),
                CONNECT_TIMEOUT_MS,
                `ftp_connect ${connectionData.name}`,
              );
            }

            if (!activeConn.originalConnectionId) {
              ConnectionStorageManager.updateLastConnected(connectionData.id);
            }

            if (tabAlreadyExists) {
              dispatch({ type: 'UPDATE_TAB_STATUS', tabId: activeConn.connectionId, status: 'connected' });
            } else {
              const newTab: TerminalTab = {
                id: activeConn.connectionId,
                name: connectionData.name,
                tabType: 'file-browser',
                protocol: connectionData.protocol,
                host: connectionData.host,
                username: connectionData.username,
                originalConnectionId: activeConn.originalConnectionId,
                connectionStatus: 'connected',
                reconnectCount: 0,
              };
              dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: newTab });
            }

            restoredCount++;
            console.log(`✓ Restored ${connectionData.protocol} connection: ${connectionData.name}${tabAlreadyExists ? ' (reconnected existing tab)' : ''}`);
          } else {
            // SSH restoration (existing behavior)
            currentPendingSshConnectionId = activeConn.connectionId;
            const result = await withTimeout(
              invoke<{ success: boolean; error?: string }>(
                'ssh_connect',
                {
                  request: {
                    connection_id: activeConn.connectionId,
                    host: connectionData.host,
                    port: connectionData.port || 22,
                    username: connectionData.username,
                    auth_method: connectionData.authMethod || 'password',
                    password: connectionData.password || '',
                    key_path: connectionData.privateKeyPath || null,
                    passphrase: connectionData.passphrase || null,
                    ...buildTransportInvokeFields(),
                    key_data: connectionData.privateKeyData || null,
                    proxy_type: connectionData.proxyType && connectionData.proxyType !== 'none' ? connectionData.proxyType : null,
                    proxy_host: connectionData.proxyHost || null,
                    proxy_port: connectionData.proxyPort || null,
                    proxy_username: connectionData.proxyUsername || null,
                    proxy_password: connectionData.proxyPassword || null,
                    startup_command: connectionData.startupCommand || null,
                  }
                }
              ),
              CONNECT_TIMEOUT_MS,
              `ssh_connect ${connectionData.name}`,
            );
            currentPendingSshConnectionId = null;

            if (result.success) {
              if (!activeConn.originalConnectionId) {
                ConnectionStorageManager.updateLastConnected(connectionData.id);
              }

              if (tabAlreadyExists) {
                dispatch({ type: 'UPDATE_TAB_STATUS', tabId: activeConn.connectionId, status: 'connecting' });
              } else {
                const newTab: TerminalTab = {
                  id: activeConn.connectionId,
                  name: connectionData.name,
                  protocol: connectionData.protocol,
                  host: connectionData.host,
                  username: connectionData.username,
                  originalConnectionId: activeConn.originalConnectionId,
                  connectionStatus: 'connecting',
                  reconnectCount: 0,
                };
                dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: newTab });
              }

              restoredCount++;
              console.log(`✓ Restored connection: ${connectionData.name}${tabAlreadyExists ? ' (reconnected existing tab)' : ''}${activeConn.originalConnectionId ? ' (duplicate)' : ''}`);

              if (i < sortedConnections.length - 1) {
                await registerRestoration(activeConn.connectionId, 3000);
              }
            } else {
              console.error(`Failed to restore connection ${connectionData.name}:`, result.error);
              if (tabAlreadyExists) {
                dispatch({ type: 'UPDATE_TAB_STATUS', tabId: activeConn.connectionId, status: 'disconnected' });
              }
              failedCount++;
            }
          }
        } catch (error) {
          if (currentPendingSshConnectionId === activeConn.connectionId) {
            currentPendingSshConnectionId = null;
          }
          console.error(`Error restoring connection ${connectionData.name}:`, error);
          if (tabAlreadyExists) {
            dispatch({ type: 'UPDATE_TAB_STATUS', tabId: activeConn.connectionId, status: 'disconnected' });
          }
          failedCount++;
        }
      }

      if (restoreCancelledRef.current || restoreTimedOut) {
        // Cancellation/timeout already owns the user-facing outcome. Keep
        // the persisted active list so the user can retry next launch.
      } else if (restoredCount > 0) {
        toast.success(t('app.connectionsRestored'), {
          description: failedCount > 0
            ? t('app.connectionsRestoredDesc', { restoredCount, failedCount })
            : t('app.connectionsRestoredAllDesc', { restoredCount }),
        });
      } else if (failedCount > 0) {
        ActiveConnectionsManager.clearActiveConnections();
        toast.error(t('app.restoreFailed'), {
          description: t('app.restoreFailedDesc'),
        });
      }

      setCurrentRestoreTarget(null);
      setIsRestoring(false);
      setRestoringProgress({ current: 0, total: 0 });
      clearAllRestorations();
    };

    withTimeout(restoreConnections(), OVERALL_RESTORE_TIMEOUT_MS, 'Session restore').catch((err) => {
      const isOverallTimeout = err instanceof Error && err.message.startsWith('Timeout: Session restore');
      if (isOverallTimeout) {
        restoreTimedOut = true;
        restoreCancelledRef.current = true;
        const pendingSshId = currentPendingSshConnectionId;
        currentPendingSshConnectionId = null;
        if (pendingSshId) {
          void invoke('ssh_cancel_connect', { connection_id: pendingSshId }).catch((cancelError) => {
            console.warn(`Failed to cancel timed-out restore ${pendingSshId}:`, cancelError);
          });
        }
        console.error('Session restore timed out:', err);
        toast.error(t('app.restoreTimedOut'), {
          description: t('app.restoreTimedOutDesc'),
        });
      } else {
        console.error('Session restore failed:', err);
      }
      setCurrentRestoreTarget(null);
      setIsRestoring(false);
      setRestoringProgress({ current: 0, total: 0 });
      clearAllRestorations();
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleConnectionSelect = (connection: ConnectionNode) => {
    setSelectedConnection(connection);
  };

  const runConnectionConnect = useCallback(async (connection: ConnectionNode): Promise<boolean> => {
    if (connection.type === 'connection') {
      setSelectedConnection(connection);

      const connectionDataRaw = ConnectionStorageManager.getConnection(connection.id);
      if (!connectionDataRaw) return false;

      let connectionData = connectionDataRaw;
      try {
        connectionData = mergeWithSessionCredentials(
          connection.id,
          await decryptConnectionSecrets(connectionDataRaw),
        );
      } catch (error) {
        // Keychain access can fail (for example after a macOS bundle/signing
        // identity change). Never let that turn a double-click into a silent
        // rejected Promise: surface the failure and reopen the connection form
        // with secret fields cleared.
        console.error('[Connection] Failed to decrypt saved credentials:', error);
        const recoveryConfig = toConnectionConfig(connectionDataRaw);
        recoveryConfig.password = '';
        recoveryConfig.privateKeyData = '';
        recoveryConfig.passphrase = '';
        recoveryConfig.proxyPassword = '';
        setEditingConnection(recoveryConfig);
        setPendingConnectionId(connection.id);
        setConnectionDialogOpen(true);
        toast.error(t('app.decryptCredentialsFailed'), {
          description: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
      rememberSessionCredentials(connection.id, connectionData);

      if (!isProtocolImplemented(connectionData.protocol)) {
        if (isRdpProtocol(connectionData.protocol)) {
          toast.error(t('app.rdpDisabled'), {
            description: t('app.rdpDisabledDesc'),
          });
        } else {
          showUnsupportedProtocolToast(connectionData.protocol);
        }
        return false;
      }

      const isSftp = connectionData.protocol === 'SFTP';
      const isFtp = connectionData.protocol === 'FTP';
      const isFileBrowser = isSftp || isFtp;

      if (!connectionHasCredentials(connectionData)) {
        setEditingConnection({
          id: connection.id,
          name: connectionData.name,
          protocol: connectionData.protocol as ConnectionConfig['protocol'],
          host: connectionData.host,
          port: connectionData.port,
          username: connectionData.username,
          authMethod: connectionData.authMethod || 'password',
        });
        setConnectionDialogOpen(true);
        return false;
      }

      // Always use a unique session ID — the backend may still hold a stale
      // session from a previously closed tab that was never disconnected.
      // A fresh session ID guarantees a new TCP connection with the latest config.
      const sessionId = nextDuplicateId(connection.id);

      if (isFileBrowser) {
        // SFTP/FTP connect flow
        const newTab: TerminalTab = {
          id: sessionId,
          name: connectionData.name,
          tabType: 'file-browser',
          protocol: connectionData.protocol,
          host: connectionData.host,
          username: connectionData.username,
          originalConnectionId: connection.id,
          connectionStatus: 'connecting',
          reconnectCount: 0,
        };
        dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: newTab });

        try {
          if (isSftp) {
            await invoke('sftp_connect', {
              request: {
                connection_id: sessionId,
                host: connectionData.host,
                port: connectionData.port || 22,
                username: connectionData.username,
                auth_method: connectionData.authMethod || 'password',
                password: connectionData.password || '',
                key_path: connectionData.privateKeyPath || null,
                passphrase: connectionData.passphrase || null,
                    ...buildTransportInvokeFields(),
                    key_data: connectionData.privateKeyData || null,
                    proxy_type: connectionData.proxyType && connectionData.proxyType !== 'none' ? connectionData.proxyType : null,
                    proxy_host: connectionData.proxyHost || null,
                    proxy_port: connectionData.proxyPort || null,
                    proxy_username: connectionData.proxyUsername || null,
                    proxy_password: connectionData.proxyPassword || null,
                    startup_command: connectionData.startupCommand || null,
              }
            });
          } else {
            await invoke('ftp_connect', {
              request: {
                connection_id: sessionId,
                host: connectionData.host,
                port: connectionData.port || 21,
                username: connectionData.username || '',
                password: connectionData.password || '',
                ftps_enabled: connectionData.ftpsEnabled ?? false,
                anonymous: connectionData.authMethod === 'anonymous',
              }
            });
          }
          ConnectionStorageManager.updateLastConnected(connection.id);
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId: sessionId, status: 'connected' });
          return true;
        } catch (error) {
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId: sessionId, status: 'disconnected' });
          toast.error(t('app.connectionFailed'), {
            description: error instanceof Error ? error.message : String(error),
          });
          return false;
        }
      } else {
        // SSH connect flow — create a placeholder tab first (shows "Waiting for
        // connection..." so the user knows something is happening), then ssh_connect.
        // Only after ssh_connect succeeds do we switch to 'connecting' status, which
        // triggers PtyTerminal to mount and establish the WebSocket + PTY session.
        // This avoids a race where PtyTerminal sends StartPty before the backend
        // SSH session is fully established.
        const newTab: TerminalTab = {
          id: sessionId,
          name: connectionData.name,
          protocol: connectionData.protocol,
          host: connectionData.host,
          username: connectionData.username,
          originalConnectionId: connection.id,
          connectionStatus: 'pending',
          reconnectCount: 0,
        };
        dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: newTab });
        liveTabIdsRef.current.add(sessionId);

        console.debug('[SSH] Connecting:', { id: connectionData.id, host: connectionData.host, port: connectionData.port, authMethod: connectionData.authMethod });

        try {
          const result = await invoke<{ success: boolean; error?: string }>(
            'ssh_connect',
            {
              request: {
                connection_id: sessionId,
                host: connectionData.host,
                port: connectionData.port || 22,
                username: connectionData.username,
                auth_method: connectionData.authMethod || 'password',
                password: connectionData.password || '',
                key_path: connectionData.privateKeyPath || null,
                passphrase: connectionData.passphrase || null,
                    ...buildTransportInvokeFields(),
                    key_data: connectionData.privateKeyData || null,
                    proxy_type: connectionData.proxyType && connectionData.proxyType !== 'none' ? connectionData.proxyType : null,
                    proxy_host: connectionData.proxyHost || null,
                    proxy_port: connectionData.proxyPort || null,
                    proxy_username: connectionData.proxyUsername || null,
                    proxy_password: connectionData.proxyPassword || null,
                    startup_command: connectionData.startupCommand || null,
              }
            }
          );

          if (result.success) {
            if (!liveTabIdsRef.current.has(sessionId)) {
              void invoke('ssh_disconnect', { connection_id: sessionId }).catch(() => {});
              return false;
            }
            ConnectionStorageManager.updateLastConnected(connection.id);
            // Switch to 'connecting' — this mounts PtyTerminal which opens WebSocket
            // and sends StartPty. The backend SSH session is ready by now.
            dispatch({ type: 'UPDATE_TAB_STATUS', tabId: sessionId, status: 'connecting' });
            return true;
          } else {
            console.error('SSH connection failed:', result.error);
            dispatch({ type: 'UPDATE_TAB_STATUS', tabId: sessionId, status: 'disconnected' });
            if (!liveTabIdsRef.current.has(sessionId)) {
              return false;
            }
            toast.error(t('app.connectionFailed'), {
              description: result.error || t('connectionDialog.toast.connectionFailedDesc'),
            });
            setEditingConnection(toConnectionConfig(connectionData));
            setPendingConnectionId(connection.id);
            setConnectionDialogOpen(true);
            return false;
          }
        } catch (error) {
          console.error('Error connecting to SSH:', error);
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId: sessionId, status: 'disconnected' });
          if (!liveTabIdsRef.current.has(sessionId)) {
            return false;
          }
          toast.error(t('app.connectionError'), {
            description: error instanceof Error ? error.message : t('app.connectionErrorDesc'),
          });
          setEditingConnection(toConnectionConfig(connectionData));
          setPendingConnectionId(connection.id);
          setConnectionDialogOpen(true);
          return false;
        }
      }
    }
    return false;
  }, [dispatch, showUnsupportedProtocolToast, state.activeGroupId, t]);

  const handleConnectionConnect = useCallback(async (connection: ConnectionNode): Promise<boolean> => {
    if (connection.type !== 'connection') return false;
    if (!beginConnect(connection.id)) {
      return false;
    }
    try {
      return await runConnectionConnect(connection);
    } finally {
      endConnect(connection.id);
    }
  }, [runConnectionConnect]);

  const handleTabSelect = useCallback((tabId: string) => {
    // Find which group contains this tab and activate it
    for (const group of Object.values(state.groups)) {
      if (group.tabs.some(t => t.id === tabId)) {
        dispatch({ type: 'ACTIVATE_GROUP', groupId: group.id });
        dispatch({ type: 'ACTIVATE_TAB', groupId: group.id, tabId });
        break;
      }
    }
  }, [state.groups, dispatch]);

  const closeMultipleTabs = useCallback(async (tabIds: string[]) => {
    if (tabIds.length === 0) return;
    prepareTabCloseFocus(tabIds);
    for (const tabId of tabIds) {
      await disconnectAndRemoveTab(tabId);
    }
  }, [prepareTabCloseFocus, disconnectAndRemoveTab]);

  // Close every tab in a group. Runs backend cleanup for file-browser
  // sessions first (CLOSE_ALL_TABS is reducer-only and would otherwise
  // leave SFTP/FTP connections alive), then empties the group.
  const handleCloseAllTabs = useCallback(async (groupId: string) => {
    const group = state.groups[groupId];
    if (!group) return;
    prepareTabCloseFocus(group.tabs.map((tab) => tab.id), { groupId });
    for (const tab of group.tabs) {
      liveTabIdsRef.current.delete(tab.id);
      try {
        if (tab.tabType === 'file-browser') {
          if (tab.protocol === 'SFTP') {
            try { await invoke('abort_connection_transfers', { connectionId: tab.id }); } catch { /* ignore */ }
            await invoke('sftp_standalone_disconnect', { connection_id: tab.id });
          } else if (tab.protocol === 'FTP') {
            await invoke('ftp_disconnect', { connection_id: tab.id });
          }
        } else if (tab.tabType === 'desktop') {
          await invoke('desktop_disconnect', { connection_id: tab.id });
        } else {
          // Backend close_connection also cancels pending SSH attempts, so one
          // call safely covers pending, connected, and PTY-backed terminals.
          await invoke('ssh_disconnect', { connection_id: tab.id });
        }
      } catch {
        // UI close is authoritative; backend cleanup is best-effort.
      }
    }
    dispatch({ type: 'CLOSE_ALL_TABS', groupId });
  }, [state.groups, dispatch, prepareTabCloseFocus]);

  const handleNewTab = useCallback((folderPath?: unknown) => {
    setConnectionInitialFolder(folderPathFromArg(folderPath));
    setConnectionDialogOpen(true);
    setEditingConnection(null);
    setPendingConnectionId(null);
  }, []);

  const handleDuplicateTab = useCallback(async (tabId: string) => {
    const tabToDuplicate = allTabs.find(tab => tab.id === tabId);
    if (!tabToDuplicate) return;

    const originalConnectionId = tabToDuplicate.originalConnectionId || tabId;
    const connectionDataRaw = ConnectionStorageManager.getConnection(originalConnectionId);
    if (!connectionDataRaw) {
      toast.error(t('app.cannotDuplicate'), {
        description: t('app.cannotDuplicateDesc'),
      });
      return;
    }

    const connectionData = mergeWithSessionCredentials(
      originalConnectionId,
      await decryptConnectionSecrets(connectionDataRaw),
    );

    if (!isProtocolImplemented(connectionData.protocol)) {
      if (isRdpProtocol(connectionData.protocol)) {
        toast.error(t('app.rdpDisabled'), {
          description: t('app.rdpDisabledDesc'),
        });
      } else {
        showUnsupportedProtocolToast(connectionData.protocol);
      }
      return;
    }

    const isSftp = tabToDuplicate.protocol === 'SFTP' || connectionData.protocol === 'SFTP';
    const isFtp = tabToDuplicate.protocol === 'FTP' || connectionData.protocol === 'FTP';
    const isFileBrowser = isSftp || isFtp;

    if (!connectionHasCredentials(connectionData)) {
      toast.error(t('app.cannotDuplicate'), {
        description: t('app.noCredentialsDesc'),
      });
      setEditingConnection({
        id: originalConnectionId,
        name: connectionData.name,
        protocol: connectionData.protocol as ConnectionConfig['protocol'],
        host: connectionData.host,
        port: connectionData.port,
        username: connectionData.username,
        authMethod: connectionData.authMethod || 'password',
      });
      setConnectionDialogOpen(true);
      return;
    }

    rememberSessionCredentials(originalConnectionId, connectionData);

    try {
      const duplicateId = nextDuplicateId(originalConnectionId);

      if (isFileBrowser) {
        // SFTP/FTP duplicate flow
        const duplicatedTab: TerminalTab = {
          id: duplicateId,
          name: tabToDuplicate.name,
          tabType: 'file-browser',
          protocol: tabToDuplicate.protocol,
          host: tabToDuplicate.host,
          username: tabToDuplicate.username,
          originalConnectionId,
          connectionStatus: 'connecting',
          reconnectCount: 0,
        };
        dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: duplicatedTab });

        try {
          if (isSftp) {
            await invoke('sftp_connect', {
              request: await buildSshConnectRequest(duplicateId, connectionData, originalConnectionId),
            });
          } else {
            await invoke('ftp_connect', {
              request: {
                connection_id: duplicateId,
                host: connectionData.host,
                port: connectionData.port || 21,
                username: connectionData.username || '',
                password: connectionData.password || '',
                ftps_enabled: connectionData.ftpsEnabled ?? false,
                anonymous: connectionData.authMethod === 'anonymous',
              }
            });
          }
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId: duplicateId, status: 'connected' });
          toast.success(t('app.tabDuplicated'), {
            description: t('app.tabDuplicatedDesc', { name: tabToDuplicate.name }),
          });
        } catch (error) {
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId: duplicateId, status: 'disconnected' });
          toast.error(t('app.duplicationFailed'), {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      } else {
        // SSH duplicate flow
        const result = await invoke<{ success: boolean; error?: string }>(
          'ssh_connect',
          {
            request: await buildSshConnectRequest(duplicateId, connectionData, originalConnectionId),
          }
        );

        if (result.success) {
          const duplicatedTab: TerminalTab = {
            id: duplicateId,
            name: tabToDuplicate.name,
            protocol: tabToDuplicate.protocol,
            host: tabToDuplicate.host,
            username: tabToDuplicate.username,
            originalConnectionId,
            connectionStatus: 'connecting',
            reconnectCount: 0,
          };

          dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: duplicatedTab });

          toast.success(t('app.tabDuplicated'), {
            description: t('app.tabDuplicatedDesc', { name: tabToDuplicate.name }),
          });
        } else {
          toast.error(t('app.duplicationFailed'), {
            description: result.error || 'Unable to establish connection for the duplicated tab.',
          });
        }
      }
    } catch (error) {
      console.error('Error duplicating tab:', error);
      toast.error(t('app.duplicationError'), {
        description: error instanceof Error ? error.message : t('app.duplicationErrorDesc'),
      });
    }
  }, [allTabs, state.activeGroupId, dispatch, showUnsupportedProtocolToast, t]);

  const runReconnect = useCallback(async (tabId: string) => {
    const tabToReconnect = allTabs.find(tab => tab.id === tabId);
    if (!tabToReconnect) return;

    const originalConnectionId = tabToReconnect.originalConnectionId || tabId;
    const connectionDataRaw = ConnectionStorageManager.getConnection(originalConnectionId);
    if (!connectionDataRaw) {
      toast.error(t('app.cannotReconnect'), {
        description: t('app.cannotReconnectDesc'),
      });
      return;
    }
    const connectionData = mergeWithSessionCredentials(
      originalConnectionId,
      await decryptConnectionSecrets(connectionDataRaw),
    );

    const isSftp = tabToReconnect.protocol === 'SFTP' || connectionData.protocol === 'SFTP';
    const isFtp = tabToReconnect.protocol === 'FTP' || connectionData.protocol === 'FTP';
    const isFileBrowser = isSftp || isFtp;

    if (!connectionHasCredentials(connectionData)) {
      toast.error(t('app.cannotReconnect'), {
        description: t('app.noCredentialsDesc'),
      });
      setEditingConnection(toConnectionConfig(connectionData));
      setPendingConnectionId(originalConnectionId);
      setConnectionDialogOpen(true);
      return;
    }

    rememberSessionCredentials(originalConnectionId, connectionData);

    if (!isProtocolImplemented(connectionData.protocol)) {
      if (isRdpProtocol(connectionData.protocol)) {
        toast.error(t('app.rdpDisabled'), {
          description: t('app.rdpDisabledDesc'),
        });
      } else {
        showUnsupportedProtocolToast(connectionData.protocol);
      }
      return;
    }

    // Update tab status to connecting
    dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'connecting' });

    try {
      if (isFileBrowser) {
        // SFTP/FTP reconnect
        try {
          if (isSftp) {
            try { await invoke('abort_connection_transfers', { connectionId: tabId }); } catch { /* ignore */ }
          await invoke('sftp_standalone_disconnect', { connection_id: tabId });
          } else {
            await invoke('ftp_disconnect', { connection_id: tabId });
          }
        } catch {
          // Ignore errors when disconnecting
        }

        if (isSftp) {
          await invoke('sftp_connect', {
            request: {
              connection_id: tabId,
              host: connectionData.host,
              port: connectionData.port || 22,
              username: connectionData.username,
              auth_method: connectionData.authMethod || 'password',
              password: connectionData.password || '',
              key_path: connectionData.privateKeyPath || null,
              passphrase: connectionData.passphrase || null,
                    ...buildTransportInvokeFields(),
                    key_data: connectionData.privateKeyData || null,
                    proxy_type: connectionData.proxyType && connectionData.proxyType !== 'none' ? connectionData.proxyType : null,
                    proxy_host: connectionData.proxyHost || null,
                    proxy_port: connectionData.proxyPort || null,
                    proxy_username: connectionData.proxyUsername || null,
                    proxy_password: connectionData.proxyPassword || null,
                    startup_command: connectionData.startupCommand || null,
            }
          });
        } else {
          await invoke('ftp_connect', {
            request: {
              connection_id: tabId,
              host: connectionData.host,
              port: connectionData.port || 21,
              username: connectionData.username || '',
              password: connectionData.password || '',
              ftps_enabled: connectionData.ftpsEnabled ?? false,
              anonymous: connectionData.authMethod === 'anonymous',
            }
          });
        }

        if (!tabToReconnect.originalConnectionId) {
          ConnectionStorageManager.updateLastConnected(originalConnectionId);
        }
        dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'connected' });
        toast.success(t('app.reconnected'), {
          description: t('app.reconnectedDesc', { name: tabToReconnect.name }),
        });
      } else {
        // SSH reconnect (existing behavior)
        try {
          await invoke('ssh_disconnect', { connection_id: tabId });
        } catch {
          // Ignore errors when disconnecting
        }

        const result = await invoke<{ success: boolean; error?: string }>(
          'ssh_connect',
          {
            request: {
              connection_id: tabId,
              host: connectionData.host,
              port: connectionData.port || 22,
              username: connectionData.username,
              auth_method: connectionData.authMethod || 'password',
              password: connectionData.password || '',
              key_path: connectionData.privateKeyPath || null,
              passphrase: connectionData.passphrase || null,
                    ...buildTransportInvokeFields(),
                    key_data: connectionData.privateKeyData || null,
                    proxy_type: connectionData.proxyType && connectionData.proxyType !== 'none' ? connectionData.proxyType : null,
                    proxy_host: connectionData.proxyHost || null,
                    proxy_port: connectionData.proxyPort || null,
                    proxy_username: connectionData.proxyUsername || null,
                    proxy_password: connectionData.proxyPassword || null,
                    startup_command: connectionData.startupCommand || null,
            }
          }
        );

        if (result.success) {
          if (!tabToReconnect.originalConnectionId) {
            ConnectionStorageManager.updateLastConnected(originalConnectionId);
          }
          // Remount PtyTerminal so it opens a fresh WebSocket/PTY on the
          // newly re-established SSH connection.
          dispatch({ type: 'RECONNECT_TAB', tabId });
          toast.success(t('app.reconnected'), {
            description: t('app.reconnectedDesc', { name: tabToReconnect.name }),
          });
        } else {
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'disconnected' });
          toast.error(t('app.reconnectionFailed'), {
            description: result.error || t('app.reconnectionFailedDesc'),
          });
        }
      }
    } catch (error) {
      console.error('Error reconnecting:', error);
      dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'disconnected' });
      toast.error(t('app.reconnectionError'), {
        description: error instanceof Error ? error.message : t('app.reconnectionErrorDesc'),
      });
    }
  }, [allTabs, dispatch, showUnsupportedProtocolToast, t]);

  const handleReconnect = useCallback(async (tabId: string) => {
    if (!beginConnect(tabId)) return;
    try {
      await runReconnect(tabId);
    } finally {
      endConnect(tabId);
    }
  }, [runReconnect]);

  // Handler: open a remote file in the Log Monitor panel
  const handleOpenInLogMonitor = useCallback((filePath: string) => {
    if (!activeConnection) return;
    setExternalLog({ connectionId: activeConnection.connectionId, path: filePath });
    setExternalLogPathKey((k) => k + 1);
    rightSidebar.select("logs");
    // Ensure right sidebar is visible
    if (!layout.rightSidebarVisible) {
      toggleRightSidebar();
    }
    toast.success(t('app.openingInLogMonitor', { filename: filePath.split("/").pop() }));
  }, [activeConnection, rightSidebar.select, layout.rightSidebarVisible, toggleRightSidebar, t]);

  // Handler: open a remote file in a new Tauri window.
  // The window is centered on whichever monitor the parent window currently
  // occupies, matching the behaviour of VS Code, Chrome, Figma, etc.
  const handleOpenInEditor = useCallback((filePath: string, fileName: string) => {
    if (!activeConnection) return;
    const label = `file-viewer-${Date.now()}`;
    const url = `${window.location.origin}/?mode=file-viewer`
      + `&connectionId=${encodeURIComponent(activeConnection.connectionId)}`
      + `&filePath=${encodeURIComponent(filePath)}`
      + `&fileName=${encodeURIComponent(fileName)}`;

    const WIN_W = 900;
    const WIN_H = 700;

    Promise.all([
      import('@tauri-apps/api/webviewWindow'),
      import('@tauri-apps/api/window'),
    ]).then(async ([{ WebviewWindow }, { getCurrentWindow, currentMonitor }]) => {
      const parentWin = getCurrentWindow();
      const [monitor, scaleFactor] = await Promise.all([
        currentMonitor(),          // standalone function, not a method on Window
        parentWin.scaleFactor(),
      ]);

      // Derive logical (DIP) position centered on the parent's monitor.
      // Falls back to Tauri's built-in centering if monitor info is unavailable.
      let position: { x: number; y: number } | undefined;
      if (monitor) {
        const logicalMonX = monitor.position.x / scaleFactor;
        const logicalMonY = monitor.position.y / scaleFactor;
        const logicalMonW = monitor.size.width / scaleFactor;
        const logicalMonH = monitor.size.height / scaleFactor;
        position = {
          x: Math.round(logicalMonX + (logicalMonW - WIN_W) / 2),
          y: Math.round(logicalMonY + (logicalMonH - WIN_H) / 2),
        };
      }

      const win = new WebviewWindow(label, {
        url,
        title: formatFileViewerTitle(t, fileName),
        width: WIN_W,
        height: WIN_H,
        // Use explicit position when available; fall back to primary-monitor center
        ...(position ? position : { center: true }),
        resizable: true,
        decorations: true,
      });
      void win.once('tauri://error', (e) => {
        toast.error(t('app.failedToOpenWindow'), { description: String(e.payload) });
      });
    }).catch((err: unknown) => {
      toast.error(t('app.couldNotOpenWindow'), { description: String(err) });
    });
  }, [activeConnection, t]);

  const handleConnectionDialogConnect = useCallback(async (config: ConnectionConfig) => {
    if (!isProtocolImplemented(config.protocol)) {
      if (isRdpProtocol(config.protocol)) {
        toast.error(t('app.rdpDisabled'), {
          description: t('app.rdpDisabledDesc'),
        });
      } else {
        showUnsupportedProtocolToast(config.protocol);
      }
      return;
    }

    const tabId = config.id || `connection-${Date.now()}`;
    // Keep plaintext credentials in memory so Duplicate Tab works when
    // "Save Passwords" is off (secrets are stripped from localStorage).
    rememberSessionCredentials(tabId, config);
    if (config.id) {
      rememberSessionCredentials(config.id, config);
    }

    const isSftp = config.protocol === 'SFTP';
    const isFtp = config.protocol === 'FTP';
    const isFileBrowser = isSftp || isFtp;
    const isDesktop = isDesktopProtocol(config.protocol);

    // Check if a tab with this ID already exists in any group
    const existingTab = allTabs.find(tab => tab.id === tabId);

    if (existingTab) {
      // Tab exists - activate it and update status
      for (const group of Object.values(state.groups)) {
        if (group.tabs.some(t => t.id === tabId)) {
          dispatch({ type: 'ACTIVATE_GROUP', groupId: group.id });
          dispatch({ type: 'ACTIVATE_TAB', groupId: group.id, tabId });
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'connecting' });
          break;
        }
      }

      // For SFTP/FTP reconnect flow — tear down the old session first so the
      // backend does not end up with a stale duplicate connection (same as
      // handleReconnect does for manual reconnects).
      if (isFileBrowser) {
        try {
          if (isSftp) {
            try { await invoke('abort_connection_transfers', { connectionId: tabId }); } catch { /* ignore */ }
            await invoke('sftp_standalone_disconnect', { connection_id: tabId });
          } else {
            await invoke('ftp_disconnect', { connection_id: tabId });
          }
        } catch {
          // Ignore disconnect errors; the new connect below is authoritative.
        }

        try {
          if (isSftp) {
            await invoke('sftp_connect', {
              request: {
                connection_id: tabId,
                host: config.host,
                port: config.port || 22,
                username: config.username,
                auth_method: config.authMethod || 'password',
                password: config.password || '',
                key_path: config.privateKeyPath || null,
                key_data: config.privateKeyData || null,
                passphrase: config.passphrase || null,
                ...buildTransportInvokeFields(),
                proxy_type: config.proxyType && config.proxyType !== 'none' ? config.proxyType : null,
                proxy_host: config.proxyHost || null,
                proxy_port: config.proxyPort || null,
                proxy_username: config.proxyUsername || null,
                proxy_password: config.proxyPassword || null,
                startup_command: config.startupCommand || null,
              }
            });
          } else {
            await invoke('ftp_connect', {
              request: {
                connection_id: tabId,
                host: config.host,
                port: config.port || 21,
                username: config.username || '',
                password: config.password || '',
                ftps_enabled: config.ftpsEnabled ?? false,
                anonymous: config.authMethod === 'anonymous',
              }
            });
          }
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'connected' });
        } catch (error) {
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'disconnected' });
          toast.error(t('app.connectionFailed'), {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      } else if (isDesktop) {
        // RDP/VNC reconnect flow
        try {
          await invoke('desktop_connect', {
            request: {
              connection_id: tabId,
              host: config.host,
              port: config.port || (config.protocol === 'RDP' ? 3389 : 5900),
              protocol: config.protocol.toLowerCase(),
              username: config.username || '',
              password: config.password || '',
              domain: config.domain || null,
              resolution: config.rdpResolution || '1920x1080',
              color_depth: config.vncColorDepth || 24,
            }
          });
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'connected' });
        } catch (error) {
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'disconnected' });
          toast.error(t('app.connectionFailed'), {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      } else {
        // SSH / Telnet / Raw / Serial reconnect. The backend SSH session was
        // already (re-)established by the dialog's own ssh_connect invoke, so
        // remount PtyTerminal to open a fresh WebSocket/PTY session on it.
        // (RECONNECT_TAB increments reconnectCount, changing PtyTerminal's key
        // in terminal-tab-portals so it remounts; the tab status self-heals to
        // 'connected' once the new PTY session reports ready.)
        dispatch({ type: 'RECONNECT_TAB', tabId });
      }
    } else {
      if (isDesktop) {
        // For RDP/VNC: create desktop tab and connect
        const newTab: TerminalTab = {
          id: tabId,
          name: config.name,
          tabType: 'desktop',
          protocol: config.protocol,
          host: config.host,
          username: config.username,
          connectionStatus: 'connecting',
          reconnectCount: 0,
        };
        dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: newTab });

        try {
          await invoke('desktop_connect', {
            request: {
              connection_id: tabId,
              host: config.host,
              port: config.port || (config.protocol === 'RDP' ? 3389 : 5900),
              protocol: config.protocol.toLowerCase(),
              username: config.username || '',
              password: config.password || '',
              domain: config.domain || null,
              resolution: config.rdpResolution || '1920x1080',
              color_depth: config.vncColorDepth || 24,
            }
          });
          ConnectionStorageManager.updateLastConnected(config.id || tabId);
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'connected' });
        } catch (error) {
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'disconnected' });
          toast.error(t('app.connectionFailed'), {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      } else if (isFileBrowser) {
        // For SFTP/FTP: connect first, then add file-browser tab
        const newTab: TerminalTab = {
          id: tabId,
          name: config.name,
          tabType: 'file-browser',
          protocol: config.protocol,
          host: config.host,
          username: config.username,
          connectionStatus: 'connecting',
          reconnectCount: 0,
        };
        dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: newTab });

        try {
          if (isSftp) {
            await invoke('sftp_connect', {
              request: {
                connection_id: tabId,
                host: config.host,
                port: config.port || 22,
                username: config.username,
                auth_method: config.authMethod || 'password',
                password: config.password || '',
                key_path: config.privateKeyPath || null,
                key_data: config.privateKeyData || null,
                passphrase: config.passphrase || null,
                ...buildTransportInvokeFields(),
                proxy_type: config.proxyType && config.proxyType !== 'none' ? config.proxyType : null,
                proxy_host: config.proxyHost || null,
                proxy_port: config.proxyPort || null,
                proxy_username: config.proxyUsername || null,
                proxy_password: config.proxyPassword || null,
                startup_command: config.startupCommand || null,
              }
            });
          } else {
            await invoke('ftp_connect', {
              request: {
                connection_id: tabId,
                host: config.host,
                port: config.port || 21,
                username: config.username || '',
                password: config.password || '',
                ftps_enabled: config.ftpsEnabled ?? false,
                anonymous: config.authMethod === 'anonymous',
              }
            });
          }
          ConnectionStorageManager.updateLastConnected(config.id || tabId);
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'connected' });
        } catch (error) {
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId, status: 'disconnected' });
          toast.error(t('app.connectionFailed'), {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      } else {
        // SSH/Telnet: create terminal tab (existing behavior)
        const newTab: TerminalTab = {
          id: tabId,
          name: config.name,
          protocol: config.protocol,
          host: config.host,
          username: config.username,
          connectionStatus: 'connecting',
          reconnectCount: 0,
        };
        dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: newTab });
      }
    }
  }, [allTabs, state.groups, state.activeGroupId, dispatch, showUnsupportedProtocolToast, t]);

  const handleOpenSettings = useCallback(() => {
    setSettingsModalOpen(true);
  }, []);

  // Listen for native macOS menu events forwarded by Rust via app.emit("menu-action", id)
  useEffect(() => {
    const unlistenPromise = listen<string>('menu-action', (event) => {
      switch (event.payload) {
        case 'new_connection':
        case 'new_tab':
          handleNewTab();
          break;
        case 'close_connection':
          if (activeGroup && activeGroup.activeTabId) {
            void handleTabClose(activeGroup.activeTabId);
          }
          break;
        case 'reconnect':
          if (activeTab) {
            void handleReconnect(activeTab.id);
          }
          break;
        case 'disconnect':
          if (activeGroup && activeGroup.activeTabId) {
            void handleTabClose(activeGroup.activeTabId);
          }
          break;
        case 'clone_tab':
          if (activeTab) { void handleDuplicateTab(activeTab.id); }
          break;
        case 'find':
          runActiveTerminalCommand('find');
          break;
        case 'clear_screen':
          runActiveTerminalCommand('clear-screen');
          break;
        case 'next_tab':
          if (activeGroup && activeGroup.tabs.length > 1 && activeGroup.activeTabId) {
            const idx = activeGroup.tabs.findIndex(t => t.id === activeGroup.activeTabId);
            if (idx < activeGroup.tabs.length - 1) {
              dispatch({ type: 'ACTIVATE_TAB', groupId: activeGroup.id, tabId: activeGroup.tabs[idx + 1].id });
            }
          }
          break;
        case 'prev_tab':
          if (activeGroup && activeGroup.tabs.length > 1 && activeGroup.activeTabId) {
            const idx = activeGroup.tabs.findIndex(t => t.id === activeGroup.activeTabId);
            if (idx > 0) {
              dispatch({ type: 'ACTIVATE_TAB', groupId: activeGroup.id, tabId: activeGroup.tabs[idx - 1].id });
            }
          }
          break;
        case 'settings':
          handleOpenSettings();
          break;
        case 'check_updates':
          setUpdateCheckSignal(c => c + 1);
          break;
      }
    });
    return () => { void unlistenPromise.then(fn => fn()); };
  }, [activeGroup, activeTab, handleNewTab, handleOpenSettings, handleDuplicateTab, handleTabClose, handleReconnect, runActiveTerminalCommand, dispatch]);

  const handleEditConnection = useCallback(async (connection: ConnectionNode) => {
    if (connection.type !== 'connection') return;

    const connectionDataRaw = ConnectionStorageManager.getConnection(connection.id);
    if (!connectionDataRaw) {
      toast.error(t('app.connectionNotFound'), {
        description: t('app.connectionNotFoundDesc1'),
      });
      return;
    }

    try {
      const connectionData = mergeWithSessionCredentials(
        connection.id,
        await decryptConnectionSecrets(connectionDataRaw),
      );
      rememberSessionCredentials(connection.id, connectionData);
      setEditingConnection({
        id: connectionData.id,
        name: connectionData.name,
        protocol: connectionData.protocol as ConnectionConfig['protocol'],
        host: connectionData.host,
        port: connectionData.port,
        username: connectionData.username,
        authMethod: connectionData.authMethod || 'password',
        password: connectionData.password,
        privateKeyPath: connectionData.privateKeyPath,
        privateKeyData: connectionData.privateKeyData,
        passphrase: connectionData.passphrase,
        startupCommand: connectionData.startupCommand,
        proxyType: connectionData.proxyType,
        proxyHost: connectionData.proxyHost,
        proxyPort: connectionData.proxyPort,
        proxyUsername: connectionData.proxyUsername,
        proxyPassword: connectionData.proxyPassword,
        ftpsEnabled: connectionData.ftpsEnabled,
        domain: connectionData.domain,
        rdpResolution: connectionData.rdpResolution as ConnectionConfig['rdpResolution'],
        vncColorDepth: connectionData.vncColorDepth as ConnectionConfig['vncColorDepth'],
      });
      setConnectionDialogOpen(true);
    } catch (error) {
      toast.error(t('app.decryptCredentialsFailed'), {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  }, [t]);

  const handleSaveConnection = useCallback(async (config: ConnectionConfig) => {
    if (!config.id) return;

    // Update any open tab name for this connection
    for (const group of Object.values(state.groups)) {
      for (const tab of group.tabs) {
        if (tab.id === config.id || tab.originalConnectionId === config.id) {
          dispatch({ type: 'UPDATE_TAB_NAME', tabId: tab.id, name: config.name });
        }
      }
    }

    const wasPendingConnect = pendingConnectionId === config.id;
    if (wasPendingConnect) {
      setPendingConnectionId(null);

      // Reuse the existing disconnected/pending tab (created by the initial failed
      // connection attempt) instead of creating a new one. This avoids leaving a
      // dead tab behind after the user saves a fix and auto-connects.
      const pendingTab = allTabs.find(tab =>
        tab.originalConnectionId === config.id &&
        (tab.connectionStatus === 'disconnected' || tab.connectionStatus === 'pending')
      );
      const sessionId = pendingTab ? pendingTab.id : nextDuplicateId(config.id);

      if (!isProtocolImplemented(config.protocol)) {
        if (isRdpProtocol(config.protocol)) {
          toast.error(t('app.rdpDisabled'), {
            description: t('app.rdpDisabledDesc'),
          });
        } else {
          showUnsupportedProtocolToast(config.protocol);
        }
        return;
      }

      const isSftp = config.protocol === 'SFTP';
      const isFtp = config.protocol === 'FTP';
      const isFileBrowser = isSftp || isFtp;
      const isDesktop = isDesktopProtocol(config.protocol);

      if (isDesktop) {
        if (!pendingTab) {
          const newTab: TerminalTab = {
            id: sessionId,
            name: config.name,
            tabType: 'desktop',
            protocol: config.protocol,
            host: config.host,
            username: config.username,
            originalConnectionId: config.id,
            connectionStatus: 'connecting',
            reconnectCount: 0,
          };
          dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: newTab });
        } else {
          dispatch({ type: 'UPDATE_TAB_NAME', tabId: sessionId, name: config.name });
          dispatch({ type: 'RECONNECT_TAB', tabId: sessionId });
        }

        try {
          await invoke('desktop_connect', {
            request: {
              connection_id: sessionId,
              host: config.host,
              port: config.port || (config.protocol === 'RDP' ? 3389 : 5900),
              protocol: config.protocol.toLowerCase(),
              username: config.username || '',
              password: config.password || '',
              domain: config.domain || null,
              resolution: config.rdpResolution || '1920x1080',
              color_depth: config.vncColorDepth ? parseInt(config.vncColorDepth) : 24,
            }
          });
          ConnectionStorageManager.updateLastConnected(config.id);
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId: sessionId, status: 'connected' });
        } catch (error) {
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId: sessionId, status: 'disconnected' });
          toast.error(t('app.connectionFailed'), {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      } else if (isFileBrowser) {
        if (!pendingTab) {
          const newTab: TerminalTab = {
            id: sessionId,
            name: config.name,
            tabType: 'file-browser',
            protocol: config.protocol,
            host: config.host,
            username: config.username,
            originalConnectionId: config.id,
            connectionStatus: 'connecting',
            reconnectCount: 0,
          };
          dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: newTab });
        } else {
          dispatch({ type: 'UPDATE_TAB_NAME', tabId: sessionId, name: config.name });
          dispatch({ type: 'RECONNECT_TAB', tabId: sessionId });
        }

        try {
          if (isSftp) {
            await invoke('sftp_connect', {
              request: {
                connection_id: sessionId,
                host: config.host,
                port: config.port || 22,
                username: config.username,
                auth_method: config.authMethod || 'password',
                password: config.password || '',
                key_path: config.privateKeyPath || null,
                key_data: config.privateKeyData || null,
                passphrase: config.passphrase || null,
                ...buildTransportInvokeFields(),
                proxy_type: config.proxyType && config.proxyType !== 'none' ? config.proxyType : null,
                proxy_host: config.proxyHost || null,
                proxy_port: config.proxyPort || null,
                proxy_username: config.proxyUsername || null,
                proxy_password: config.proxyPassword || null,
                startup_command: config.startupCommand || null,
              }
            });
          } else {
            await invoke('ftp_connect', {
              request: {
                connection_id: sessionId,
                host: config.host,
                port: config.port || 21,
                username: config.username || '',
                password: config.password || '',
                ftps_enabled: config.ftpsEnabled ?? false,
                anonymous: config.authMethod === 'anonymous',
              }
            });
          }
          ConnectionStorageManager.updateLastConnected(config.id);
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId: sessionId, status: 'connected' });
        } catch (error) {
          dispatch({ type: 'UPDATE_TAB_STATUS', tabId: sessionId, status: 'disconnected' });
          toast.error(t('app.connectionFailed'), {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      } else {
        // SSH / Telnet / Raw — connect then create/reuse tab
        try {
          const result = await invoke<{ success: boolean; error?: string }>('ssh_connect', {
            request: buildSshConnectRequest(sessionId, config),
          });

          if (result.success) {
            ConnectionStorageManager.updateLastConnected(config.id);
            if (pendingTab) {
              // Reuse existing tab — RECONNECT_TAB increments reconnectCount so
              // PtyTerminal's React key changes, forcing a remount with a fresh
              // WebSocket + StartPty session. (UPDATE_TAB_STATUS alone would leave
              // the old terminal content showing.)
              dispatch({ type: 'UPDATE_TAB_NAME', tabId: sessionId, name: config.name });
              dispatch({ type: 'RECONNECT_TAB', tabId: sessionId });
            } else {
              // No existing tab — create a new one
              const newTab: TerminalTab = {
                id: sessionId,
                name: config.name,
                protocol: config.protocol,
                host: config.host,
                username: config.username,
                originalConnectionId: config.id,
                connectionStatus: 'connecting',
                reconnectCount: 0,
              };
              dispatch({ type: 'ADD_TAB', groupId: state.activeGroupId, tab: newTab });
            }
          } else {
            toast.error(t('app.connectionFailed'), {
              description: result.error || t('connectionDialog.toast.connectionFailedDesc'),
            });
          }
        } catch (error) {
          toast.error(t('app.connectionError'), {
            description: error instanceof Error ? error.message : t('app.connectionErrorDesc'),
          });
        }
      }
    }
  }, [state.groups, state.activeGroupId, allTabs, dispatch, showUnsupportedProtocolToast, t, pendingConnectionId]);

  // Get recent connections for quick connect
  const recentConnections = ConnectionStorageManager.getRecentConnections(8).map(connection => ({
    id: connection.id,
    name: connection.name,
    host: connection.host,
    username: connection.username,
    port: connection.port,
    lastConnected: connection.lastConnected,
  }));

  // Quick connect handler
  const runQuickConnect = useCallback(async (connectionId: string) => {
    const existingTab = allTabs.find(tab => tab.id === connectionId || tab.originalConnectionId === connectionId);
    if (existingTab) {
      handleTabSelect(existingTab.id);
      toast.info(t('app.alreadyConnected'), {
        description: t('app.alreadyConnectedDesc', { name: existingTab.name }),
      });
      return;
    }

    try {
      const connectionDataRaw = ConnectionStorageManager.getConnection(connectionId);
      if (!connectionDataRaw) {
        toast.error(t('app.connectionNotFound'), {
          description: t('app.connectionNotFoundDesc2'),
        });
        return;
      }

      const connectionData = mergeWithSessionCredentials(
        connectionId,
        await decryptConnectionSecrets(connectionDataRaw),
      );
      rememberSessionCredentials(connectionId, connectionData);

      const success = await runConnectionConnect({
        id: connectionId,
        name: connectionData.name,
        type: 'connection',
      });

      if (success) {
        toast.success(t('app.quickConnected'), {
          description: t('app.quickConnectedDesc', { name: connectionData.name }),
        });
      }
    } catch (error) {
      console.error('Quick connect error:', error);
      toast.error(t('app.connectionError'), {
        description: error instanceof Error ? error.message : t('app.connectionErrorDesc'),
      });
    }
  }, [allTabs, handleTabSelect, runConnectionConnect, t]);

  const handleQuickConnect = useCallback(async (connectionId: string) => {
    if (!beginConnect(connectionId)) return;
    try {
      await runQuickConnect(connectionId);
    } finally {
      endConnect(connectionId);
    }
  }, [runQuickConnect]);

  // Derive active connection info for StatusBar (compatible format)
  const statusBarConnection = activeConnection ? {
    name: activeConnection.name,
    protocol: activeConnection.protocol || 'SSH',
    host: activeConnection.host,
    status: activeConnection.status,
  } : undefined;

  const restoringPercent = !restoringProgress.total
    ? 0
    : Math.min(100, Math.round((restoringProgress.current / restoringProgress.total) * 100));

  const restoreHighlights = useMemo(() => (
    [
      { icon: ShieldCheck, label: t('app.restoreHighlightCredentials') },
      { icon: PlugZap, label: t('app.restoreHighlightAutoReconnect') },
      { icon: Activity, label: t('app.restoreHighlightMonitoring') },
    ]
  ), [t]);

  // Check if there are any tabs across all groups
  const hasAnyTabs = allTabs.length > 0;
  // Check if the grid has only one empty group (show welcome screen)
  const showWelcomeInMainArea = !hasAnyTabs && Object.keys(state.groups).length <= 1;
  // File-browser tabs don't need right sidebar (system monitor) or bottom panel (integrated file browser)
  const isFileBrowserTab = activeTab?.tabType === 'file-browser';
  // Desktop tabs (RDP/VNC) also don't need right sidebar or bottom panel
  const isDesktopTab = activeTab?.tabType === 'desktop';
  // Editor tabs are standalone — hide extra panels like file-browser/desktop tabs
  const isEditorTab = activeTab?.tabType === 'editor';
  const hideExtraPanels = isFileBrowserTab || isDesktopTab || isEditorTab;

  return (
    <div className="h-screen flex flex-col bg-background">
      <a
        href="#main-workspace"
        onClick={(e) => {
          e.preventDefault();
          mainContentRef.current?.focus();
        }}
        className={cn(
          'sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[100] focus:rounded-md focus:bg-primary focus:px-3 focus:py-1.5 focus:text-sm focus:font-medium focus:text-primary-foreground focus:shadow-lg',
          FOCUS_VISIBLE_RING_CLASS,
        )}
      >
        {t('app.skipToMainContent')}
      </a>
      <HostKeyDialog />
      <UpdateChecker checkSignal={updateCheckSignal} />
      {/* Connection Restoration Loading Overlay */}
      {isRestoring && (
        <RestoreDialog.Root open>
          <RestoreDialog.Portal>
            <RestoreDialog.Content
          aria-modal="true"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            restoreCancelButtonRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            // A host-key prompt may still own focus; never steal it.
            if (document.activeElement === document.body) mainContentRef.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            restoreCancelButtonRef.current?.click();
          }}
          onInteractOutside={(event) => event.preventDefault()}
          className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm"
        >
          <div className="mx-4 w-full max-w-xl rounded-2xl border bg-card p-8 shadow-2xl">
            <div className="flex items-center gap-4">
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary">
                <History className="h-6 w-6" />
              </div>
              <div>
                <p className="text-xs uppercase tracking-[0.25em] text-muted-foreground">{t('app.workspaceRestore')}</p>
                <RestoreDialog.Title asChild>
                  <h3 className="mt-1 text-2xl font-semibold text-foreground">{t('app.bringingConnectionsOnline')}</h3>
                </RestoreDialog.Title>
              </div>
            </div>

            <div className="mt-6 space-y-5">
              <div className="flex items-center justify-between text-sm text-muted-foreground" aria-live="polite">
                <span>
                  {currentRestoreTarget
                    ? t('app.reconnectingNamed', { name: currentRestoreTarget.name })
                    : t('app.preparingSavedConnections')}
                </span>
                <span className="font-semibold text-foreground">
                  {restoringProgress.current} / {restoringProgress.total}
                </span>
              </div>

              <div
                role="progressbar"
                aria-label={t('app.bringingConnectionsOnline')}
                aria-valuenow={restoringPercent}
                aria-valuemin={0}
                aria-valuemax={100}
                className="h-2 overflow-hidden rounded-full bg-muted"
              >
                <div
                  className="h-full bg-gradient-to-r from-primary to-primary/70 transition-[width] duration-500 ease-out"
                  style={{ width: `${restoringPercent}%` }}
                />
              </div>

              {currentRestoreTarget && (
                <div className="flex items-start gap-3 rounded-xl border bg-muted/40 p-4">
                  <div className="flex h-10 w-10 items-center justify-center rounded-full bg-background">
                    <Loader2 className="h-5 w-5 animate-spin text-primary" />
                  </div>
                  <div>
                    <p className="text-sm font-medium text-foreground">{currentRestoreTarget.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {currentRestoreTarget.username ? `${currentRestoreTarget.username}@` : ''}
                      {currentRestoreTarget.host || t('app.unknownHost')}
                    </p>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 text-sm text-muted-foreground sm:grid-cols-3">
                {restoreHighlights.map(({ icon: Icon, label }) => (
                  <div
                    key={label}
                    className="flex items-center gap-2 rounded-lg border border-dashed border-muted-foreground/30 p-2.5"
                  >
                    <div className="flex h-8 w-8 items-center justify-center rounded-full bg-background text-primary">
                      <Icon className="h-4 w-4" />
                    </div>
                    <span className="text-xs leading-tight">{label}</span>
                  </div>
                ))}
              </div>

              <div className="flex justify-end pt-2">
                <button
                  ref={restoreCancelButtonRef}
                  type="button"
                  className={cn(
                    'rounded-md border px-3 py-1.5 text-sm text-muted-foreground hover:bg-muted hover:text-foreground',
                    FOCUS_VISIBLE_RING_CLASS,
                  )}
                  onClick={() => {
                    restoreCancelRef.current = true;
                    setIsRestoring(false);
                    setCurrentRestoreTarget(null);
                    setRestoringProgress({ current: 0, total: 0 });
                    clearAllRestorations();
                    toast.message(t('app.restoreCancelled'));
                  }}
                >
                  {t('common.cancel')}
                </button>
              </div>
            </div>
          </div>
            </RestoreDialog.Content>
          </RestoreDialog.Portal>
        </RestoreDialog.Root>
      )}

      {/* Web menu bar – on macOS shows only layout controls (native system menu handles File/Edit); on Windows/Linux shows full menus */}
      <header>
        <MenuBar
          onNewConnection={handleNewTab}
          onNewTab={handleNewTab}
          onCloseConnection={() => {
            if (activeGroup && activeGroup.activeTabId) {
              void handleTabClose(activeGroup.activeTabId);
            }
          }}
          onNextTab={() => {
            if (activeGroup && activeGroup.tabs.length > 1 && activeGroup.activeTabId) {
              const currentIndex = activeGroup.tabs.findIndex(t => t.id === activeGroup.activeTabId);
              if (currentIndex < activeGroup.tabs.length - 1) {
                dispatch({ type: 'ACTIVATE_TAB', groupId: activeGroup.id, tabId: activeGroup.tabs[currentIndex + 1].id });
              }
            }
          }}
          onPreviousTab={() => {
            if (activeGroup && activeGroup.tabs.length > 1 && activeGroup.activeTabId) {
              const currentIndex = activeGroup.tabs.findIndex(t => t.id === activeGroup.activeTabId);
              if (currentIndex > 0) {
                dispatch({ type: 'ACTIVATE_TAB', groupId: activeGroup.id, tabId: activeGroup.tabs[currentIndex - 1].id });
              }
            }
          }}
          onCloneTab={() => {
            if (activeTab) {
              void handleDuplicateTab(activeTab.id);
            }
          }}
          onCopy={() => runActiveTerminalCommand('copy')}
          onPaste={() => runActiveTerminalCommand('paste')}
          onSelectAll={() => runActiveTerminalCommand('select-all')}
          onFind={() => runActiveTerminalCommand('find')}
          onFindNext={() => runActiveTerminalCommand('find-next')}
          onFindPrevious={() => runActiveTerminalCommand('find-previous')}
          onClearScreen={() => runActiveTerminalCommand('clear-screen')}
          onOpenSettings={handleOpenSettings}
          onCheckForUpdates={() => setUpdateCheckSignal((current) => current + 1)}
          closeConnectionShortcutLabel={keyboardShortcutSettings.closeTab}
          nextTabShortcutLabel={keyboardShortcutSettings.nextTab}
          previousTabShortcutLabel={keyboardShortcutSettings.prevTab}
          hasActiveConnection={!!activeTab}
          hasActiveTerminal={activeTerminalId !== null}
          canPaste={activeTab?.connectionStatus === 'connected'}
          onToggleLeftSidebar={toggleLeftSidebar}
          onToggleRightSidebar={toggleRightSidebar}
          onToggleBottomPanel={toggleBottomPanel}
          onToggleZenMode={toggleZenMode}
          onApplyPreset={applyPreset}
          leftSidebarVisible={layout.leftSidebarVisible}
          rightSidebarVisible={layout.rightSidebarVisible && hasAnyTabs && !hideExtraPanels}
          bottomPanelVisible={layout.bottomPanelVisible && !hideExtraPanels}
          zenMode={layout.zenMode}
        />
      </header>

      <div className="flex-1 flex overflow-hidden">
        <ResizablePanelGroup direction="horizontal" autoSaveId="r-shell-main-layout">
          {/* Left Sidebar - Connection Manager */}
          {layout.leftSidebarVisible && (
            <>
              <ResizablePanel
                id="left-sidebar"
                order={1}
                defaultSize={layout.leftSidebarSize}
                minSize={12}
                maxSize={30}
                onResize={(size) => setLeftSidebarSize(size)}
              >
                <nav aria-label={t('app.connectionsNavigation')} className="h-full">
                  <ConnectionManager
                    onConnectionSelect={handleConnectionSelect}
                    onConnectionConnect={handleConnectionConnect}
                    selectedConnectionId={selectedConnection?.id || null}
                    activeConnections={activeConnectionIds}
                    refreshTrigger={connectionSaveTrigger}
                    onNewConnection={handleNewTab}
                    onEditConnection={handleEditConnection}
                    recentConnections={recentConnections}
                    onQuickConnect={handleQuickConnect}
                  />
                </nav>
              </ResizablePanel>

              <ResizableHandle aria-label={t('app.a11y.resizeConnectionsSidebar')} />
            </>
          )}

          {/* Main Content - Grid Renderer replaces ConnectionTabs + single terminal */}
          <ResizablePanel
            id="main-content"
            order={2}
            defaultSize={100 - (layout.leftSidebarVisible ? layout.leftSidebarSize : 0) - ((layout.rightSidebarVisible && hasAnyTabs && !hideExtraPanels) ? layout.rightSidebarSize : 0)}
            minSize={30}
          >
            <main
              id="main-workspace"
              ref={mainContentRef}
              tabIndex={-1}
              className="h-full flex flex-col outline-none"
            >
              {showWelcomeInMainArea ? (
                <WelcomeScreen
                  onNewConnection={handleNewTab}
                  onOpenSettings={handleOpenSettings}
                />
              ) : (
                <ResizablePanelGroup direction="vertical" className="flex-1">
                  {/* Terminal Grid Panel */}
                  <ResizablePanel id="terminal-grid" order={1} defaultSize={layout.bottomPanelVisible ? 70 : 100} minSize={30}>
<TerminalCallbacksProvider value={{
                      onDuplicateTab: handleDuplicateTab,
                      onNewTab: handleNewTab,
                      onReconnectTab: handleReconnect,
                      onCloseTab: handleTabClose,
                      onCloseTabs: closeMultipleTabs,
                      closeTabShortcut: keyboardShortcutSettings.closeTab,
                      onWorkingDirectoryChange: handleWorkingDirectoryChange,
                      onCloseAllTabs: handleCloseAllTabs,
                    }}>
                      <ErrorBoundary label={t('app.terminal')}>
                        <GridRenderer node={state.gridLayout} path={[]} />
                      </ErrorBoundary>
                    </TerminalCallbacksProvider>
                  </ResizablePanel>

                  {layout.bottomPanelVisible && !hideExtraPanels && activeConnection && (
                    <>
                      <ResizableHandle aria-label={t('app.a11y.resizeFileBrowserPanel')} />

                      {/* File Browser Panel - uses activeConnection from context */}
                      <ResizablePanel
                        id="file-browser"
                        order={2}
                        defaultSize={layout.bottomPanelSize}
                        minSize={20}
                        maxSize={50}
                        onResize={(size) => setBottomPanelSize(size)}
                      >
                        <ErrorBoundary label={t('app.fileBrowser')}>
                          <IntegratedFileBrowser
                          connectionId={activeConnection.connectionId}
                          host={activeConnection.host}
                          isConnected={activeConnection.status === 'connected'}
                          terminalWorkingDirectory={terminalWorkingDirectories[activeConnection.connectionId]}
                          onClose={() => {}}
                          onOpenInLogMonitor={handleOpenInLogMonitor}
                          onOpenInEditor={handleOpenInEditor}
                        />
                        </ErrorBoundary>
                      </ResizablePanel>
                    </>
                  )}
                </ResizablePanelGroup>
              )}
            </main>
          </ResizablePanel>

          {layout.rightSidebarVisible && hasAnyTabs && !hideExtraPanels && (
            <>
              <ResizableHandle aria-label={t('app.a11y.resizeMonitorSidebar')} />

              {/* Right Sidebar - Monitor/Logs using activeConnection from context */}
              <ResizablePanel
                id="right-sidebar"
                order={3}
                defaultSize={layout.rightSidebarSize}
                minSize={15}
                maxSize={30}
                onResize={(size) => setRightSidebarSize(size)}
              >
                <aside aria-label={t('app.monitorAndLogs')} className="h-full">
                  <Tabs value={rightSidebar.active} onValueChange={rightSidebar.select} className="h-full flex flex-col">
                    <TabsList className="inline-flex w-auto mx-1 mt-2">
                      <TabsTrigger value="monitor" className="text-xs px-2">{t('app.monitor')}</TabsTrigger>
                      <TabsTrigger value="logs" className="text-xs px-2">{t('app.logs')}</TabsTrigger>
                    </TabsList>

                    <div className="flex-1 mt-0 overflow-hidden relative">
                      <TabsContent value="monitor" forceMount className="absolute inset-0 mt-0 data-[state=inactive]:hidden">
                        <div className="h-full overflow-hidden px-1 py-2">
                          {activeConnection && rightSidebar.mounted.has('monitor') ? (
                            <ErrorBoundary label={t('app.systemMonitor')}>
                              <SystemMonitor
                                connectionId={activeConnection.connectionId}
                                active={rightSidebar.active === 'monitor'}
                              />
                            </ErrorBoundary>
                          ) : null}
                        </div>
                      </TabsContent>

                      <TabsContent value="logs" forceMount className="absolute inset-0 mt-0 data-[state=inactive]:hidden">
                        {activeConnection && rightSidebar.mounted.has('logs') ? (
                          <ErrorBoundary label={t('app.logMonitor')}>
                            <LogMonitor
                              connectionId={activeConnection.connectionId}
                              externalLogPath={externalLog?.connectionId === activeConnection.connectionId ? externalLog.path : undefined}
                              externalLogPathKey={externalLogPathKey}
                              active={rightSidebar.active === 'logs'}
                              connectionStatus={activeConnection.status}
                            />
                          </ErrorBoundary>
                        ) : null}
                      </TabsContent>
                    </div>
                  </Tabs>
                </aside>
              </ResizablePanel>
            </>
          )}
        </ResizablePanelGroup>
      </div>

      {showStatusBar ? (
        <footer>
          <StatusBar activeConnection={statusBarConnection} />
        </footer>
      ) : null}

      {/* Modals */}
      <ConnectionDialog
        open={connectionDialogOpen}
        onOpenChange={(open) => {
          setConnectionDialogOpen(open);
          if (!open) {
            setConnectionInitialFolder(undefined);
            setEditingConnection(null);
            setConnectionSaveTrigger(t => t + 1);
          }
        }}
        onConnect={handleConnectionDialogConnect}
        onSave={handleSaveConnection}
        editingConnection={editingConnection}
        initialFolder={connectionInitialFolder}
      />

      <SettingsModal
        open={settingsModalOpen}
        onOpenChange={setSettingsModalOpen}
        onAppearanceChange={() => {
          // Appearance changes are handled by individual PtyTerminal instances
          // via their own settings listeners in TerminalGroupView
        }}
        onCheckForUpdates={() => setUpdateCheckSignal((current) => current + 1)}
      />

      <Toaster richColors position="top-right" />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary label="R-Shell">
      <LayoutProvider>
        <TerminalGroupProvider>
          <AppContent />
        </TerminalGroupProvider>
      </LayoutProvider>
    </ErrorBoundary>
  );
}
