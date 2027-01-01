"use client";

import * as React from "react";

export const CLICK_DRAG_THRESHOLD_PX = 4;

export const RESIZE_POPOVER_BUTTON_CLASS =
  "inline-flex min-h-7 min-w-7 items-center justify-center gap-1 rounded-sm border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 cursor-pointer";

interface UseClickWithoutDragOptions {
  onSingleClick: () => void;
  disabled?: boolean;
  isOpen?: boolean;
}

interface PressState {
  source: "pointer" | "mouse";
  pointerId?: number;
  startX: number;
  startY: number;
  dragged: boolean;
  wasOpenOnPress: boolean;
}

/**
 * Distinguishes a single non-drag click (< 4 CSS px pointer travel) from a drag
 * gesture (>= 4 CSS px), supporting both PointerEvent and MouseEvent sequences
 * plus synthetic click fallback for assistive technologies and tests.
 */
export function useClickWithoutDrag({
  onSingleClick,
  disabled = false,
  isOpen = false,
}: UseClickWithoutDragOptions) {
  const pressRef = React.useRef<PressState | null>(null);
  const cleanupRef = React.useRef<(() => void) | null>(null);
  const skipNextClickRef = React.useRef(false);
  const skipTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const onSingleClickRef = React.useRef(onSingleClick);

  React.useEffect(() => {
    onSingleClickRef.current = onSingleClick;
  }, [onSingleClick]);

  const clearSkipTimer = React.useCallback(() => {
    if (skipTimerRef.current !== null) {
      clearTimeout(skipTimerRef.current);
      skipTimerRef.current = null;
    }
  }, []);

  const clearListeners = React.useCallback(() => {
    cleanupRef.current?.();
    cleanupRef.current = null;
  }, []);

  React.useEffect(() => {
    return () => {
      clearListeners();
      clearSkipTimer();
    };
  }, [clearListeners, clearSkipTimer]);

  const scheduleSkipReset = React.useCallback(() => {
    clearSkipTimer();
    skipNextClickRef.current = true;
    skipTimerRef.current = setTimeout(() => {
      skipNextClickRef.current = false;
      skipTimerRef.current = null;
    }, 0);
  }, [clearSkipTimer]);

  const beginPress = React.useCallback(
    (source: "pointer" | "mouse", clientX: number, clientY: number, pointerId?: number) => {
      if (disabled) return;
      // When a real browser fires pointerdown followed by mousedown for the same
      // interaction, ignore the secondary mousedown while pointer tracking is active.
      if (source === "mouse" && pressRef.current?.source === "pointer") {
        return;
      }

      clearListeners();

      const state: PressState = {
        source,
        pointerId,
        startX: clientX,
        startY: clientY,
        dragged: false,
        wasOpenOnPress: isOpen,
      };
      pressRef.current = state;

      const moveEvent = source === "pointer" ? "pointermove" : "mousemove";
      const upEvent = source === "pointer" ? "pointerup" : "mouseup";
      const cancelEvent = source === "pointer" ? "pointercancel" : null;

      const matches = (ev: MouseEvent) => pointerId === undefined || (ev as PointerEvent).pointerId === pointerId;
      const handleMove = (ev: MouseEvent) => {
        if (!pressRef.current || !matches(ev)) return;
        const dist = Math.hypot(
          ev.clientX - pressRef.current.startX,
          ev.clientY - pressRef.current.startY,
        );
        if (dist >= CLICK_DRAG_THRESHOLD_PX) {
          pressRef.current.dragged = true;
        }
      };

      const finish = (ev: MouseEvent | null, cancelled: boolean) => {
        const current = pressRef.current;
        pressRef.current = null;
        clearListeners();
        if (!current) return;

        if (!cancelled && ev) {
          const dist = Math.hypot(
            ev.clientX - current.startX,
            ev.clientY - current.startY,
          );
          if (dist >= CLICK_DRAG_THRESHOLD_PX) {
            current.dragged = true;
          }
        }

        // Prevent the native click event that follows mouseup/pointerup from
        // firing onSingleClick a second time or opening after a drag.
        scheduleSkipReset();

        if (!cancelled && !current.dragged && !current.wasOpenOnPress) {
          onSingleClickRef.current();
        }
      };

      const handleUp = (ev: MouseEvent) => { if (matches(ev)) finish(ev, false); };
      const handleCancel = (ev: MouseEvent) => { if (matches(ev)) finish(null, true); };

      window.addEventListener(moveEvent, handleMove, true);
      window.addEventListener(upEvent, handleUp, true);
      if (cancelEvent) {
        window.addEventListener(cancelEvent, handleCancel, true);
      }

      cleanupRef.current = () => {
        window.removeEventListener(moveEvent, handleMove, true);
        window.removeEventListener(upEvent, handleUp, true);
        if (cancelEvent) {
          window.removeEventListener(cancelEvent, handleCancel, true);
        }
      };
    },
    [clearListeners, disabled, isOpen, scheduleSkipReset],
  );

  const handlePointerDown = React.useCallback(
    (e: { button: number; clientX: number; clientY: number; pointerId?: number; isPrimary?: boolean; pointerType?: string }) => {
      if (e.button !== 0 || (e.pointerType === "touch" && e.isPrimary === false)) return;
      beginPress("pointer", e.clientX, e.clientY, e.pointerId);
    },
    [beginPress],
  );

  const handleMouseDown = React.useCallback(
    (e: { button: number; clientX: number; clientY: number }) => {
      if (e.button !== 0) return;
      beginPress("mouse", e.clientX, e.clientY);
    },
    [beginPress],
  );

  const handleClick = React.useCallback((detail: number) => {
    // The corresponding primary pointer/mouse release already handled real
    // clicks. Late compatibility clicks must not reopen after a drag or cancel.
    if (disabled || detail > 0) return;
    if (skipNextClickRef.current) {
      skipNextClickRef.current = false;
      return;
    }
    if (!isOpen) {
      onSingleClickRef.current();
    }
  }, [disabled, isOpen]);

  const cancelPending = React.useCallback(() => {
    pressRef.current = null;
    clearListeners();
    skipNextClickRef.current = false;
  }, [clearListeners]);

  return {
    handlePointerDown,
    handleMouseDown,
    handleClick,
    cancelPending,
  };
}
