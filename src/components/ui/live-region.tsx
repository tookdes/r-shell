import * as React from "react";
import type { AnnouncementPoliteness } from "@/lib/live-announcer";

import { cn } from "./utils";

export interface LiveRegionProps extends React.ComponentProps<"div"> {
  /**
   * Announcement urgency level.
   * - `"polite"` renders `role="status"` and `aria-live="polite"` (WCAG ARIA22).
   * - `"assertive"` renders `role="alert"` and `aria-live="assertive"` (WCAG ARIA19).
   */
  politeness?: AnnouncementPoliteness;
  /** Whether assistive technologies should announce the entire region as a unit (default: `true`). */
  atomic?: boolean;
  /** Visually hide the live region while keeping it mounted for screen readers. */
  visuallyHidden?: boolean;
}

/**
 * A stable, pre-mounted ARIA live region container.
 *
 * Always keep this component mounted in the DOM before inserting or updating
 * status text so VoiceOver, NVDA, and JAWS reliably observe changes.
 */
function LiveRegion({
  politeness = "polite",
  atomic = true,
  visuallyHidden = false,
  className,
  children,
  ...props
}: LiveRegionProps) {
  return (
    <div
      data-slot="live-region"
      role={politeness === "assertive" ? "alert" : "status"}
      aria-live={politeness}
      aria-atomic={atomic}
      className={cn(visuallyHidden && "sr-only", className)}
      {...props}
    >
      {children}
    </div>
  );
}

export { LiveRegion };
