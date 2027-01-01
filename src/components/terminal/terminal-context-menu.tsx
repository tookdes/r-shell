import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActionMenu,
  ActionMenuContextArea,
  ActionMenuItem,
  ActionMenuSeparator,
  ActionMenuShortcut,
  ActionMenuTriggerButton,
} from '@/components/ui/action-menu';
import {
  Copy,
  Clipboard,
  Search,
  Trash2,
  FileText,
  RefreshCw,
} from 'lucide-react';

interface TerminalContextMenuProps {
  children: React.ReactNode;
  onCopy: () => void;
  onPaste: () => void;
  onClear: () => void;
  onClearScrollback: () => void;
  onSearch: () => void;
  onFindNext?: () => void;
  onFindPrevious?: () => void;
  onSelectAll: () => void;
  onSaveToFile: () => void;
  onReconnect?: () => void;
  hasSelection: boolean;
  searchActive?: boolean;
}

// Detect platform for keyboard shortcuts (using modern userAgentData with fallback)
const isMac = typeof navigator !== 'undefined' && (
  // Modern API (Chromium-based browsers)
  (navigator as Navigator & { userAgentData?: { platform: string } }).userAgentData?.platform === 'macOS' ||
  // Fallback for other browsers
  navigator.platform?.toUpperCase().indexOf('MAC') >= 0 ||
  // Additional fallback using userAgent
  /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent)
);
const modKey = isMac ? '⌘' : 'Ctrl';

export function TerminalContextMenu({
  children,
  onCopy,
  onPaste,
  onClear,
  onClearScrollback,
  onSearch,
  onFindNext,
  onFindPrevious,
  onSelectAll,
  onSaveToFile,
  onReconnect,
  hasSelection,
  searchActive = false,
}: TerminalContextMenuProps) {
  const { t } = useTranslation();

  const menuContent = (
    <>
      <ActionMenuItem onClick={onCopy} disabled={!hasSelection}>
        <Copy className="mr-2 h-4 w-4" />
        <span>{t('contextMenu.copy')}</span>
        <ActionMenuShortcut>{modKey}+C</ActionMenuShortcut>
      </ActionMenuItem>
      <ActionMenuItem onClick={onPaste}>
        <Clipboard className="mr-2 h-4 w-4" />
        <span>{t('contextMenu.paste')}</span>
        <ActionMenuShortcut>{modKey}+V</ActionMenuShortcut>
      </ActionMenuItem>

      <ActionMenuSeparator />

      <ActionMenuItem onClick={onSearch}>
        <Search className="mr-2 h-4 w-4" />
        <span>{t('contextMenu.search')}</span>
        <ActionMenuShortcut>{modKey}+F</ActionMenuShortcut>
      </ActionMenuItem>

      {searchActive && onFindNext && (
        <ActionMenuItem onClick={onFindNext}>
          <Search className="mr-2 h-4 w-4" />
          <span>{t('contextMenu.findNext')}</span>
          <ActionMenuShortcut>F3</ActionMenuShortcut>
        </ActionMenuItem>
      )}

      {searchActive && onFindPrevious && (
        <ActionMenuItem onClick={onFindPrevious}>
          <Search className="mr-2 h-4 w-4" />
          <span>{t('contextMenu.findPrevious')}</span>
          <ActionMenuShortcut>⇧F3</ActionMenuShortcut>
        </ActionMenuItem>
      )}

      <ActionMenuSeparator />

      <ActionMenuItem onClick={onClear}>
        <Trash2 className="mr-2 h-4 w-4" />
        <span>{t('contextMenu.clearTerminal')}</span>
      </ActionMenuItem>
      <ActionMenuItem onClick={onClearScrollback}>
        <Trash2 className="mr-2 h-4 w-4" />
        <span>{t('contextMenu.clearScrollback')}</span>
      </ActionMenuItem>

      <ActionMenuSeparator />

      <ActionMenuItem onClick={onSelectAll}>
        <FileText className="mr-2 h-4 w-4" />
        <span>{t('contextMenu.selectAll')}</span>
        <ActionMenuShortcut>{modKey}+A</ActionMenuShortcut>
      </ActionMenuItem>
      <ActionMenuItem onClick={onSaveToFile}>
        <FileText className="mr-2 h-4 w-4" />
        <span>{t('contextMenu.saveOutputToFile')}</span>
      </ActionMenuItem>

      {onReconnect && (
        <>
          <ActionMenuSeparator />
          <ActionMenuItem onClick={onReconnect}>
            <RefreshCw className="mr-2 h-4 w-4" />
            <span>{t('contextMenu.reconnect')}</span>
          </ActionMenuItem>
        </>
      )}
    </>
  );

  const childElement = React.isValidElement(children) ? (
    children as React.ReactElement<{ onKeyDown?: React.KeyboardEventHandler<HTMLElement> }>
  ) : (
    <div className="h-full w-full">{children}</div>
  );

  return (
    <ActionMenu menuContent={menuContent} contentClassName="w-64">
      <div className="group relative h-full w-full">
        <ActionMenuContextArea>
          {childElement}
        </ActionMenuContextArea>
        <div
          data-terminal-actions=""
          className={`absolute right-2 z-20 ${searchActive ? 'top-14' : 'top-2'}`}
        >
          <ActionMenuTriggerButton
            aria-label={t('contextMenu.terminalActions')}
            title={t('contextMenu.terminalActions')}
            className="h-6 w-6 p-0 bg-background/85 backdrop-blur-sm border border-border/60 shadow-sm"
          />
        </div>
      </div>
    </ActionMenu>
  );
}
