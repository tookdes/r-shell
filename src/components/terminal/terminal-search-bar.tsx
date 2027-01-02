import React, { useState, useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { SearchAddon } from '@xterm/addon-search';
import { Input } from '@/components/ui/input';
import { IconButton } from '@/components/ui/icon-button';
import { LiveRegion } from '@/components/ui/live-region';
import { cn } from '@/components/ui/utils';

import { ChevronUp, ChevronDown, X, CaseSensitive, Regex } from 'lucide-react';

interface TerminalSearchBarProps {
  searchAddon: SearchAddon;
  visible: boolean;
  focusTrigger: number;
  onClose: () => void;
  onSearchStateChange?: (state: TerminalSearchState) => void;
}

export interface TerminalSearchState {
  query: string;
  caseSensitive: boolean;
  regex: boolean;
}

export function TerminalSearchBar({ searchAddon, visible, focusTrigger, onClose, onSearchStateChange }: TerminalSearchBarProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [_currentIndex, _setCurrentIndex] = useState(0);
  const [_totalMatches, _setTotalMatches] = useState(0);
  const [searchStatus, setSearchStatus] = useState<'idle' | 'found' | 'not-found'>('idle');
  const [liveMessage, setLiveMessage] = useState('');
  const inputRef = React.useRef<HTMLInputElement>(null);
  const statusRafRef = React.useRef<number | null>(null);

  useEffect(() => {
    onSearchStateChange?.({ query, caseSensitive, regex: useRegex });
  }, [caseSensitive, onSearchStateChange, query, useRegex]);

  // Focus input when search bar becomes visible or when focus trigger changes
  useEffect(() => {
    if (visible && inputRef.current && focusTrigger > 0) {
      // Use multiple techniques to ensure focus works:
      // 1. Immediate requestAnimationFrame for next paint
      // 2. Fallback setTimeout with longer delay for context menu
      const raf = requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
      
      const timer = setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 100);
      
      return () => {
        cancelAnimationFrame(raf);
        clearTimeout(timer);
      };
    }
  }, [visible, focusTrigger]);

  const cancelRepeat = useCallback(() => {
    if (statusRafRef.current !== null) {
      cancelAnimationFrame(statusRafRef.current);
      statusRafRef.current = null;
    }
  }, []);
  const resetSearchStatus = useCallback(() => {
    cancelRepeat();
    setSearchStatus('idle');
    setLiveMessage('');
  }, [cancelRepeat]);

  useEffect(() => cancelRepeat, [cancelRepeat]);

  const performSearch = useCallback((direction: 'next' | 'previous' = 'next') => {
    if (!query) return;

    const searchOptions = {
      caseSensitive,
      regex: useRegex,
    };

    const found = direction === 'next' 
      ? searchAddon.findNext(query, searchOptions)
      : searchAddon.findPrevious(query, searchOptions);

    // Note: xterm SearchAddon doesn't provide match count/index
    // This is a limitation of the addon. We can only show if match was found.
    const nextStatus = found ? 'found' : 'not-found';
    const nextMessage = found
      ? t('terminalSearchBar.matchFound')
      : t('terminalSearchBar.noMatchFound');

    setSearchStatus(nextStatus);
    cancelRepeat();
    if (nextMessage === liveMessage) {
      // Repeat after a committed empty message. Keep scheduling outside the
      // state updater, which React may re-run in StrictMode.
      setLiveMessage('');
      statusRafRef.current = requestAnimationFrame(() => {
        statusRafRef.current = null;
        setLiveMessage(nextMessage);
      });
    } else {
      setLiveMessage(nextMessage);
    }
  }, [query, caseSensitive, useRegex, searchAddon, t, liveMessage, cancelRepeat]);

  const handleSearch = useCallback((e: React.FormEvent) => {
    e.preventDefault();
    performSearch('next');
  }, [performSearch]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      onClose();
    } else if (e.key === 'Enter') {
      if (e.shiftKey) {
        performSearch('previous');
      } else {
        performSearch('next');
      }
      e.preventDefault();
    } else if (e.key === 'F3') {
      if (e.shiftKey) {
        performSearch('previous');
      } else {
        performSearch('next');
      }
      e.preventDefault();
    }
  }, [onClose, performSearch]);

  // Clear selection when closing
  useEffect(() => {
    if (!visible) {
      setQuery('');
      resetSearchStatus();
    }
  }, [visible, resetSearchStatus]);

  if (!visible) return null;

  return (
    <div
      role="presentation"
      data-search-bar
      className="absolute top-2 right-2 z-50 flex items-center gap-2 bg-background/95 backdrop-blur-sm border border-border rounded-md p-2 shadow-lg"
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <form onSubmit={handleSearch} className="flex items-center gap-2">
        <Input
          ref={inputRef}
          type="text"
          aria-label={t('terminalSearchBar.findInTerminal')}
          placeholder={t('terminalSearchBar.findInTerminal')}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            resetSearchStatus();
          }}
          onKeyDown={handleKeyDown}
          onFocus={(e) => e.target.select()}
          className="w-64 h-8"
        />

        <LiveRegion
          politeness="polite"
          className={cn(
            'text-xs whitespace-nowrap',
            searchStatus === 'not-found'
              ? 'text-destructive'
              : searchStatus === 'found'
                ? 'text-muted-foreground'
                : 'sr-only',
          )}
        >
          {liveMessage}
        </LiveRegion>
        
        <div className="flex items-center gap-1">
          <IconButton
            type="button"
            variant={caseSensitive ? "default" : "ghost"}
            size="icon"
            className="h-8 w-8"
            onClick={() => { resetSearchStatus(); setCaseSensitive(!caseSensitive); }}
            aria-label={t('terminalSearchBar.matchCase')}
            aria-pressed={caseSensitive}
            title={t('terminalSearchBar.matchCase')}
          >
            <CaseSensitive className="h-4 w-4" />
          </IconButton>
          
          <IconButton
            type="button"
            variant={useRegex ? "default" : "ghost"}
            size="icon"
            className="h-8 w-8"
            onClick={() => { resetSearchStatus(); setUseRegex(!useRegex); }}
            aria-label={t('terminalSearchBar.useRegex')}
            aria-pressed={useRegex}
            title={t('terminalSearchBar.useRegex')}
          >
            <Regex className="h-4 w-4" />
          </IconButton>
        </div>

        <div className="flex items-center gap-1 border-l border-border pl-2">
          <IconButton
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => performSearch('previous')}
            aria-label={t('terminalSearchBar.previousMatch')}
            title={t('terminalSearchBar.previousMatch')}
          >
            <ChevronUp className="h-4 w-4" />
          </IconButton>
          
          <IconButton
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => performSearch('next')}
            aria-label={t('terminalSearchBar.nextMatch')}
            title={t('terminalSearchBar.nextMatch')}
          >
            <ChevronDown className="h-4 w-4" />
          </IconButton>
        </div>

        <IconButton
          type="button"
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          onClick={onClose}
          aria-label={t('terminalSearchBar.close')}
          title={t('terminalSearchBar.close')}
        >
          <X className="h-4 w-4" />
        </IconButton>
      </form>
    </div>
  );
}
