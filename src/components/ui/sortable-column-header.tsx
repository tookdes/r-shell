import React from 'react';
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
  onResizeMouseDown?: (e: React.MouseEvent) => void;
  onResizeStep?: (delta: number) => void;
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
  onResizeMouseDown,
  onResizeStep,
  resizeHandleClassName,
  resizeHandleChildren,
}: SortableColumnHeaderProps) {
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
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      onResizeStep(-step);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      onResizeStep(step);
    }
  };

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
        // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- WAI-ARIA window splitter pattern uses focusable role="separator"
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={resizeLabel}
          aria-valuenow={resizeValueNow}
          aria-valuemin={resizeValueMin}
          aria-valuemax={resizeValueMax}
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- WAI-ARIA window splitter pattern uses focusable role="separator"
          tabIndex={0}
          className={cn(
            'cursor-col-resize focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:bg-primary/40',
            resizeHandleClassName,
          )}
          onMouseDown={onResizeMouseDown}
          onKeyDown={handleResizeKeyDown}
        >
          {resizeHandleChildren}
        </div>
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
