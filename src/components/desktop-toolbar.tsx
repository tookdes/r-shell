import React, { useState, useEffect, useRef, useCallback, useImperativeHandle } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from './ui/button';
import { IconButton } from './ui/icon-button';
import { Maximize2, Minimize2, Monitor, Power, RectangleHorizontal } from 'lucide-react';
import { isFocusEscapeKey } from '@/lib/focus-escape';

export interface DesktopToolbarHandle {
  /** Reveals the toolbar, pauses auto-hide, and moves keyboard focus to its first button. */
  revealAndFocus: () => boolean;
}

interface DesktopToolbarProps {
  protocol: string;
  scalingMode: 'fit' | 'native';
  isFullScreen: boolean;
  onToggleScalingMode: () => void;
  onSendCtrlAltDel: () => void;
  onToggleFullScreen: () => void;
  onDisconnect: () => void;
  /** Called when Escape dismisses the toolbar so the parent viewport can reclaim focus. */
  onDismiss?: () => void;
  /** Called when F6 / Shift+F6 is pressed while focus is inside the toolbar. */
  onFocusEscape?: (reverse: boolean) => void;
}

export const DesktopToolbar = React.forwardRef<DesktopToolbarHandle, DesktopToolbarProps>(
  function DesktopToolbar(
    {
      protocol,
      scalingMode,
      isFullScreen,
      onToggleScalingMode,
      onSendCtrlAltDel,
      onToggleFullScreen,
      onDisconnect,
      onDismiss,
      onFocusEscape,
    },
    ref,
  ) {
    const { t } = useTranslation();
    const [visible, setVisible] = useState(true);
    const [focusWithin, setFocusWithin] = useState(false);
    const focusWithinRef = useRef(false);
    const toolbarRootRef = useRef<HTMLDivElement>(null);
    const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const clearHideTimer = useCallback(() => {
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
    }, []);

    const scheduleHideTimer = useCallback(() => {
      clearHideTimer();
      if (focusWithinRef.current) return;
      hideTimerRef.current = setTimeout(() => {
        if (!focusWithinRef.current) {
          setVisible(false);
        }
      }, 3000);
    }, [clearHideTimer]);

    const resetHideTimer = useCallback(() => {
      setVisible(true);
      scheduleHideTimer();
    }, [scheduleHideTimer]);

    useImperativeHandle(
      ref,
      () => ({
        revealAndFocus: () => {
          clearHideTimer();
          setVisible(true);
          const firstButton = toolbarRootRef.current?.querySelector<HTMLElement>(
            'button:not([disabled])',
          );
          if (!firstButton) return false;
          focusWithinRef.current = true;
          setFocusWithin(true);
          firstButton.focus();
          return true;
        },
      }),
      [clearHideTimer],
    );

    useEffect(() => {
      // Start the auto-hide timer on mount
      scheduleHideTimer();
      return () => {
        clearHideTimer();
      };
    }, [scheduleHideTimer, clearHideTimer]);

    const handleMouseEnter = () => {
      clearHideTimer();
      setVisible(true);
    };

    const handleMouseLeave = () => {
      if (focusWithinRef.current) return;
      scheduleHideTimer();
    };

    const handleFocusCapture = () => {
      clearHideTimer();
      focusWithinRef.current = true;
      setFocusWithin(true);
      setVisible(true);
    };

    const handleBlurCapture = (e: React.FocusEvent<HTMLDivElement>) => {
      if (e.currentTarget.contains(e.relatedTarget)) {
        return;
      }
      focusWithinRef.current = false;
      setFocusWithin(false);
      scheduleHideTimer();
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        clearHideTimer();
        focusWithinRef.current = false;
        setFocusWithin(false);
        setVisible(false);
        onDismiss?.();
        return;
      }

      if (isFocusEscapeKey(e)) {
        e.preventDefault();
        e.stopPropagation();
        onFocusEscape?.(e.shiftKey);
      }
    };

    const isShown = visible || focusWithin;

    return (
      <div
        ref={toolbarRootRef}
        role="toolbar"
        aria-label={t('desktopToolbar.toolbarLabel')}
        className={`absolute top-2 left-1/2 -translate-x-1/2 z-50 transition-opacity duration-300 ${
          isShown ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onMouseMove={resetHideTimer}
        onFocusCapture={handleFocusCapture}
        onBlurCapture={handleBlurCapture}
        onKeyDown={handleKeyDown}
      >
      <div className="flex items-center gap-1 bg-background/90 border border-border rounded-lg px-2 py-1 shadow-lg backdrop-blur-sm">
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs"
          onClick={onToggleScalingMode}
          title={scalingMode === 'fit' ? t('desktopToolbar.switchTo11') : t('desktopToolbar.switchToFit')}
        >
          {scalingMode === 'fit' ? (
            <RectangleHorizontal className="h-3.5 w-3.5 mr-1" />
          ) : (
            <Monitor className="h-3.5 w-3.5 mr-1" />
          )}
          {scalingMode === 'fit' ? t('desktopToolbar.fit') : t('desktopToolbar.oneToOne')}
        </Button>

        {protocol === 'RDP' && (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={onSendCtrlAltDel}
            title={t('desktopToolbar.sendCtrlAltDel')}
          >
            Ctrl+Alt+Del
          </Button>
        )}

        <IconButton
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs"
          onClick={onToggleFullScreen}
          aria-label={t('desktopToolbar.fullScreen')}
          aria-pressed={isFullScreen}
          title={isFullScreen ? t('desktopToolbar.exitFullScreen') : t('desktopToolbar.fullScreen')}
        >
          {isFullScreen ? (
            <Minimize2 className="h-3.5 w-3.5" />
          ) : (
            <Maximize2 className="h-3.5 w-3.5" />
          )}
        </IconButton>

        <div className="w-px h-5 bg-border mx-1" />

        <IconButton
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs text-destructive hover:text-destructive"
          onClick={onDisconnect}
          aria-label={t('desktopToolbar.disconnect')}
          title={t('desktopToolbar.disconnect')}
        >
          <Power className="h-3.5 w-3.5" />
        </IconButton>
      </div>
    </div>
    );
  },
);
