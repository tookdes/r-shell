import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  announce as announceLive,
  type AnnouncementPoliteness,
  type AnnounceOptions,
} from "@/lib/live-announcer";

export interface UseStatusAnnouncerOptions {
  /** Default debounce delay in ms for `announceDebounced` (default: 300ms). */
  debounceMs?: number;
  /** Default minimum interval in ms for throttled progress announcements (default: 1500ms). */
  throttleMs?: number;
  /** Ascending percentage milestones to announce during progress updates (default: [25, 50, 75]). */
  milestones?: readonly number[];
}

export interface DebouncedAnnounceOptions extends AnnounceOptions {
  /** Override debounce delay in ms for this announcement. */
  debounceMs?: number;
}

export interface ProgressAnnounceOptions {
  /** Identifier used to track milestones and throttle progress updates independently. */
  key?: string;
  /** Override minimum interval in ms between milestone announcements. */
  throttleMs?: number;
  /** Override percentage milestones for this call. */
  milestones?: readonly number[];
}

export interface StatusAnnouncer {
  /** Immediately announce a message through the shared live announcer. */
  announce: (
    message: string,
    options?: AnnouncementPoliteness | AnnounceOptions,
  ) => void;
  /** Immediately announce a polite status message (`role="status"`). */
  announcePolite: (
    message: string,
    options?: Omit<AnnounceOptions, "politeness">,
  ) => void;
  /** Immediately announce an assertive alert message (`role="alert"`). */
  announceAssertive: (
    message: string,
    options?: Omit<AnnounceOptions, "politeness">,
  ) => void;
  /** Debounce rapid updates (such as filter typing) into a single announcement. */
  announceDebounced: (
    message: string,
    options?: DebouncedAnnounceOptions,
  ) => void;
  /** Announce only when `transitionKey` changes from the previously announced transition. */
  announceTransition: (
    transitionKey: string,
    message: string,
    options?: AnnouncementPoliteness | AnnounceOptions,
  ) => void;
  /** Announce polite progress updates only when crossing configured percentage milestones. */
  announceProgress: (
    percent: number,
    formatMessage: (milestone: number) => string,
    options?: ProgressAnnounceOptions,
  ) => void;
  /** Reset deduplicated transition history so the next transition announces again. */
  resetTransitions: () => void;
  /** Reset tracked progress milestones for a specific key or all keys. */
  resetProgress: (key?: string) => void;
  /** Cancel any pending debounced announcement. */
  cancelPending: () => void;
}

const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_THROTTLE_MS = 1500;
const DEFAULT_MILESTONES: readonly number[] = [25, 50, 75];
const DEFAULT_PROGRESS_KEY = "__default__";

export function useStatusAnnouncer(
  options?: UseStatusAnnouncerOptions,
): StatusAnnouncer {
  const defaultDebounceMs = options?.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const defaultThrottleMs = options?.throttleMs ?? DEFAULT_THROTTLE_MS;
  const defaultMilestones = options?.milestones ?? DEFAULT_MILESTONES;

  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTransitionKeyRef = useRef<string | null>(null);
  const lastMilestoneByKeyRef = useRef(new Map<string, { milestone: number; at: number }>());

  const cancelPending = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      cancelPending();
    };
  }, [cancelPending]);

  const announce = useCallback(
    (message: string, callOptions?: AnnouncementPoliteness | AnnounceOptions) => {
      announceLive(message, callOptions);
    },
    [],
  );

  const announcePolite = useCallback(
    (message: string, callOptions?: Omit<AnnounceOptions, "politeness">) => {
      announceLive(message, { ...callOptions, politeness: "polite" });
    },
    [],
  );

  const announceAssertive = useCallback(
    (message: string, callOptions?: Omit<AnnounceOptions, "politeness">) => {
      announceLive(message, { ...callOptions, politeness: "assertive" });
    },
    [],
  );

  const announceDebounced = useCallback(
    (message: string, callOptions?: DebouncedAnnounceOptions) => {
      cancelPending();
      const trimmed = message.trim();
      if (!trimmed) return;

      const delay = callOptions?.debounceMs ?? defaultDebounceMs;
      const announceOpts: AnnounceOptions = {
        politeness: callOptions?.politeness ?? "polite",
        throttleKey: callOptions?.throttleKey,
        throttleMs: callOptions?.throttleMs,
      };

      if (delay <= 0) {
        announceLive(trimmed, announceOpts);
        return;
      }

      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        announceLive(trimmed, announceOpts);
      }, delay);
    },
    [cancelPending, defaultDebounceMs],
  );

  const announceTransition = useCallback(
    (
      transitionKey: string,
      message: string,
      callOptions?: AnnouncementPoliteness | AnnounceOptions,
    ) => {
      if (lastTransitionKeyRef.current === transitionKey) return;
      const trimmed = message.trim();
      lastTransitionKeyRef.current = transitionKey;
      if (!trimmed) return;
      announceLive(trimmed, callOptions ?? "polite");
    },
    [],
  );

  const announceProgress = useCallback(
    (
      percent: number,
      formatMessage: (milestone: number) => string,
      callOptions?: ProgressAnnounceOptions,
    ) => {
      if (!Number.isFinite(percent)) return;

      const key = callOptions?.key ?? DEFAULT_PROGRESS_KEY;
      const milestones = callOptions?.milestones ?? defaultMilestones;
      const throttleMs = callOptions?.throttleMs ?? defaultThrottleMs;

      let reachedMilestone = 0;
      for (const milestone of milestones) {
        if (percent >= milestone && milestone > reachedMilestone) {
          reachedMilestone = milestone;
        }
      }

      if (reachedMilestone <= 0) return;

      const previous = lastMilestoneByKeyRef.current.get(key);
      const now = Date.now();
      if (previous && (reachedMilestone <= previous.milestone || now - previous.at < throttleMs)) return;

      // A suppressed milestone may still be announced on a later update.
      // Keep throttling local to this operation so reset and concurrent dialogs are independent.
      lastMilestoneByKeyRef.current.set(key, { milestone: reachedMilestone, at: now });
      announceLive(formatMessage(reachedMilestone), 'polite');
    },
    [defaultMilestones, defaultThrottleMs],
  );

  const resetTransitions = useCallback(() => {
    lastTransitionKeyRef.current = null;
  }, []);

  const resetProgress = useCallback((key?: string) => {
    if (key === undefined) {
      lastMilestoneByKeyRef.current.clear();
    } else {
      lastMilestoneByKeyRef.current.delete(key);
    }
  }, []);

  return useMemo(
    () => ({
      announce,
      announcePolite,
      announceAssertive,
      announceDebounced,
      announceTransition,
      announceProgress,
      resetTransitions,
      resetProgress,
      cancelPending,
    }),
    [
      announce,
      announcePolite,
      announceAssertive,
      announceDebounced,
      announceTransition,
      announceProgress,
      resetTransitions,
      resetProgress,
      cancelPending,
    ],
  );
}
