export type LogLevel = "error" | "warn" | "info" | "debug" | "trace" | "unknown";

export interface LogLevelStyle {
  bg: string;
  text: string;
  badge: string;
}

export const LOG_LEVELS: LogLevel[] = ["error", "warn", "info", "debug", "trace"];

export const LOG_LEVEL_STYLES: Record<LogLevel, LogLevelStyle> = {
  error: {
    bg: "bg-status-error-row",
    text: "text-status-error-fg",
    badge: "bg-status-error-bg text-status-error-fg border-status-error-border",
  },
  warn: {
    bg: "bg-status-caution-row",
    text: "text-status-caution-fg",
    badge: "bg-status-caution-bg text-status-caution-fg border-status-caution-border",
  },
  info: {
    bg: "bg-status-info-row",
    text: "text-status-info-fg",
    badge: "bg-status-info-bg text-status-info-fg border-status-info-border",
  },
  debug: {
    bg: "bg-status-neutral-row",
    text: "text-status-neutral-fg",
    badge: "bg-status-neutral-bg text-status-neutral-fg border-status-neutral-border",
  },
  trace: {
    bg: "bg-status-trace-row",
    text: "text-status-trace-fg",
    badge: "bg-status-trace-bg text-status-trace-fg border-status-trace-border",
  },
  unknown: {
    bg: "",
    text: "text-foreground",
    badge: "bg-muted text-muted-foreground border-border",
  },
};

export const LOG_LEVEL_LABELS: Record<LogLevel, string> = {
  error: "E",
  warn: "W",
  info: "I",
  debug: "D",
  trace: "T",
  unknown: "?",
};

/**
 * Returns the semantic text color utility class for a raw log line based on
 * keyword matching (used by the lightweight log viewer).
 */
export function getLogLineTextClass(line: string): string {
  const lowerLine = line.toLowerCase();
  if (lowerLine.includes("error") || lowerLine.includes("err")) {
    return LOG_LEVEL_STYLES.error.text;
  }
  if (lowerLine.includes("warn") || lowerLine.includes("warning")) {
    return LOG_LEVEL_STYLES.warn.text;
  }
  if (lowerLine.includes("info")) {
    return LOG_LEVEL_STYLES.info.text;
  }
  if (lowerLine.includes("debug")) {
    return LOG_LEVEL_STYLES.debug.text;
  }
  if (lowerLine.includes("trace")) {
    return LOG_LEVEL_STYLES.trace.text;
  }
  return LOG_LEVEL_STYLES.unknown.text;
}
