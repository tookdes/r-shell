import React, { useState, useCallback, useLayoutEffect, useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { X, Plus, Copy, RefreshCw, ArrowLeft, ArrowRight, XCircle, ArrowUp, ArrowDown, MoveRight, FolderSync, Terminal, Monitor, FileCode } from 'lucide-react';
import type { TerminalTab, SplitDirection } from '../../lib/terminal-group-types';
import { getTabDisplayName } from '../../lib/terminal-group-utils';
import { useTerminalGroups } from '../../lib/terminal-group-context';
import { useTerminalCallbacks } from '../../lib/terminal-callbacks-context';
import { IconButton } from "../ui/icon-button";
import { cn, FOCUS_VISIBLE_RING_CLASS } from '../ui/utils';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuSubContent,
} from '../ui/context-menu';
import { DEFAULT_APP_KEYBOARD_SHORTCUTS, formatKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { announce } from '@/lib/live-announcer';

// ── Module-level drag state (shared across all GroupTabBar instances) ──

interface ActiveDrag {
  tabId: string;
  sourceGroupId: string;
  tabName: string;
}

let activeDrag: ActiveDrag | null = null;
const dragListeners = new Set<() => void>();

function notifyDragChange() {
  for (const fn of dragListeners) fn();
}

/** Registry of drop-target tab bar containers, keyed by groupId */
const dropTargetRegistry = new Map<string, HTMLElement>();

function findDropTargetAt(x: number, y: number): { groupId: string; element: HTMLElement } | null {
  const elements = document.elementsFromPoint(x, y);
  for (const el of elements) {
    if (el.hasAttribute('data-tab-bar-group')) {
      const gid = el.getAttribute('data-tab-bar-group');
      if (gid) return { groupId: gid, element: el as HTMLElement };
    }
  }
  return null;
}

function calcInsertionIndex(container: HTMLElement, clientX: number): number {
  const tabElements = Array.from(container.querySelectorAll('[data-tab-id]'));
  for (let i = 0; i < tabElements.length; i++) {
    const rect = tabElements[i].getBoundingClientRect();
    if (clientX < rect.left + rect.width / 2) return i;
  }
  return tabElements.length;
}

// ── Component ──

interface GroupTabBarProps {
  groupId: string;
  tabs: TerminalTab[];
  activeTabId: string | null;
  onNewTab?: () => void;
  onDuplicateTab?: (tabId: string) => void;
  onReconnect?: (tabId: string) => void;
  /** Backend-aware close: disconnects SFTP/FTP sessions before removing the tab. */
  onCloseTab?: (tabId: string) => void | Promise<void>;
  /** Backend-aware close-all: disconnects SFTP/FTP sessions before emptying the group. */
  onCloseAllTabs?: (groupId: string) => void | Promise<void>;
  closeTabShortcut?: string;
}

export function GroupTabBar({
  groupId,
  tabs,
  activeTabId,
  onNewTab,
  onDuplicateTab,
  onReconnect,
  onCloseTab,
  onCloseAllTabs,
  closeTabShortcut,
}: GroupTabBarProps) {
  const { t } = useTranslation();
  const duplicateTabShortcut = formatKeyboardShortcut(
    'Ctrl+D',
    navigator.platform.toUpperCase().includes('MAC'),
  );
  const formattedCloseTabShortcut = formatKeyboardShortcut(
    closeTabShortcut ?? DEFAULT_APP_KEYBOARD_SHORTCUTS.closeSession,
    navigator.platform.toUpperCase().includes('MAC'),
  );
  const formattedMoveTabLeftShortcut = formatKeyboardShortcut(
    DEFAULT_APP_KEYBOARD_SHORTCUTS.moveTabLeft,
    navigator.platform.toUpperCase().includes('MAC'),
  );
  const formattedMoveTabRightShortcut = formatKeyboardShortcut(
    DEFAULT_APP_KEYBOARD_SHORTCUTS.moveTabRight,
    navigator.platform.toUpperCase().includes('MAC'),
  );
  const { dispatch } = useTerminalGroups();
  const { onCloseTabs } = useTerminalCallbacks();
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [dragGhost, setDragGhost] = useState<{ x: number; y: number; name: string } | null>(null);
  const tabBarRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef<number | null>(null);

  // Register this tab bar container as a drop target
  useEffect(() => {
    const el = tabBarRef.current;
    if (el) {
      dropTargetRegistry.set(groupId, el);
      return () => { dropTargetRegistry.delete(groupId); };
    }
  }, [groupId]);

  // Listen for module-level drag state changes to update visual feedback
  useEffect(() => {
    const handler = () => {
      if (!activeDrag) {
        setDropIndex(null);
        setIsDragOver(false);
        setDragGhost(null);
        if (autoScrollRef.current !== null) {
          cancelAnimationFrame(autoScrollRef.current);
          autoScrollRef.current = null;
        }
      }
    };
    dragListeners.add(handler);
    return () => { dragListeners.delete(handler); };
  }, []);

  // ── Pointer-based custom drag ──

  // FLIP animation smooths reorder/close commits instead of jumping tabs.
  const tabOrderRef = useRef<{ order: string; lefts: Map<string, number> } | null>(null);
  useLayoutEffect(() => {
    const container = tabBarRef.current;
    if (!container) return;
    const lefts = new Map<string, number>();
    for (const node of container.querySelectorAll<HTMLElement>('[data-tab-id]')) {
      lefts.set(node.dataset.tabId ?? '', node.getBoundingClientRect().left);
    }
    const order = tabs.map((tab) => tab.id).join('\u0000');
    const prev = tabOrderRef.current;
    tabOrderRef.current = { order, lefts };
    if (!prev || prev.order === order) return;
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    for (const node of container.querySelectorAll<HTMLElement>('[data-tab-id]')) {
      const id = node.dataset.tabId ?? '';
      const prevLeft = prev.lefts.get(id);
      const nextLeft = lefts.get(id);
      if (prevLeft === undefined || nextLeft === undefined) continue;
      const delta = prevLeft - nextLeft;
      if (Math.abs(delta) < 1) continue;
      node.style.transform = `translateX(${delta}px)`;
      node.style.transition = 'none';
      void node.offsetWidth;
      node.style.transition = 'transform 150ms ease';
      node.style.transform = '';
    }
  }, [tabs]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent, tabId: string, tabName: string) => {
      if (e.button !== 0) return; // left click only
      e.preventDefault(); // prevent native drag ghost + text selection

      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* jsdom / old WebKit */ }
      const pointerId = e.pointerId;
      const startX = e.clientX;
      const startY = e.clientY;
      let dragging = false;
      const DRAG_THRESHOLD = 5;

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (ev.buttons === 0) { onUp(ev); return; }
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;

        if (!dragging) {
          if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
          dragging = true;
          activeDrag = { tabId, sourceGroupId: groupId, tabName };
          document.body.style.userSelect = 'none';
          notifyDragChange();
        }

        // Update ghost position
        setDragGhost({ x: ev.clientX, y: ev.clientY, name: tabName });

        // Hit-test drop targets
        const target = findDropTargetAt(ev.clientX, ev.clientY);
        if (target) {
          const idx = calcInsertionIndex(target.element, ev.clientX);
          if (target.groupId === groupId) {
            setIsDragOver(true);
            setDropIndex(idx);
          } else {
            // Different group — clear our indicator, the target group will show its own
            setIsDragOver(false);
            setDropIndex(null);
          }

          // Auto-scroll the target tab bar near edges
          const rect = target.element.getBoundingClientRect();
          const EDGE_THRESHOLD = 50;
          const SCROLL_SPEED = 8;

          if (autoScrollRef.current !== null) {
            cancelAnimationFrame(autoScrollRef.current);
            autoScrollRef.current = null;
          }
          if (ev.clientX < rect.left + EDGE_THRESHOLD) {
            autoScrollRef.current = requestAnimationFrame(() => {
              target.element.scrollLeft -= SCROLL_SPEED;
            });
          } else if (ev.clientX > rect.right - EDGE_THRESHOLD) {
            autoScrollRef.current = requestAnimationFrame(() => {
              target.element.scrollLeft += SCROLL_SPEED;
            });
          }
        } else {
          setIsDragOver(false);
          setDropIndex(null);
        }
      };

      const onUp = (ev: PointerEvent | FocusEvent) => {
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        document.removeEventListener('pointercancel', onUp);
        window.removeEventListener('blur', onUp);
        document.body.style.userSelect = '';

        if (autoScrollRef.current !== null) {
          cancelAnimationFrame(autoScrollRef.current);
          autoScrollRef.current = null;
        }

        if (!dragging || !activeDrag) {
          activeDrag = null;
          notifyDragChange();
          return;
        }

        // Calculate drop target (only available for pointer events, not blur)
        const clientX = 'clientX' in ev ? ev.clientX : 0;
        const clientY = 'clientY' in ev ? ev.clientY : 0;
        const dropTarget = (clientX || clientY) ? findDropTargetAt(clientX, clientY) : null;
        if (dropTarget) {
          const targetIndex = calcInsertionIndex(dropTarget.element, clientX);
          const { tabId: dragTabId, sourceGroupId, tabName: dragTabName } = activeDrag;

          if (sourceGroupId === dropTarget.groupId) {
            // Same group — reorder
            // Find fromIndex from the current state (accessed via closure tabs prop)
            const fromIndex = tabs.findIndex((t) => t.id === dragTabId);
            if (fromIndex !== -1) {
              const adjustedTarget = targetIndex > fromIndex ? targetIndex - 1 : targetIndex;
              if (adjustedTarget !== fromIndex) {
                dispatch({ type: 'REORDER_TAB', groupId: sourceGroupId, fromIndex, toIndex: adjustedTarget });
                announce(`${dragTabName} moved to position ${adjustedTarget + 1} of ${tabs.length}`);
              }
            }
          } else {
            // Cross-group — move tab
            dispatch({
              type: 'MOVE_TAB',
              sourceGroupId,
              targetGroupId: dropTarget.groupId,
              tabId: dragTabId,
              targetIndex,
            });
            announce(`${dragTabName} moved to another split group`);
          }
        }

        activeDrag = null;
        notifyDragChange();
      };

      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
      document.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
    },
    [groupId, tabs, dispatch],
  );

  // Suppress native dragstart in case browser tries to initiate HTML5 DnD
  const handleNativeDragStart = useCallback((e: React.DragEvent) => {
    e.preventDefault();
  }, []);

  const handleTabClose = useCallback(
    (tabId: string) => {
      if (onCloseTab) {
        void onCloseTab(tabId);
        return;
      }
      dispatch({ type: 'REMOVE_TAB', groupId, tabId });
    },
    [dispatch, groupId, onCloseTab],
  );

  const handleCloseAllTabs = useCallback(() => {
    if (onCloseAllTabs) {
      void onCloseAllTabs(groupId);
    } else {
      dispatch({ type: 'CLOSE_ALL_TABS', groupId });
    }
  }, [onCloseAllTabs, dispatch, groupId]);

  const handleTabSelect = useCallback(
    (tabId: string) => {
      dispatch({ type: 'ACTIVATE_TAB', groupId, tabId });
    },
    [dispatch, groupId],
  );

  const handleMoveToNewGroup = useCallback(
    (tabId: string, direction: SplitDirection) => {
      dispatch({ type: 'MOVE_TAB_TO_NEW_GROUP', groupId, tabId, direction });
    },
    [dispatch, groupId],
  );

  return (
    <>
      <div className="bg-muted border-b border-border flex items-center">
        <div
          ref={tabBarRef}
          data-tab-bar-group={groupId}
          className={`flex items-center overflow-x-auto relative flex-1 transition-colors ${
            isDragOver ? 'bg-primary/10 ring-2 ring-primary/40 ring-inset' : ''
          }`}
        >
          {tabs.map((tab, index) => {
            const statusLabel =
              tab.connectionStatus === 'connected'
                ? t('statusBar.connected')
                : tab.connectionStatus === 'connecting'
                  ? t('statusBar.connecting')
                  : t('statusBar.disconnected');
            return (
            <React.Fragment key={tab.id}>
              {/* Insertion indicator line */}
              {dropIndex === index && (
                <div className="w-0.5 h-6 bg-primary shrink-0" />
              )}
              <ContextMenu>
                <ContextMenuTrigger asChild>
                  <div
                    data-tab-id={tab.id}
                    tabIndex={0}
                    className={cn(
                      'flex items-center gap-2 px-3 py-2 border-r border-border cursor-pointer group min-w-0 select-none',
                      FOCUS_VISIBLE_RING_CLASS,
                      'focus-visible:ring-inset',
                      tab.id === activeTabId ? 'bg-background' : 'hover:bg-background/50',
                      activeDrag?.tabId === tab.id ? 'opacity-40' : '',
                    )}
                    onPointerDown={(e) => handlePointerDown(e, tab.id, tab.name)}
                    onDragStart={handleNativeDragStart}
                    draggable={false}
                    onClick={() => handleTabSelect(tab.id)}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        handleTabSelect(tab.id);
                      }
                    }}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {tab.tabType === 'file-browser' ? (
                        <FolderSync className="h-3.5 w-3.5 shrink-0 text-yellow-500" />
                      ) : tab.tabType === 'desktop' ? (
                        <Monitor className="h-3.5 w-3.5 shrink-0 text-blue-500" />
                      ) : tab.tabType === 'editor' ? (
                        <FileCode className="h-3.5 w-3.5 shrink-0 text-green-500" />
                      ) : (
                        <Terminal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <div className="relative h-2 w-2 shrink-0">
                        <div
                          aria-hidden="true"
                          title={statusLabel}
                          className={`h-2 w-2 rounded-full ${
                            tab.connectionStatus === 'connected'
                              ? 'bg-green-500'
                              : tab.connectionStatus === 'connecting'
                                ? 'bg-yellow-500 animate-pulse'
                                : 'bg-red-500'
                          }`}
                        />
                        <span className="sr-only">{statusLabel}</span>
                        {tab.hasUnreadOutput && (
                          <span
                            data-testid={`tab-unread-output-${tab.id}`}
                            role="img"
                            aria-label={t('terminal.unreadOutput')}
                            className="absolute -right-1.5 -top-1.5 h-2 w-2 rounded-full bg-sky-500 ring-2 ring-background animate-pulse"
                          />
                        )}
                      </div>
                      <span className="text-sm truncate">{getTabDisplayName(tab, tabs)}</span>
                    </div>

                    <IconButton
                      variant="ghost"
                      size="sm"
                      aria-label={t('terminal.closeTab', { name: tab.name })}
                      className="p-0 h-6 w-6 opacity-0 group-hover:opacity-100"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleTabClose(tab.id);
                      }}
                    >
                      <X className="w-3 h-3" />
                    </IconButton>
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent>
                  {/* Reconnect when disconnected */}
                  {onReconnect && (
                    <>
                      <ContextMenuItem onClick={() => onReconnect(tab.id)}>
                        <RefreshCw className="mr-2 h-4 w-4" />
                        {t('contextMenu.reconnect')}
                      </ContextMenuItem>
                      <ContextMenuSeparator />
                    </>
                  )}
                  {/* Duplicate */}
                  {onDuplicateTab && (
                    <>
                      <ContextMenuItem onClick={() => onDuplicateTab(tab.id)}>
                        <Copy className="mr-2 h-4 w-4" />
                        {t('contextMenu.duplicateTab')}
                        <ContextMenuShortcut>{duplicateTabShortcut}</ContextMenuShortcut>
                      </ContextMenuItem>
                      <ContextMenuSeparator />
                    </>
                  )}
                  {/* Reorder within the current group */}
                  {index > 0 && (
                    <ContextMenuItem onClick={() => { dispatch({ type: 'REORDER_TAB', groupId, fromIndex: index, toIndex: index - 1 }); announce(`${tab.name} moved to position ${index} of ${tabs.length}`); }}>
                      <ArrowLeft className="mr-2 h-4 w-4" />
                      {t('contextMenu.moveTabLeft')}
                      <ContextMenuShortcut>{formattedMoveTabLeftShortcut}</ContextMenuShortcut>
                    </ContextMenuItem>
                  )}
                  {index < tabs.length - 1 && (
                    <ContextMenuItem onClick={() => { dispatch({ type: 'REORDER_TAB', groupId, fromIndex: index, toIndex: index + 1 }); announce(`${tab.name} moved to position ${index + 2} of ${tabs.length}`); }}>
                      <ArrowRight className="mr-2 h-4 w-4" />
                      {t('contextMenu.moveTabRight')}
                      <ContextMenuShortcut>{formattedMoveTabRightShortcut}</ContextMenuShortcut>
                    </ContextMenuItem>
                  )}
                  {(index > 0 || index < tabs.length - 1) && <ContextMenuSeparator />}
                  {/* Close */}
                  <ContextMenuItem onClick={() => handleTabClose(tab.id)}>
                    <X className="mr-2 h-4 w-4" />
                    {t('contextMenu.closeTab')}
                    <ContextMenuShortcut>{formattedCloseTabShortcut}</ContextMenuShortcut>
                  </ContextMenuItem>
                  {/* Close Others */}
                  {tabs.length > 1 && (
                    <ContextMenuItem onClick={() => {
                      const ids = tabs.filter((item) => item.id !== tab.id).map((item) => item.id);
                      if (onCloseTabs) {
                        void onCloseTabs(ids);
                      } else {
                        dispatch({ type: 'CLOSE_OTHER_TABS', groupId, tabId: tab.id });
                      }
                    }}>
                      <XCircle className="mr-2 h-4 w-4" />
                      {t('contextMenu.closeOtherTabs')}
                    </ContextMenuItem>
                  )}
                  {/* Close to Right */}
                  {index < tabs.length - 1 && (
                    <ContextMenuItem onClick={() => {
                      const ids = tabs.slice(index + 1).map((item) => item.id);
                      if (onCloseTabs) {
                        void onCloseTabs(ids);
                      } else {
                        dispatch({ type: 'CLOSE_TABS_TO_RIGHT', groupId, tabId: tab.id });
                      }
                    }}>
                      <ArrowRight className="mr-2 h-4 w-4" />
                      {t('contextMenu.closeTabsToRight')}
                    </ContextMenuItem>
                  )}
                  {/* Close to Left */}
                  {index > 0 && (
                    <ContextMenuItem onClick={() => {
                      const ids = tabs.slice(0, index).map((item) => item.id);
                      if (onCloseTabs) {
                        void onCloseTabs(ids);
                      } else {
                        dispatch({ type: 'CLOSE_TABS_TO_LEFT', groupId, tabId: tab.id });
                      }
                    }}>
                      <ArrowLeft className="mr-2 h-4 w-4" />
                      {t('contextMenu.closeTabsToLeft')}
                    </ContextMenuItem>
                  )}
                  {/* Close All */}
                  {tabs.length > 0 && (
                    <ContextMenuItem onClick={handleCloseAllTabs}>
                      <XCircle className="mr-2 h-4 w-4" />
                      {t('contextMenu.closeAllTabs')}
                    </ContextMenuItem>
                  )}
                  <ContextMenuSeparator />
                  {/* Move to New Group submenu */}
                  <ContextMenuSub>
                    <ContextMenuSubTrigger>
                      <MoveRight className="mr-2 h-4 w-4" />
                      {t('contextMenu.moveTabToNewGroup')}
                    </ContextMenuSubTrigger>
                    <ContextMenuSubContent>
                      <ContextMenuItem onClick={() => handleMoveToNewGroup(tab.id, 'right')}>
                        <ArrowRight className="mr-2 h-4 w-4" />
                          {t('common.right')}
                      </ContextMenuItem>
                      <ContextMenuItem onClick={() => handleMoveToNewGroup(tab.id, 'left')}>
                        <ArrowLeft className="mr-2 h-4 w-4" />
                          {t('common.left')}
                      </ContextMenuItem>
                      <ContextMenuItem onClick={() => handleMoveToNewGroup(tab.id, 'down')}>
                        <ArrowDown className="mr-2 h-4 w-4" />
                          {t('common.down')}
                      </ContextMenuItem>
                      <ContextMenuItem onClick={() => handleMoveToNewGroup(tab.id, 'up')}>
                        <ArrowUp className="mr-2 h-4 w-4" />
                          {t('common.up')}
                      </ContextMenuItem>
                    </ContextMenuSubContent>
                  </ContextMenuSub>
                </ContextMenuContent>
              </ContextMenu>
            </React.Fragment>
            );
          })}
          {/* Insertion indicator at the end */}
          {dropIndex === tabs.length && (
            <div className="w-0.5 h-6 bg-primary shrink-0" />
          )}
        </div>

        {/* Add new tab button */}
        <IconButton
          variant="ghost"
          size="sm"
          className="p-2 h-8 w-8"
          aria-label={t('menuBar.newTab')}
          onClick={onNewTab}
        >
          <Plus className="w-4 h-4" />
        </IconButton>
      </div>

      {/* Floating drag ghost — rendered via portal-like fixed positioning */}
      {dragGhost && (
        <div
          className="fixed z-[9999] pointer-events-none px-3 py-1.5 bg-background border border-primary rounded-md shadow-lg text-sm flex items-center gap-2"
          style={{
            left: dragGhost.x + 12,
            top: dragGhost.y - 16,
            userSelect: 'none',
          }}
        >
          <Terminal className="h-3.5 w-3.5 text-muted-foreground" />
          <span className="truncate max-w-[200px]">{dragGhost.name}</span>
        </div>
      )}
    </>
  );
}
