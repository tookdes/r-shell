import React from 'react';
import { ChevronLeft, ChevronRight, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Popover, PopoverAnchor, PopoverContent } from './popover';
import {
  RESIZE_POPOVER_BUTTON_CLASS,
  useClickWithoutDrag,
} from './resize-popover';
import { cn } from './utils';

export interface SortableColumnHeaderProps {
  as?: 'th' | 'div';
  label: string;
  sortDirection?: 'asc' | 'desc' | null;
  onSort?: () => void;
  sortIcon?: React.ReactNode;
  align?: 'left' | 'right';
  className?: string;
  buttonClassName?: string;
  style?: React.CSSProperties;
  resizable?: boolean;
  resizeLabel?: string;
  resizeValueNow?: number;
  resizeValueMin?: number;
  resizeValueMax?: number;
  resizeStep?: number;
  resizeInverted?: boolean;
  onResizeMouseDown?: (e: React.MouseEvent) => void;
  onResizeStep?: (delta: number) => void;
  onResizeReset?: () => void;
  resizeHandleClassName?: string;
  resizeHandleChildren?: React.ReactNode;
}

export function SortableColumnHeader({
  as = 'div',
  label,
  sortDirection = null,
  onSort,
  sortIcon,
  align = 'left',
  className,
  buttonClassName,
  style,
  resizable = false,
  resizeLabel,
  resizeValueNow,
  resizeValueMin = 40,
  resizeValueMax = 800,
  resizeStep = 10,
  resizeInverted = false,
  onResizeMouseDown,
  onResizeStep,
  onResizeReset,
  resizeHandleClassName,
  resizeHandleChildren,
}: SortableColumnHeaderProps) {
  const { t } = useTranslation();
  const [resizePopoverOpen, setResizePopoverOpen] = React.useState(false);
  const separatorRef = React.useRef<HTMLDivElement | null>(null);

  const interactedOutside = React.useRef(false);
  const openPopover = () => { interactedOutside.current = false; setResizePopoverOpen(true); };

  const canOpenResizePopover = Boolean(resizable && onResizeStep);

  const {
    handlePointerDown,
    handleMouseDown,
    handleClick,
  } = useClickWithoutDrag({
    onSingleClick: openPopover,
    disabled: !canOpenResizePopover,
    isOpen: resizePopoverOpen,
  });

  const ariaSort: React.AriaAttributes['aria-sort'] = onSort
    ? sortDirection === 'asc'
      ? 'ascending'
      : sortDirection === 'desc'
        ? 'descending'
        : 'none'
    : undefined;

  const handleResizeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!onResizeStep) return;
    const step = e.shiftKey ? resizeStep * 2 : resizeStep;
    if (e.key === ' ' && !e.repeat) {
      e.preventDefault();
      e.stopPropagation();
      openPopover();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      onResizeStep(-step);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      onResizeStep(step);
    }
  };

  const popoverTitle = resizeLabel ?? t('resizePopover.columnTitle');
  const isAtMin =
    resizeValueNow !== undefined && resizeValueNow <= resizeValueMin;
  const isAtMax =
    resizeValueNow !== undefined && resizeValueNow >= resizeValueMax;

  const innerContent = (
    <>
      {onSort ? (
        <button
          type="button"
          onClick={onSort}
          className={cn(
            'inline-flex w-full items-center bg-transparent border-0 p-0 text-inherit cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset rounded-sm',
            align === 'right' ? 'justify-end' : 'justify-start',
            buttonClassName,
          )}
        >
          <span>{label}</span>
          {sortIcon}
        </button>
      ) : (
        <span
          className={cn(
            'inline-flex w-full items-center',
            align === 'right' ? 'justify-end' : 'justify-start',
          )}
        >
          {label}
        </span>
      )}
      {resizable && (
        <Popover open={resizePopoverOpen} onOpenChange={setResizePopoverOpen}>
          <PopoverAnchor
            virtualRef={separatorRef as React.RefObject<HTMLElement>}
          />
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- WAI-ARIA window splitter pattern uses focusable role="separator" */}
          <div
            ref={separatorRef}
            role="separator"
            aria-keyshortcuts={canOpenResizePopover ? 'Space' : undefined}
            aria-orientation="vertical"
            aria-label={resizeLabel}
            aria-valuenow={resizeValueNow}
            aria-valuemin={resizeValueMin}
            aria-valuemax={resizeValueMax}
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- WAI-ARIA window splitter pattern uses focusable role="separator"
            tabIndex={0}
            className={cn(
              'cursor-col-resize focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:bg-primary/40',
              '[@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:inset-y-0 [@media(pointer:coarse)]:after:-inset-x-[9px]',
              resizeHandleClassName,
            )}
            onPointerDown={(e) => {
              handlePointerDown(e);
            }}
            onMouseDown={(e) => {
              handleMouseDown(e);
              onResizeMouseDown?.(e);
            }}
            onClick={(e) => {
              e.stopPropagation();
              handleClick(e.detail);
            }}
            onKeyDown={handleResizeKeyDown}
          >
            {resizeHandleChildren}
          </div>
          {resizePopoverOpen && (
            <PopoverContent
              side="bottom"
              align="center"
              sideOffset={6}
              aria-label={popoverTitle}
              className="w-auto min-w-[200px] p-2.5"
              onClick={(e) => e.stopPropagation()}
              onInteractOutside={() => { interactedOutside.current = true; }}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                if (!interactedOutside.current) separatorRef.current?.focus();
              }}
            >
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-medium text-foreground">
                    {popoverTitle}
                  </span>
                  {resizeValueNow !== undefined && (
                    <span
                      aria-live="polite"
                      className="text-[11px] font-mono text-muted-foreground"
                    >
                      {t('resizePopover.currentWidth', {
                        width: Math.round(resizeValueNow),
                      })}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isAtMin}
                    className={RESIZE_POPOVER_BUTTON_CLASS}
                    aria-label={t('resizePopover.narrowColumn', {
                      label: popoverTitle,
                    })}
                    onClick={() =>
                      onResizeStep?.(resizeInverted ? resizeStep : -resizeStep)
                    }
                  >
                    <ChevronLeft
                      className="size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>{t('resizePopover.narrower')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={isAtMax}
                    className={RESIZE_POPOVER_BUTTON_CLASS}
                    aria-label={t('resizePopover.widenColumn', {
                      label: popoverTitle,
                    })}
                    onClick={() =>
                      onResizeStep?.(resizeInverted ? -resizeStep : resizeStep)
                    }
                  >
                    <span>{t('resizePopover.wider')}</span>
                    <ChevronRight
                      className="size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                  </button>
                  {onResizeReset && (
                    <button
                      type="button"
                      className={RESIZE_POPOVER_BUTTON_CLASS}
                      aria-label={t('resizePopover.resetColumn', {
                        label: popoverTitle,
                      })}
                      onClick={onResizeReset}
                    >
                      <RotateCcw
                        className="size-3 shrink-0"
                        aria-hidden="true"
                      />
                      <span>{t('resizePopover.reset')}</span>
                    </button>
                  )}
                </div>
              </div>
            </PopoverContent>
          )}
        </Popover>
      )}
    </>
  );

  if (as === 'th') {
    return (
      <th
        aria-sort={ariaSort}
        className={cn('relative select-none', className)}
        style={style}
      >
        {innerContent}
      </th>
    );
  }

  return (
    <div
      role="columnheader"
      aria-sort={ariaSort}
      className={cn('relative flex items-center select-none', className)}
      style={style}
    >
      {innerContent}
    </div>
  );
}
