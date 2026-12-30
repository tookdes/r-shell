import { useCallback } from 'react';
import { useTerminalGroups } from '../../lib/terminal-group-context';
import { useTerminalCallbacks } from '../../lib/terminal-callbacks-context';
import { GroupTabBar } from './group-tab-bar';
import { TerminalTabPortalHost } from './terminal-tab-portals';
import { WelcomeScreen } from '../welcome-screen';

interface TerminalGroupViewProps {
  groupId: string;
}

export function TerminalGroupView({ groupId }: TerminalGroupViewProps) {
  const { state, dispatch } = useTerminalGroups();
  const { onDuplicateTab, onNewTab, onReconnectTab, onCloseTab, onCloseAllTabs, closeTabShortcut } = useTerminalCallbacks();
  const group = state.groups[groupId];
  const isActive = state.activeGroupId === groupId;

  const handleMouseDown = useCallback(() => {
    if (!isActive) {
      dispatch({ type: 'ACTIVATE_GROUP', groupId });
    }
  }, [dispatch, groupId, isActive]);

  const handleReconnect = useCallback(
    (tabId: string) => {
      if (onReconnectTab) {
        // Full reconnect: re-establishes the backend SSH/SFTP/desktop session
        // before remounting the terminal (App.tsx dispatches RECONNECT_TAB on success).
        void onReconnectTab(tabId);
      } else {
        // Fallback: just remount the terminal component.
        dispatch({ type: 'RECONNECT_TAB', tabId });
      }
    },
    [dispatch, onReconnectTab],
  );

  if (!group) return null;

  const isLastGroup = Object.keys(state.groups).length === 1;
  const showWelcome = group.tabs.length === 0 && isLastGroup;

  // Do not paint a full box border: split ResizableHandles are the only
  // separators. A full border next to each handle produces 3 stacked lines.
  const containerClass = isActive
    ? 'h-full w-full flex flex-col bg-primary/5'
    : 'h-full w-full flex flex-col';

  return (
    <section
      data-group-id={groupId}
      data-testid={`terminal-group-view-${groupId}`}
      className={containerClass}
      onMouseDownCapture={handleMouseDown}
      onFocusCapture={handleMouseDown}
      aria-label={`Terminal group ${groupId}`}
    >
      <GroupTabBar
        groupId={groupId}
        tabs={group.tabs}
        activeTabId={group.activeTabId}
        onReconnect={handleReconnect}
        onDuplicateTab={onDuplicateTab}
        onNewTab={onNewTab}
        onCloseTab={onCloseTab}
        onCloseAllTabs={onCloseAllTabs}
        closeTabShortcut={closeTabShortcut}
      />
      <div className="flex-1 relative overflow-hidden">
        {showWelcome ? (
          <WelcomeScreen onNewConnection={() => {}} onOpenSettings={() => {}} />
        ) : (
          group.tabs.map((tab) => (
            <TerminalTabPortalHost
              key={tab.id}
              tabId={tab.id}
              isActive={tab.id === group.activeTabId}
            />
          ))
        )}
      </div>
    </section>
  );
}
