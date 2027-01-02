"use client";

import * as React from "react";
import { ResponsiveContainer } from "recharts";

import { cn } from "./utils";

type AccessibleChartNameProps =
  | { "aria-label": string; "aria-labelledby"?: string }
  | { "aria-labelledby": string; "aria-label"?: string };

export type AccessibleChartFrameProps = Omit<
  React.ComponentProps<"div">,
  "children" | "aria-label" | "aria-labelledby" | "aria-describedby"
> &
  AccessibleChartNameProps & {
    summary: string;
    "aria-describedby"?: string;
    width?: React.ComponentProps<typeof ResponsiveContainer>["width"];
    height?: React.ComponentProps<typeof ResponsiveContainer>["height"];
    children: React.ComponentProps<typeof ResponsiveContainer>["children"];
  };

function AccessibleChartFrame({
  className,
  summary,
  width = "100%",
  height = "100%",
  children,
  "aria-describedby": ariaDescribedBy,
  ...props
}: AccessibleChartFrameProps) {
  const summaryId = React.useId();
  const describedBy = ariaDescribedBy
    ? `${summaryId} ${ariaDescribedBy}`
    : summaryId;

  return (
    <div
      data-slot="accessible-chart-frame"
      role="img"
      aria-describedby={describedBy}
      className={cn("relative", className)}
      {...props}
    >
      <div
        data-slot="accessible-chart-canvas"
        aria-hidden="true"
        className="h-full w-full"
      >
        <ResponsiveContainer width={width} height={height}>
          {children}
        </ResponsiveContainer>
      </div>
      <p id={summaryId} className="sr-only">
        {summary}
      </p>
    </div>
  );
}

export { AccessibleChartFrame };
