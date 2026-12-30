import { useCallback, useMemo, useRef, useState } from 'react';
import type React from 'react';

export interface RovingTreeItem {
  id: string;
  parentId: string | null;
  isFolder: boolean;
  isExpanded?: boolean;
  hasChildren?: boolean;
  level: number;
}

export interface UseRovingTreeOptions {
  items: RovingTreeItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onActivate?: (id: string) => void;
  onToggleExpand?: (id: string) => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export function useRovingTree({
  items,
  selectedId,
  onSelect,
  onActivate,
  onToggleExpand,
}: UseRovingTreeOptions) {
  const [focusedId, setFocusedId] = useState<string | null>(selectedId);
  const itemRefs = useRef<Map<string, HTMLElement>>(new Map());

  const itemIndexById = useMemo(() => {
    const map = new Map<string, number>();
    items.forEach((item, idx) => map.set(item.id, idx));
    return map;
  }, [items]);

  const activeId = useMemo(() => {
    if (focusedId && itemIndexById.has(focusedId)) return focusedId;
    if (selectedId && itemIndexById.has(selectedId)) return selectedId;
    return items[0]?.id ?? null;
  }, [focusedId, selectedId, itemIndexById, items]);

  const focusItem = useCallback((id: string) => {
    setFocusedId(id);
    const el = itemRefs.current.get(id);
    if (el) {
      el.focus();
    }
  }, []);

  const getItemProps = useCallback(
    (item: RovingTreeItem) => {
      const registerRef = (el: HTMLElement | null) => {
        if (el) {
          itemRefs.current.set(item.id, el);
        } else {
          itemRefs.current.delete(item.id);
        }
      };

      const onKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
        if (e.defaultPrevented || isEditableTarget(e.target)) return;
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        const currentIndex = itemIndexById.get(item.id);
        if (currentIndex === undefined) return;

        switch (e.key) {
          case 'ArrowDown': {
            e.preventDefault();
            if (currentIndex < items.length - 1) {
              const next = items[currentIndex + 1];
              focusItem(next.id);
              onSelect(next.id);
            }
            break;
          }
          case 'ArrowUp': {
            e.preventDefault();
            if (currentIndex > 0) {
              const prev = items[currentIndex - 1];
              focusItem(prev.id);
              onSelect(prev.id);
            }
            break;
          }
          case 'Home': {
            e.preventDefault();
            if (items.length > 0) {
              focusItem(items[0].id);
              onSelect(items[0].id);
            }
            break;
          }
          case 'End': {
            e.preventDefault();
            if (items.length > 0) {
              const last = items[items.length - 1];
              focusItem(last.id);
              onSelect(last.id);
            }
            break;
          }
          case 'ArrowRight': {
            e.preventDefault();
            if (item.isFolder) {
              if (!item.isExpanded) {
                onToggleExpand?.(item.id);
              } else if (item.hasChildren && currentIndex + 1 < items.length) {
                const firstChild = items[currentIndex + 1];
                if (firstChild.parentId === item.id) {
                  focusItem(firstChild.id);
                  onSelect(firstChild.id);
                }
              }
            }
            break;
          }
          case 'ArrowLeft': {
            e.preventDefault();
            if (item.isFolder && item.isExpanded) {
              onToggleExpand?.(item.id);
            } else if (item.parentId && itemIndexById.has(item.parentId)) {
              focusItem(item.parentId);
              onSelect(item.parentId);
            }
            break;
          }
          case 'Enter': {
            e.preventDefault();
            if (item.isFolder) {
              onToggleExpand?.(item.id);
            } else {
              onActivate?.(item.id);
            }
            break;
          }
          case ' ': {
            e.preventDefault();
            onSelect(item.id);
            break;
          }
          default:
            break;
        }
      };

      return {
        role: 'treeitem' as const,
        tabIndex: activeId === item.id ? 0 : -1,
        'aria-selected': selectedId === item.id,
        'aria-expanded': item.isFolder ? Boolean(item.isExpanded) : undefined,
        'aria-level': item.level + 1,
        ref: registerRef,
        onFocus: () => setFocusedId(item.id),
        onKeyDown,
      };
    },
    [activeId, focusItem, itemIndexById, items, onActivate, onSelect, onToggleExpand, selectedId],
  );

  return {
    activeId,
    setFocusedId,
    focusItem,
    getItemProps,
  };
}
