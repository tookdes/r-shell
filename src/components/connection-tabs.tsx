import React from 'react';
import { useTranslation } from 'react-i18next';
import { X, Plus, XCircle, ArrowRight, ArrowLeft, Copy, RefreshCw } from 'lucide-react';
import { IconButton } from './ui/icon-button';
import {
  Tabs,
  TabBarList,
  TabBarItem,
  TabBarTrigger,
  TabBarCloseButton,
} from './ui/tabs';
import {
  ActionMenu,
  ActionMenuContextArea,
  ActionMenuItem,
  ActionMenuSeparator,
  ActionMenuShortcut,
  ActionMenuTriggerButton,
} from './ui/action-menu';
import { DEFAULT_APP_KEYBOARD_SHORTCUTS, formatKeyboardShortcut } from '@/lib/keyboard-shortcuts';

interface ConnectionTab {
  id: string;
  name: string;
  protocol?: string;
  isActive: boolean;
  connectionStatus?: 'connected' | 'connecting' | 'disconnected';
}

interface ConnectionTabsProps {
  tabs: ConnectionTab[];
  onTabSelect: (tabId: string) => void;
  onTabClose: (tabId: string) => void;
  onNewTab: () => void;
  onDuplicateTab?: (tabId: string) => void;
  onReconnect?: (tabId: string) => void;
  onCloseAll?: () => void;
  onCloseOthers?: (tabId: string) => void;
  onCloseToRight?: (tabId: string) => void;
  onCloseToLeft?: (tabId: string) => void;
}

export function ConnectionTabs({
  tabs,
  onTabSelect,
  onTabClose,
  onNewTab,
  onDuplicateTab,
  onReconnect,
  onCloseAll,
  onCloseOthers,
  onCloseToRight,
  onCloseToLeft
}: ConnectionTabsProps) {
  const { t } = useTranslation();
  const duplicateTabShortcut = formatKeyboardShortcut(
    'Ctrl+D',
    navigator.platform.toUpperCase().includes('MAC'),
  );
  const closeTabShortcut = formatKeyboardShortcut(
    DEFAULT_APP_KEYBOARD_SHORTCUTS.closeSession,
    navigator.platform.toUpperCase().includes('MAC'),
  );
  const activeTabId = tabs.find((tab) => tab.isActive)?.id ?? tabs[0]?.id ?? '';

  return (
    <div className="bg-muted border-b border-border flex items-center">
      <Tabs value={activeTabId} onValueChange={onTabSelect} className="min-w-0">
        <TabBarList aria-label={t('connectionTabs.tabList')}>
          {tabs.map((tab, index) => {
            const tabMenuContent = (
              <>
                {/* Show Reconnect option when disconnected */}
                {onReconnect && (
                  <>
                    <ActionMenuItem onClick={() => onReconnect(tab.id)}>
                      <RefreshCw className="mr-2 h-4 w-4" />
                      {t('connectionTabs.reconnect')}
                    </ActionMenuItem>
                    <ActionMenuSeparator />
                  </>
                )}
                {onDuplicateTab && (
                  <>
                    <ActionMenuItem onClick={() => onDuplicateTab(tab.id)}>
                      <Copy className="mr-2 h-4 w-4" />
                      {t('connectionTabs.duplicateTab')}
                      <ActionMenuShortcut>{duplicateTabShortcut}</ActionMenuShortcut>
                    </ActionMenuItem>
                    <ActionMenuSeparator />
                  </>
                )}
                <ActionMenuItem onClick={() => onTabClose(tab.id)}>
                  <X className="mr-2 h-4 w-4" />
                  {t('connectionTabs.closeTab')}
                  <ActionMenuShortcut>{closeTabShortcut}</ActionMenuShortcut>
                </ActionMenuItem>
                {onCloseOthers && tabs.length > 1 && (
                  <ActionMenuItem onClick={() => onCloseOthers(tab.id)}>
                    <XCircle className="mr-2 h-4 w-4" />
                    {t('connectionTabs.closeOtherTabs')}
                  </ActionMenuItem>
                )}
                <ActionMenuSeparator />
                {onCloseToLeft && index > 0 && (
                  <ActionMenuItem onClick={() => onCloseToLeft(tab.id)}>
                    <ArrowLeft className="mr-2 h-4 w-4" />
                    {t('connectionTabs.closeTabsToLeft')}
                  </ActionMenuItem>
                )}
                {onCloseToRight && index < tabs.length - 1 && (
                  <ActionMenuItem onClick={() => onCloseToRight(tab.id)}>
                    <ArrowRight className="mr-2 h-4 w-4" />
                    {t('connectionTabs.closeTabsToRight')}
                  </ActionMenuItem>
                )}
                {onCloseAll && tabs.length > 0 && (
                  <>
                    <ActionMenuSeparator />
                    <ActionMenuItem onClick={onCloseAll}>
                      <XCircle className="mr-2 h-4 w-4" />
                      {t('connectionTabs.closeAllTabs')}
                    </ActionMenuItem>
                  </>
                )}
              </>
            );

            return (
              <ActionMenu key={tab.id} menuContent={tabMenuContent}>
                <ActionMenuContextArea>
                  <TabBarItem
                    className={tab.isActive ? 'bg-background' : 'hover:bg-background/50'}
                  >
                    <TabBarTrigger value={tab.id}>
                      <div className={`w-2 h-2 shrink-0 rounded-full ${
                        tab.connectionStatus === 'connected' ? 'bg-green-500' :
                        tab.connectionStatus === 'connecting' ? 'bg-yellow-500 animate-pulse' :
                        tab.connectionStatus === 'disconnected' ? 'bg-red-500' :
                        tab.protocol === 'SSH' ? 'bg-green-500' :
                        tab.protocol === 'PowerShell' ? 'bg-blue-500' :
                        'bg-gray-500'
                      }`} />
                      <span className="truncate">{tab.name}</span>
                    </TabBarTrigger>

                    <ActionMenuTriggerButton
                      aria-label={t('connectionTabs.actionsForTab', { name: tab.name })}
                      className="mr-0.5"
                    />

                    <TabBarCloseButton
                      aria-label={t('connectionTabs.closeTabNamed', { name: tab.name })}
                      onClick={() => onTabClose(tab.id)}
                    >
                      <X className="w-3 h-3" />
                    </TabBarCloseButton>
                  </TabBarItem>
                </ActionMenuContextArea>
              </ActionMenu>
            );
          })}
        </TabBarList>
      </Tabs>

      <IconButton
        type="button"
        variant="ghost"
        size="sm"
        className="p-2 h-8 w-8"
        aria-label={t('connectionTabs.newTab')}
        onClick={onNewTab}
      >
        <Plus className="w-4 h-4" />
      </IconButton>
    </div>
  );
}