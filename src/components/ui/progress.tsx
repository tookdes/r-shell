"use client";

import * as React from "react";
import * as ProgressPrimitive from "@radix-ui/react-progress";

import { cn } from "./utils";

type AccessibleNameProps =
  | { "aria-label": string; "aria-labelledby"?: string }
  | { "aria-labelledby": string; "aria-label"?: string };

export type ProgressProps = Omit<
  React.ComponentProps<typeof ProgressPrimitive.Root>,
  "aria-label" | "aria-labelledby"
> &
  AccessibleNameProps;

function Progress({
  className,
  value,
  max,
  ...props
}: ProgressProps) {
  const resolvedMax =
    typeof max === "number" && Number.isFinite(max) && max > 0 ? max : 100;
  const normalizedValue =
    typeof value === "number" && Number.isFinite(value)
      ? Math.min(resolvedMax, Math.max(0, value))
      : value === null || value === undefined
        ? value
        : null;
  const percentage =
    typeof normalizedValue === "number"
      ? (normalizedValue / resolvedMax) * 100
      : 0;

  return (
    <ProgressPrimitive.Root
      data-slot="progress"
      value={normalizedValue}
      max={resolvedMax}
      className={cn(
        "bg-primary/20 relative h-2 w-full overflow-hidden rounded-full",
        className,
      )}
      {...props}
    >
      <ProgressPrimitive.Indicator
        data-slot="progress-indicator"
        className="bg-primary h-full w-full flex-1 transition-all"
        style={{ transform: `translateX(-${100 - percentage}%)` }}
      />
    </ProgressPrimitive.Root>
  );
}

export { Progress };
