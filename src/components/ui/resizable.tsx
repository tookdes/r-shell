"use client";

import * as React from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  GripVerticalIcon,
  RotateCcw,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  PanelGroup as ResizablePrimitivePanelGroup,
  Panel as ResizablePrimitivePanel,
  PanelResizeHandle as ResizablePrimitivePanelResizeHandle,
  disableGlobalCursorStyles,
  type ImperativePanelGroupHandle,
} from "react-resizable-panels";

import { Popover, PopoverAnchor, PopoverContent } from "./popover";
import {
  RESIZE_POPOVER_BUTTON_CLASS,
  useClickWithoutDrag,
} from "./resize-popover";
import { cn, FOCUS_VISIBLE_RING_CLASS } from "./utils";

// Library injects `*{cursor: ew-resize !important}` (and e/w/move variants) while the
// pointer is within hit-area margins. That makes the cursor flip twice when crossing a
// separator. We use a real hit box + CSS cursor instead.
disableGlobalCursorStyles();

const DEFAULT_PANEL_RESIZE_STEP = 5;
const SPLIT_PRESETS: ReadonlyArray<readonly [number, number]> = [
  [25, 75],
  [50, 50],
  [75, 25],
];

interface ResizablePanelGroupContextValue {
  direction: "horizontal" | "vertical";
  getLayout: () => number[];
  setLayout: (layout: number[]) => void;
  getInitialLayout: () => number[] | null;
  step: number;
}

const ResizablePanelGroupContext =
  React.createContext<ResizablePanelGroupContextValue | null>(null);

function ResizablePanelGroup({
  className,
  ref,
  onLayout,
  direction,
  keyboardResizeBy,
  id,
  ...props
}: React.ComponentProps<typeof ResizablePrimitivePanelGroup>) {
  const groupRef = React.useRef<ImperativePanelGroupHandle | null>(null);
  const generatedId = React.useId();
  const groupId = id ?? generatedId;
  const initialLayoutRef = React.useRef<{ key: string; sizes: number[] } | null>(null);
  const groupElement = React.useRef<HTMLElement | null>(null);

  const rememberLayout = React.useCallback((sizes: number[]) => {
    if (!sizes.length) return;
    // Panel identities can change while panel count stays constant (e.g. swap
    // the left sidebar for the right). Never reset the new pair to the old one's ratio.
    if (!groupElement.current?.isConnected || groupElement.current.id !== groupId) {
      groupElement.current = document.getElementById(groupId);
    }
    if (!groupElement.current) return;
    const ids = Array.from(groupElement.current.children)
      .filter(node => node.hasAttribute("data-panel")).map(node => node.getAttribute("data-panel-id"));
    if (ids.length !== sizes.length) return;
    const key = JSON.stringify(ids);
    if (initialLayoutRef.current?.key !== key) initialLayoutRef.current = {key, sizes: [...sizes]};
  }, [groupId]);

  const composedRef = React.useCallback(
    (instance: ImperativePanelGroupHandle | null) => {
      groupRef.current = instance;
      if (typeof ref === "function") {
        ref(instance);
      } else if (ref) {
        ref.current = instance;
      }
    },
    [ref],
  );

  React.useEffect(() => {
    const sizes = groupRef.current?.getLayout?.();
    if (sizes) rememberLayout(sizes);
  });

  const handleLayout = React.useCallback((sizes: number[]) => {
    rememberLayout(sizes);
    onLayout?.(sizes);
  }, [onLayout, rememberLayout]);

  const contextValue = React.useMemo<ResizablePanelGroupContextValue>(
    () => ({
      direction,
      getLayout: () =>
        typeof groupRef.current?.getLayout === "function"
          ? groupRef.current.getLayout()
          : [],
      setLayout: (layout: number[]) => {
        if (typeof groupRef.current?.setLayout === "function") {
          groupRef.current.setLayout(layout);
        }
      },
      getInitialLayout: () =>
        initialLayoutRef.current ? [...initialLayoutRef.current.sizes] : null,
      step:
        typeof keyboardResizeBy === "number" && keyboardResizeBy > 0
          ? keyboardResizeBy
          : DEFAULT_PANEL_RESIZE_STEP,
    }),
    [direction, keyboardResizeBy],
  );

  return (
    <ResizablePanelGroupContext.Provider value={contextValue}>
      <ResizablePrimitivePanelGroup
        id={groupId}
        ref={composedRef}
        data-slot="resizable-panel-group"
        direction={direction}
        keyboardResizeBy={keyboardResizeBy}
        onLayout={handleLayout}
        className={cn(
          "flex h-full w-full data-[panel-group-direction=vertical]:flex-col",
          className,
        )}
        {...props}
      />
    </ResizablePanelGroupContext.Provider>
  );
}

function ResizablePanel({
  ...props
}: React.ComponentProps<typeof ResizablePrimitivePanel>) {
  return <ResizablePrimitivePanel data-slot="resizable-panel"
    data-resize-min={props.minSize ?? 0} data-resize-max={props.maxSize ?? 100}
    {...props} />;
}

function ResizableHandle({
  withHandle,
  className,
  disabled,
  onDoubleClick,
  onMouseDown,
  onPointerDownCapture,
  onClickCapture,
  onKeyDown,
  "aria-label": ariaLabel,
  onReset,
  resizeStep,
  ...props
}: React.ComponentProps<typeof ResizablePrimitivePanelResizeHandle> & {
  withHandle?: boolean;
  onReset?: () => void;
  resizeStep?: number;
}) {
  const { t } = useTranslation();
  const groupContext = React.useContext(ResizablePanelGroupContext);
  const [open, setOpen] = React.useState(false);
  const [currentSplit, setCurrentSplit] = React.useState<
    readonly [number, number] | null
  >(null);
  const handleElementRef = React.useRef<HTMLElement | null>(null);

  const interactedOutside = React.useRef(false);

  const direction = groupContext?.direction ?? "horizontal";
  const step = resizeStep ?? groupContext?.step ?? DEFAULT_PANEL_RESIZE_STEP;

  const getAdjacentPair = React.useCallback(() => {
    if (!groupContext) return null;
    const layout = groupContext.getLayout();
    if (layout.length < 2) return null;

    const el = handleElementRef.current;
    if (!el) return null;
    const group = el.closest("[data-panel-group]");
    if (!group) return null;
    // Scope to this group, not a nested split terminal or another mounted view.
    const children = Array.from(group.children);
    const handles = children.filter(node => node.hasAttribute("data-resize-handle"));
    const panels = children.filter(node => node.hasAttribute("data-panel"));
    const handleIndex = handles.indexOf(el);
    if (handleIndex < 0 || panels.length !== layout.length || handleIndex + 1 >= layout.length) return null;
    const leading = panels[handleIndex];
    const trailing = panels[handleIndex + 1];
    const pairTotal = layout[handleIndex] + layout[handleIndex + 1];
    const min = Math.max(Number(leading.getAttribute("data-resize-min") ?? 0),
      pairTotal - Number(trailing.getAttribute("data-resize-max") ?? 100));
    const max = Math.min(Number(leading.getAttribute("data-resize-max") ?? 100),
      pairTotal - Number(trailing.getAttribute("data-resize-min") ?? 0));
    if (min > max) return null;
    return {
      min, max,
      layout,
      leadingIndex: handleIndex,
      trailingIndex: handleIndex + 1,
    };
  }, [groupContext]);

  const syncCurrentSplit = React.useCallback(() => {
    const pair = getAdjacentPair();
    if (!pair) {
      setCurrentSplit(null);
      return;
    }
    const leading = pair.layout[pair.leadingIndex];
    const trailing = pair.layout[pair.trailingIndex];
    const total = leading + trailing;
    if (total <= 0) {
      setCurrentSplit(null);
      return;
    }
    const leadingPct = Math.round((leading / total) * 100);
    setCurrentSplit([leadingPct, 100 - leadingPct]);
  }, [getAdjacentPair]);

  const applyAdjacentSizes = React.useCallback(
    (nextLeading: number, nextTrailing: number) => {
      if (!groupContext) return;
      const pair = getAdjacentPair();
      if (!pair) return;

      const nextLayout = [...pair.layout];
      // setLayout would otherwise spill a constrained pair's excess into
      // unrelated panels, including the auto-saved left sidebar.
      const clamped = Math.min(pair.max, Math.max(pair.min, nextLeading));
      nextLayout[pair.leadingIndex] = clamped;
      nextLayout[pair.trailingIndex] = nextLeading + nextTrailing - clamped;
      groupContext.setLayout(nextLayout);
      syncCurrentSplit();
    },
    [getAdjacentPair, groupContext, syncCurrentSplit],
  );

  const handleStep = React.useCallback(
    (delta: number) => {
      const pair = getAdjacentPair();
      if (!pair) return;
      const currentLeading = pair.layout[pair.leadingIndex];
      const currentTrailing = pair.layout[pair.trailingIndex];
      const pairTotal = currentLeading + currentTrailing;
      const nextLeading = Math.max(0, Math.min(pairTotal, currentLeading + delta));
      const nextTrailing = Math.max(0, pairTotal - nextLeading);
      applyAdjacentSizes(nextLeading, nextTrailing);
    },
    [applyAdjacentSizes, getAdjacentPair],
  );

  const handlePreset = React.useCallback(
    (leadingRatio: number) => {
      const pair = getAdjacentPair();
      if (!pair) return;
      const pairTotal =
        pair.layout[pair.leadingIndex] + pair.layout[pair.trailingIndex];
      const nextLeading = pairTotal * leadingRatio;
      const nextTrailing = pairTotal - nextLeading;
      applyAdjacentSizes(nextLeading, nextTrailing);
    },
    [applyAdjacentSizes, getAdjacentPair],
  );

  const handleReset = React.useCallback(() => {
    if (onReset) {
      onReset();
      syncCurrentSplit();
      return;
    }
    if (!groupContext) return;
    const pair = getAdjacentPair();
    if (!pair) return;

    const pairTotal =
      pair.layout[pair.leadingIndex] + pair.layout[pair.trailingIndex];
    const initial = groupContext.getInitialLayout();
    if (initial && initial.length === pair.layout.length) {
      const initLeading = initial[pair.leadingIndex];
      const initTrailing = initial[pair.trailingIndex];
      const initTotal = initLeading + initTrailing;
      if (initTotal > 0) {
        const nextLeading = (initLeading / initTotal) * pairTotal;
        applyAdjacentSizes(nextLeading, pairTotal - nextLeading);
        return;
      }
    }
    applyAdjacentSizes(pairTotal / 2, pairTotal / 2);
  }, [applyAdjacentSizes, getAdjacentPair, groupContext, onReset, syncCurrentSplit]);

  const openPopover = React.useCallback(() => {
    if (disabled || !groupContext) return;
    interactedOutside.current = false;
    syncCurrentSplit();
    setOpen(true);
  }, [disabled, groupContext, syncCurrentSplit]);

  const {
    handlePointerDown,
    handleMouseDown,
    handleClick,
    cancelPending,
  } = useClickWithoutDrag({
    onSingleClick: openPopover,
    disabled: Boolean(disabled || !groupContext),
    isOpen: open,
  });

  const isVertical = direction === "vertical";
  const shrinkLabel = isVertical
    ? t("resizePopover.shrinkTopPanel")
    : t("resizePopover.shrinkLeftPanel");
  const expandLabel = isVertical
    ? t("resizePopover.expandTopPanel")
    : t("resizePopover.expandLeftPanel");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor
        virtualRef={handleElementRef as React.RefObject<HTMLElement>}
      />
      <ResizablePrimitivePanelResizeHandle
        data-slot="resizable-handle"
        disabled={disabled}
        aria-label={ariaLabel ?? t("resizePopover.panelTitle")}
        aria-keyshortcuts="Space"
        // Keep mouse activation inside the visible gutter so adjacent scrollbars,
        // terminal selections and edge buttons retain their own pointer events.
        // Touch gets a 30px hit target without widening the 6px visual separator.
        hitAreaMargins={{ fine: 0, coarse: 12 }}
        className={cn(
          // Physical hit box = cursor zone (one change only). Paint a 1px rule in the center.
          "relative z-10 flex shrink-0 items-center justify-center rounded-xs",
          FOCUS_VISIBLE_RING_CLASS,
          // Let a coarse tap reach the same physical target as a coarse drag.
          // No generated hit-area exists for a fine pointer.
          "[@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:inset-y-0 [@media(pointer:coarse)]:after:-inset-x-[12px]",
          "[@media(pointer:coarse)]:data-[panel-group-direction=vertical]:after:inset-x-0 [@media(pointer:coarse)]:data-[panel-group-direction=vertical]:after:-inset-y-[12px]",
          "bg-transparent",
          // Horizontal panel groups → vertical separator
          "w-1.5 cursor-col-resize",
          "before:pointer-events-none before:absolute before:inset-y-0 before:left-1/2",
          "before:w-px before:-translate-x-1/2 before:bg-border before:transition-colors before:duration-150",
          "hover:before:bg-primary active:before:bg-primary",
          "data-[resize-handle-state=drag]:before:bg-primary",
          "focus-visible:before:bg-primary",
          // Vertical panel groups → horizontal separator
          "data-[panel-group-direction=vertical]:h-1.5 data-[panel-group-direction=vertical]:w-full",
          "data-[panel-group-direction=vertical]:cursor-row-resize",
          "data-[panel-group-direction=vertical]:before:inset-x-0 data-[panel-group-direction=vertical]:before:inset-y-auto",
          "data-[panel-group-direction=vertical]:before:top-1/2 data-[panel-group-direction=vertical]:before:left-0",
          "data-[panel-group-direction=vertical]:before:h-px data-[panel-group-direction=vertical]:before:w-full",
          "data-[panel-group-direction=vertical]:before:-translate-y-1/2 data-[panel-group-direction=vertical]:before:translate-x-0",
          "[&[data-panel-group-direction=vertical]>div]:rotate-90",
          className,
        )}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (!event.defaultPrevented && event.key === " " && !event.repeat && !disabled) {
            event.preventDefault();
            event.stopPropagation();
            const element: unknown = event.currentTarget;
            if (!(element instanceof HTMLElement)) return;
            handleElementRef.current = element;
            openPopover();
          }
        }}
        onPointerDownCapture={(e) => {
          handleElementRef.current = e.currentTarget as unknown as HTMLElement;
          handlePointerDown(e);
          onPointerDownCapture?.(e);
        }}
        onMouseDown={(e) => {
          handleElementRef.current = e.currentTarget as unknown as HTMLElement;
          handleMouseDown(e);
          onMouseDown?.(e);
        }}
        onClickCapture={(e) => {
          handleElementRef.current = e.currentTarget as unknown as HTMLElement;
          handleClick(e.detail);
          onClickCapture?.(e);
        }}
        onDoubleClick={(e) => {
          cancelPending();
          setOpen(false);
          onDoubleClick?.(e);
        }}
        {...props}
      >
        {withHandle && (
          <div className="bg-border z-10 flex h-4 w-3 items-center justify-center rounded-xs border border-border">
            <GripVerticalIcon className="size-2.5" />
          </div>
        )}
      </ResizablePrimitivePanelResizeHandle>
      {open && (
        <PopoverContent
          side={isVertical ? "bottom" : "right"}
          align="center"
          sideOffset={8}
          aria-label={t("resizePopover.panelTitle")}
          className="w-auto min-w-[216px] p-2.5"
          onClick={(e) => e.stopPropagation()}
          onInteractOutside={() => { interactedOutside.current = true; }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!interactedOutside.current) handleElementRef.current?.focus();
          }}
        >
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium text-foreground">
                {t("resizePopover.panelTitle")}
              </span>
              {currentSplit && (
                <span
                  aria-live="polite"
                  className="text-[11px] font-mono text-muted-foreground"
                >
                  {t("resizePopover.currentSplit", {
                    leading: currentSplit[0],
                    trailing: currentSplit[1],
                  })}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className={cn(RESIZE_POPOVER_BUTTON_CLASS, "flex-1")}
                aria-label={shrinkLabel}
                onClick={() => handleStep(-step)}
              >
                {isVertical ? (
                  <ChevronUp className="size-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <ChevronLeft className="size-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>{t("resizePopover.shrink")}</span>
              </button>
              <button
                type="button"
                className={cn(RESIZE_POPOVER_BUTTON_CLASS, "flex-1")}
                aria-label={expandLabel}
                onClick={() => handleStep(step)}
              >
                <span>{t("resizePopover.expand")}</span>
                {isVertical ? (
                  <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
                )}
              </button>
            </div>
            <div className="flex items-center gap-1.5">
              {SPLIT_PRESETS.map(([leading, trailing]) => (
                <button
                  key={`${leading}-${trailing}`}
                  type="button"
                  className={cn(RESIZE_POPOVER_BUTTON_CLASS, "px-1.5 font-mono")}
                  aria-label={t("resizePopover.setSplitPreset", {
                    leading,
                    trailing,
                  })}
                  onClick={() => handlePreset(leading / 100)}
                >
                  {`${leading}/${trailing}`}
                </button>
              ))}
              <button
                type="button"
                className={RESIZE_POPOVER_BUTTON_CLASS}
                aria-label={t("resizePopover.resetPanels")}
                onClick={handleReset}
              >
                <RotateCcw className="size-3 shrink-0" aria-hidden="true" />
                <span>{t("resizePopover.reset")}</span>
              </button>
            </div>
          </div>
        </PopoverContent>
      )}
    </Popover>
  );
}

export { ResizablePanelGroup, ResizablePanel, ResizableHandle };
