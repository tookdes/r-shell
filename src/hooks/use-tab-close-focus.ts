import { useCallback, useEffect, useMemo, useRef } from 'react';
import type React from 'react';

export interface TabGroupFocusSnapshot {
  id: string;
  tabs: ReadonlyArray<{ id: string }>;
  activeTabId: string | null;
}

export type TabCloseFocusTarget =
  | { type: 'tab'; tabId: string }
  | { type: 'workspace' };

export interface PrepareTabCloseFocusOptions {
  /** Group ID owning the closing tab(s), if known. */
  groupId?: string;
  /** True when close was triggered from a tab's action/context menu. */
  fromActionMenu?: boolean;
  /** True when close was triggered via keyboard shortcut. */
  fromShortcut?: boolean;
}

interface PendingTabCloseFocus {
  origin: Element | null;
  closingTabIds: string[];
  target: TabCloseFocusTarget;
}

/**
 * Compute the deterministic focus target when one or more tabs are about to close:
 * 1. If the origin group has surviving tabs:
 *    - For bulk close where the group's activeTabId survives, keep focus on it.
 *    - Otherwise pick the next surviving sibling after the first closing tab.
 *    - Else pick the previous surviving sibling before the first closing tab.
 * 2. Else pick another group's surviving active tab (or its first surviving tab).
 * 3. Else fall back to `#main-workspace`.
 */
export function computeTabCloseFocusTarget(
  groups: Record<string, TabGroupFocusSnapshot>,
  closingTabIds: readonly string[],
  sourceGroupId?: string,
): TabCloseFocusTarget {
  const closingSet = new Set(closingTabIds);

  const originGroup =
    (sourceGroupId ? groups[sourceGroupId] : undefined) ??
    Object.values(groups).find((group) =>
      group.tabs.some((tab) => closingSet.has(tab.id)),
    );

  if (originGroup) {
    const survivingInGroup = originGroup.tabs.filter((tab) => !closingSet.has(tab.id));
    if (survivingInGroup.length > 0) {
      if (
        closingSet.size > 1 &&
        originGroup.activeTabId &&
        !closingSet.has(originGroup.activeTabId) &&
        survivingInGroup.some((tab) => tab.id === originGroup.activeTabId)
      ) {
        return { type: 'tab', tabId: originGroup.activeTabId };
      }

      const firstClosingIndex = originGroup.tabs.findIndex((tab) =>
        closingSet.has(tab.id),
      );
      if (firstClosingIndex !== -1) {
        for (let i = firstClosingIndex + 1; i < originGroup.tabs.length; i++) {
          const candidate = originGroup.tabs[i];
          if (!closingSet.has(candidate.id)) {
            return { type: 'tab', tabId: candidate.id };
          }
        }
        for (let i = firstClosingIndex - 1; i >= 0; i--) {
          const candidate = originGroup.tabs[i];
          if (!closingSet.has(candidate.id)) {
            return { type: 'tab', tabId: candidate.id };
          }
        }
      }

      return { type: 'tab', tabId: survivingInGroup[0].id };
    }
  }

  for (const group of Object.values(groups)) {
    if (originGroup && group.id === originGroup.id) continue;
    const surviving = group.tabs.filter((tab) => !closingSet.has(tab.id));
    if (surviving.length === 0) continue;
    if (group.activeTabId && surviving.some((tab) => tab.id === group.activeTabId)) {
      return { type: 'tab', tabId: group.activeTabId };
    }
    return { type: 'tab', tabId: surviving[0].id };
  }

  return { type: 'workspace' };
}

/**
 * Determine whether closing `closingTabIds` should restore keyboard focus.
 *
 * Focus preservation guardrail: only restore focus when `document.activeElement`
 * is inside a closing tab item, its action menu, or a closing terminal pane
 * (or when invoked via the close-tab keyboard shortcut outside unrelated inputs).
 * Never steal focus if a user closes an inactive tab with a mouse while typing
 * in a sidebar input.
 */
export function shouldRestoreFocusOnTabClose(
  closingTabIds: readonly string[],
  options?: PrepareTabCloseFocusOptions,
): boolean {
  if (closingTabIds.length === 0) return false;
  if (options?.fromActionMenu) return true;

  const active = document.activeElement;
  const closingSet = new Set(closingTabIds);

  if (!active || active === document.body || active === document.documentElement) {
    return Boolean(options?.fromShortcut);
  }

  if (active instanceof HTMLElement) {
    // Inside a closing tab item (trigger, action menu button, or close button)
    const tabItem = active.closest<HTMLElement>('[data-tab-id]');
    if (tabItem && closingSet.has(tabItem.getAttribute('data-tab-id') ?? '')) {
      return true;
    }

    // Inside a closing terminal pane
    for (const id of closingTabIds) {
      const panel = document.getElementById(`terminal-panel-${id}`);
      if (panel && panel.contains(active)) {
        return true;
      }
    }

    // Inside an open tab action/context menu
    if (active.closest('[role="menu"]')) {
      return true;
    }

    // Triggered via keyboard shortcut while focused inside the tab bar or main workspace
    if (options?.fromShortcut) {
      const tag = active.tagName;
      const isEditable =
        tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable;
      if (!isEditable || active.closest('.xterm')) {
        return true;
      }
    }
  }

  return false;
}

export interface UseTabCloseFocusOptions {
  groups: Record<string, TabGroupFocusSnapshot>;
  mainContentRef?: React.RefObject<HTMLElement | null>;
}

/**
 * Shared post-commit focus restoration hook for terminal tab close operations
 * (single close, bulk close, close all, and async disconnect teardowns).
 */
export function useTabCloseFocus({
  groups,
  mainContentRef,
}: UseTabCloseFocusOptions) {
  const pendingRef = useRef<PendingTabCloseFocus | null>(null);

  const liveTabIds = useMemo(() => {
    const ids = new Set<string>();
    for (const group of Object.values(groups)) {
      for (const tab of group.tabs) {
        ids.add(tab.id);
      }
    }
    return ids;
  }, [groups]);

  const prepareTabCloseFocus = useCallback(
    (closingTabIds: readonly string[], options?: PrepareTabCloseFocusOptions) => {
      if (closingTabIds.length === 0) return;
      if (!shouldRestoreFocusOnTabClose(closingTabIds, options)) return;

      const target = computeTabCloseFocusTarget(groups, closingTabIds, options?.groupId);
      pendingRef.current = {
        origin: document.activeElement,
        closingTabIds: [...closingTabIds],
        target,
      };
    },
    [groups],
  );

  useEffect(() => {
    const pending = pendingRef.current;
    if (!pending) return;

    // Wait until every closing tab has unmounted from state (handles async disconnect & bulk close).
    const allRemoved = pending.closingTabIds.every((id) => !liveTabIds.has(id));
    if (!allRemoved) return;

    pendingRef.current = null;
    // Disconnect is asynchronous. A new, still-mounted focus target belongs to
    // the user; only restore the old focus if it is still there or was lost.
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement &&
        active !== pending.origin && active.isConnected) return;

    if (pending.target.type === 'tab') {
      const targetEl = document.getElementById(`terminal-tab-${pending.target.tabId}`);
      if (targetEl) {
        targetEl.focus();
        return;
      }

      // Fallback: if the planned target also closed concurrently, pick any surviving tab trigger.
      for (const group of Object.values(groups)) {
        const fallbackId = group.activeTabId ?? group.tabs[0]?.id;
        if (!fallbackId) continue;
        const fallbackEl = document.getElementById(`terminal-tab-${fallbackId}`);
        if (fallbackEl) {
          fallbackEl.focus();
          return;
        }
      }
    }

    const workspaceEl =
      mainContentRef?.current ?? document.getElementById('main-workspace');
    workspaceEl?.focus();
  }, [liveTabIds, groups, mainContentRef]);

  return { prepareTabCloseFocus };
}
