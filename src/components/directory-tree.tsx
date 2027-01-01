import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { ChevronRight, Folder, Loader2 } from "lucide-react";
import { cn, FOCUS_VISIBLE_RING_CLASS } from "./ui/utils";

interface DirectoryTreeProps {
  /**
   * Given a remote path, resolve and return the names of its immediate
   * sub-directories (not full paths, just names).
   * The component is responsible for building child paths from those names.
   */
  loadDirectory: (path: string) => Promise<string[]>;
  currentPath: string;
  onNavigate: (path: string) => void;
  disabled?: boolean;
  /**
   * Cached expanded paths to restore on loadDirectory change (connection switch).
   * When provided, the tree uses these instead of resetting to just "/".
   */
  initialExpanded?: Set<string>;
  /**
   * Cached loaded directory nodes to restore on loadDirectory change.
   * When provided, the tree uses these instead of resetting to an empty map.
   */
  initialNodes?: Map<string, TreeNode[]>;
  /** Called (debounced ~300ms) whenever the expanded set or loaded nodes change. */
  onSaveState?: (expanded: Set<string>, nodes: Map<string, TreeNode[]>) => void;
  /** Called (debounced ~200ms) after the user scrolls the tree container. */
  onSaveScroll?: (scrollTop: number) => void;
  /** Cached scroll top position to restore on connection switch. */
  initialScrollTop?: number;
}

interface TreeNode {
  path: string;
  name: string;
}

interface VisibleTreeRow {
  path: string;
  name: string;
  depth: number;
  parent: string | null;
  posInSet: number;
  setSize: number;
}

function normalizePath(path: string): string {
  if (!path || path === "") return "/";
  if (path === "/") return "/";
  return path.startsWith("/") ? path : `/${path}`;
}

function childPath(basePath: string, name: string): string {
  return basePath === "/" ? `/${name}` : `${basePath}/${name}`;
}

function basename(path: string): string {
  if (path === "/") return "/";
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function ancestorPaths(path: string): string[] {
  const normalized = normalizePath(path);
  if (normalized === "/") return ["/"];
  const parts = normalized.split("/").filter(Boolean);
  const result = ["/"];
  let acc = "";
  for (let i = 0; i < parts.length - 1; i++) {
    acc += `/${parts[i]}`;
    result.push(acc);
  }
  return result;
}

export function DirectoryTree({
  loadDirectory,
  currentPath,
  onNavigate,
  disabled = false,
  initialExpanded,
  initialNodes,
  onSaveState,
  onSaveScroll,
  initialScrollTop,
}: DirectoryTreeProps) {
  const { t } = useTranslation();
  const headingId = useId();
  const [nodes, setNodes] = useState<Map<string, TreeNode[]>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(new Set(["/"]));
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [focusPath, setFocusPath] = useState<string>(normalizePath(currentPath));
  const rowRefs = useRef<Map<string, HTMLDivElement | null>>(new Map());
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const nodesRef = useRef(nodes);
  const loadingRef = useRef(loading);

  useEffect(() => {
    nodesRef.current = nodes;
  }, [nodes]);

  useEffect(() => {
    loadingRef.current = loading;
  }, [loading]);

  const loadChildren = useCallback(
    async (path: string) => {
      const normalizedPath = normalizePath(path);
      if (disabled) return;
      if (nodesRef.current.has(normalizedPath)) return;
      if (loadingRef.current.has(normalizedPath)) return;

      setLoading((prev) => {
        const next = new Set(prev);
        next.add(normalizedPath);
        return next;
      });

      try {
        const names = await loadDirectory(normalizedPath);

        const childNodes = names
          .map((name) => ({
            path: childPath(normalizedPath, name),
            name,
          }))
          .sort((a, b) =>
            a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
          );

        setNodes((prev) => {
          const next = new Map(prev);
          next.set(normalizedPath, childNodes);
          return next;
        });
      } catch (err) {
        toast.error(t('directoryTree.loadFailed'), {
          description: `${normalizedPath}: ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        setLoading((prev) => {
          const next = new Set(prev);
          next.delete(normalizedPath);
          return next;
        });
      }
    },
    [loadDirectory, disabled],
  );

  // Reset or restore tree state when the data source changes (connection switch).
  // If the parent supplies cached state (initialExpanded / initialNodes) we
  // restore those — preserving which directories were expanded and already loaded.
  // Without cached state (fresh connection), fall back to clean defaults.
  //
  // IMPORTANT: nodesRef and loadingRef are updated synchronously here (not just
  // via their own useEffect) so that loadChildren — which runs later in the same
  // effect cycle — sees the reset/restored values instead of stale data from the
  // previous connection.  Without this, loadChildren's guard
  // `nodesRef.current.has(path)` would return true for the old connection's
  // loaded paths and skip the fresh load, leaving the tree showing only "/".
  useEffect(() => {
    const newNodes = initialNodes ? new Map(initialNodes) : new Map();
    setNodes(newNodes);
    nodesRef.current = newNodes;

    setExpanded(initialExpanded ? new Set(initialExpanded) : new Set(["/"]));
    setLoading(new Set());
    loadingRef.current = new Set();

    // Restore cached scroll position after the reset render.
    // The currentPath effect below will scroll to the active row afterwards,
    // which is fine — the active-row scroll takes visual precedence.
    if (typeof initialScrollTop === "number" && scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = initialScrollTop;
    }
  }, [loadDirectory, initialExpanded, initialNodes, initialScrollTop]);

  useEffect(() => {
    const normalized = normalizePath(currentPath);
    // External navigation must not move the tab stop away from an actually focused row.
    if (!scrollContainerRef.current?.contains(document.activeElement)) {
      setFocusPath(normalized);
    }

    const requiredExpanded = ancestorPaths(normalized);
    setExpanded((prev) => {
      const next = new Set(prev);
      for (const path of requiredExpanded) {
        next.add(path);
      }
      return next;
    });

    for (const path of requiredExpanded) {
      void loadChildren(path);
    }
  }, [currentPath, loadChildren]);

  useEffect(() => {
    if (!disabled) {
      void loadChildren("/");
    }
  }, [disabled, loadChildren]);

  const visibleRows = useMemo<VisibleTreeRow[]>(() => {
    const rows: VisibleTreeRow[] = [];

    const walk = (path: string, depth: number, parent: string | null, posInSet: number, setSize: number) => {
      rows.push({ path, name: basename(path), depth, parent, posInSet, setSize });
      if (!expanded.has(path)) return;

      const children = nodes.get(path);
      if (!children) return;

      for (const [index, child] of children.entries()) {
        walk(child.path, depth + 1, path, index + 1, children.length);
      }
    };

    walk("/", 0, null, 1, 1);
    return rows;
  }, [expanded, nodes]);

  useEffect(() => {
    if (scrollContainerRef.current?.contains(document.activeElement)) return;
    const activeRow = rowRefs.current.get(normalizePath(currentPath));
    if (activeRow && typeof activeRow.scrollIntoView === "function") {
      activeRow.scrollIntoView({ block: "center", inline: "nearest" });
    }
  }, [currentPath, visibleRows]);

  // Persist expanded + nodes state to the parent cache (debounced).
  // This allows restoring the exact tree state when the user switches back
  // to this connection later.
  useEffect(() => {
    if (!onSaveState) return;
    const timer = setTimeout(() => {
      onSaveState(expanded, nodes);
    }, 300);
    return () => clearTimeout(timer);
  }, [expanded, nodes, onSaveState]);

  // Persist scroll position to the parent cache (debounced).
  useEffect(() => {
    if (!onSaveScroll) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const handleScroll = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        onSaveScroll(container.scrollTop);
      }, 200);
    };
    container.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", handleScroll);
      if (timer) clearTimeout(timer);
    };
  }, [onSaveScroll]);

  const toggleNode = useCallback(
    (path: string) => {
      const normalized = normalizePath(path);
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(normalized)) {
          next.delete(normalized);
        } else {
          next.add(normalized);
          void loadChildren(normalized);
        }
        return next;
      });
    },
    [loadChildren],
  );

  const activeFocusPath = useMemo(() => {
    if (visibleRows.some((row) => row.path === focusPath)) {
      return focusPath;
    }
    return visibleRows[0]?.path ?? "/";
  }, [visibleRows, focusPath]);

  const focusRow = useCallback((path: string) => {
    setFocusPath(path);
    const target = rowRefs.current.get(path);
    if (target) {
      target.focus();
    }
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>, row: VisibleTreeRow) => {
    if (disabled || e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return;
    const currentIndex = visibleRows.findIndex((item) => item.path === row.path);
    if (currentIndex < 0) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = visibleRows[Math.min(currentIndex + 1, visibleRows.length - 1)];
      if (next) focusRow(next.path);
      return;
    }

    if (e.key === "ArrowUp") {
      e.preventDefault();
      const prev = visibleRows[Math.max(currentIndex - 1, 0)];
      if (prev) focusRow(prev.path);
      return;
    }

    if (e.key === "Home") {
      e.preventDefault();
      const first = visibleRows[0];
      if (first) focusRow(first.path);
      return;
    }

    if (e.key === "End") {
      e.preventDefault();
      const last = visibleRows[visibleRows.length - 1];
      if (last) focusRow(last.path);
      return;
    }

    if (e.key === "ArrowRight") {
      e.preventDefault();
      if (!expanded.has(row.path)) {
        if (row.path === "/" || !nodes.has(row.path) || nodes.get(row.path)?.length) {
          toggleNode(row.path);
        }
      } else {
        const firstChild = visibleRows[currentIndex + 1];
        if (firstChild?.parent === row.path) focusRow(firstChild.path);
      }
      return;
    }

    if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (expanded.has(row.path) && (row.path === "/" || !nodes.has(row.path) || nodes.get(row.path)?.length)) {
        setExpanded((prev) => {
          const next = new Set(prev);
          next.delete(row.path);
          return next;
        });
      } else if (row.parent) {
        focusRow(row.parent);
      }
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      onNavigate(row.path);
    }
  };

  const selectedPath = normalizePath(currentPath);

  return (
    <div className="h-full w-full flex flex-col overflow-hidden rounded-lg border border-border bg-background/80 shadow-sm">
      <div
        id={headingId}
        className="px-2 py-1 flex items-center border-b border-border bg-muted/30 text-xs font-medium text-muted-foreground backdrop-blur-sm supports-[backdrop-filter]:bg-background/55"
      >
        {t('directoryTree.directories')}
      </div>
      <div
        ref={scrollContainerRef}
        className="flex-1 min-h-0 overflow-auto p-1.5 [scrollbar-gutter:stable]"
        role="tree"
        aria-labelledby={headingId}
        data-testid="directory-tree"
      >
        {visibleRows.map((row) => {
          const hasLoadedChildren = nodes.has(row.path);
          const childCount = nodes.get(row.path)?.length ?? 0;
          const isExpanded = expanded.has(row.path);
          const isLoading = loading.has(row.path);
          const isSelected = row.path === selectedPath;
          const isFocused = row.path === activeFocusPath;
          const canExpand = row.path === "/" || !hasLoadedChildren || childCount > 0;

          return (
            <div
              key={row.path}
              role="treeitem"
              tabIndex={isFocused ? 0 : -1}
              aria-label={row.name}
              aria-level={row.depth + 1}
              aria-posinset={row.posInSet}
              aria-setsize={row.setSize}
              aria-disabled={disabled || undefined}
              aria-selected={isSelected}
              aria-expanded={canExpand ? isExpanded : undefined}
              onFocus={() => setFocusPath(row.path)}
              onKeyDown={(event) => handleKeyDown(event, row)}
              onClick={(event) => {
                if (disabled) return;
                focusRow(row.path);
                if (event.target instanceof Element && event.target.closest("[data-tree-disclosure]")) {
                  if (canExpand) toggleNode(row.path);
                } else {
                  onNavigate(row.path);
                }
              }}
              ref={(element) => {
                if (element) {
                  rowRefs.current.set(row.path, element);
                } else {
                  rowRefs.current.delete(row.path);
                }
              }}
              className={cn(
                "rounded-sm",
                FOCUS_VISIBLE_RING_CLASS,
                "focus-visible:ring-inset",
              )}
            >
              <div
                className={`group flex items-center rounded-sm ${
                  isSelected
                    ? "bg-accent"
                    : isFocused
                      ? "bg-muted"
                      : "hover:bg-muted/60"
                }`}
                style={{ paddingLeft: `${row.depth * 14 + 4}px` }}
                data-testid={`tree-row-${row.path}`}
              >
                <span
                  data-tree-disclosure=""
                  aria-hidden="true"
                  className={cn("h-6 w-6 shrink-0 inline-flex items-center justify-center rounded", canExpand && !disabled ? "hover:bg-accent" : "opacity-50")}
                  title={canExpand ? (isExpanded ? t('directoryTree.collapse', { name: row.name }) : t('directoryTree.expand', { name: row.name })) : undefined}
                >
                  <ChevronRight
                    className={`h-3 w-3 transition-transform ${isExpanded ? "rotate-90" : "rotate-0"}`}
                  />
                </span>

                <span
                  className="flex-1 min-w-0 h-6 pr-2 text-left text-sm flex items-center gap-2"
                  title={t('directoryTree.navigateTo', { path: row.path })}
                >
                  <Folder className="h-4 w-4 text-blue-500 shrink-0" />
                  <span className="truncate">{row.name}</span>
                  {isLoading && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
