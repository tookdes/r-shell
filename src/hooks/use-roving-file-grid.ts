import { useCallback, useMemo, useRef, useState } from 'react';
import type React from 'react';

export interface UseRovingFileGridOptions {
  rowCount: number;
  onSelectRow: (index: number, options: { toggle?: boolean; range?: boolean }) => void;
  onActivateRow: (index: number) => void;
  onGoUp?: () => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export function useRovingFileGrid({
  rowCount,
  onSelectRow,
  onActivateRow,
  onGoUp,
}: UseRovingFileGridOptions) {
  const [focusedIndex, setFocusedIndex] = useState(0);
  const rowRefs = useRef<Map<number, HTMLElement>>(new Map());

  const activeIndex = useMemo(() => {
    if (rowCount <= 0) return -1;
    return Math.max(0, Math.min(focusedIndex, rowCount - 1));
  }, [focusedIndex, rowCount]);

  const focusRow = useCallback(
    (index: number) => {
      if (rowCount <= 0) return;
      const clamped = Math.max(0, Math.min(index, rowCount - 1));
      setFocusedIndex(clamped);
      rowRefs.current.get(clamped)?.focus();
    },
    [rowCount],
  );

  const getRowProps = useCallback(
    (index: number, isSelected: boolean) => {
      const registerRef = (el: HTMLElement | null) => {
        if (el) {
          rowRefs.current.set(index, el);
        } else {
          rowRefs.current.delete(index);
        }
      };

      const onKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
        if (e.defaultPrevented || isEditableTarget(e.target)) return;
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;

        switch (e.key) {
          case 'ArrowDown': {
            e.preventDefault();
            if (index < rowCount - 1) {
              const next = index + 1;
              focusRow(next);
              if (e.shiftKey) {
                onSelectRow(next, { range: true });
              }
            }
            break;
          }
          case 'ArrowUp': {
            e.preventDefault();
            if (index > 0) {
              const prev = index - 1;
              focusRow(prev);
              if (e.shiftKey) {
                onSelectRow(prev, { range: true });
              }
            }
            break;
          }
          case 'Home': {
            e.preventDefault();
            if (rowCount > 0) {
              focusRow(0);
              if (e.shiftKey) {
                onSelectRow(0, { range: true });
              }
            }
            break;
          }
          case 'End': {
            e.preventDefault();
            if (rowCount > 0) {
              const last = rowCount - 1;
              focusRow(last);
              if (e.shiftKey) {
                onSelectRow(last, { range: true });
              }
            }
            break;
          }
          case ' ': {
            e.preventDefault();
            onSelectRow(index, { toggle: true });
            break;
          }
          case 'Enter': {
            e.preventDefault();
            onActivateRow(index);
            break;
          }
          case 'Backspace': {
            if (onGoUp) {
              e.preventDefault();
              onGoUp();
            }
            break;
          }
          default:
            break;
        }
      };

      return {
        tabIndex: activeIndex === index ? 0 : -1,
        'aria-selected': isSelected,
        ref: registerRef,
        onFocus: () => setFocusedIndex(index),
        onKeyDown,
      };
    },
    [activeIndex, focusRow, onActivateRow, onGoUp, onSelectRow, rowCount],
  );

  return {
    activeIndex,
    setFocusedIndex,
    focusRow,
    getRowProps,
  };
}
