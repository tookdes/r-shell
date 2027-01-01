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

  const rowCountRef = useRef(rowCount);
  rowCountRef.current = rowCount;
  const onSelectRowRef = useRef(onSelectRow);
  onSelectRowRef.current = onSelectRow;
  const onActivateRowRef = useRef(onActivateRow);
  onActivateRowRef.current = onActivateRow;
  const onGoUpRef = useRef(onGoUp);
  onGoUpRef.current = onGoUp;

  const activeIndex = useMemo(() => {
    if (rowCount <= 0) return -1;
    return Math.max(0, Math.min(focusedIndex, rowCount - 1));
  }, [focusedIndex, rowCount]);

  const focusRow = useCallback((index: number) => {
    const count = rowCountRef.current;
    if (count <= 0) return;
    const clamped = Math.max(0, Math.min(index, count - 1));
    setFocusedIndex(clamped);
    rowRefs.current.get(clamped)?.focus();
  }, []);

  const registerRowRef = useCallback((index: number, el: HTMLElement | null) => {
    if (el) {
      rowRefs.current.set(index, el);
    } else {
      rowRefs.current.delete(index);
    }
  }, []);

  const handleRowFocus = useCallback((index: number) => {
    setFocusedIndex(index);
  }, []);

  const handleRowKeyDown = useCallback(
    (index: number, e: React.KeyboardEvent<HTMLElement>) => {
      if (e.defaultPrevented || isEditableTarget(e.target)) return;
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;

      const count = rowCountRef.current;
      switch (e.key) {
        case 'ArrowDown': {
          e.preventDefault();
          if (index < count - 1) {
            const next = index + 1;
            focusRow(next);
            if (e.shiftKey) {
              onSelectRowRef.current(next, { range: true });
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
              onSelectRowRef.current(prev, { range: true });
            }
          }
          break;
        }
        case 'Home': {
          e.preventDefault();
          if (count > 0) {
            focusRow(0);
            if (e.shiftKey) {
              onSelectRowRef.current(0, { range: true });
            }
          }
          break;
        }
        case 'End': {
          e.preventDefault();
          if (count > 0) {
            const last = count - 1;
            focusRow(last);
            if (e.shiftKey) {
              onSelectRowRef.current(last, { range: true });
            }
          }
          break;
        }
        case ' ': {
          e.preventDefault();
          onSelectRowRef.current(index, { toggle: true });
          break;
        }
        case 'Enter': {
          e.preventDefault();
          onActivateRowRef.current(index);
          break;
        }
        case 'Backspace': {
          if (onGoUpRef.current) {
            e.preventDefault();
            onGoUpRef.current();
          }
          break;
        }
        default:
          break;
      }
    },
    [focusRow],
  );

  const getRowProps = useCallback(
    (index: number, isSelected: boolean) => ({
      tabIndex: activeIndex === index ? 0 : -1,
      'aria-selected': isSelected,
      ref: (el: HTMLElement | null) => registerRowRef(index, el),
      onFocus: () => handleRowFocus(index),
      onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => handleRowKeyDown(index, e),
    }),
    [activeIndex, handleRowFocus, handleRowKeyDown, registerRowRef],
  );

  return {
    activeIndex,
    setFocusedIndex,
    focusRow,
    registerRowRef,
    handleRowFocus,
    handleRowKeyDown,
    getRowProps,
  };
}
