/**
 * Log Monitor — Business-grade log viewer
 *
 * Inspired by Datadog Log Explorer / Grafana Loki / Kibana:
 *  • Multi-source: log files, journalctl services, Docker containers, custom paths
 *  • Level filter chips (ERROR / WARN / INFO / DEBUG / TRACE)
 *  • Regex search with match highlighting
 *  • Line numbers + parsed timestamps + level badges
 *  • Live tail with configurable refresh interval
 *  • Level statistics in status bar
 *  • Download support
 */

import React, {
  useState,
  useEffect,
  useRef,
  useMemo,
  useCallback,
} from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { toast } from "sonner";
import {
  Search,
  RefreshCw,
  Download,
  Plus,
  X,
  Lock,
  Unlock,
  FileText,
  ScrollText,
  Container,
  FolderOpen,
  Play,
  Pause,
  ChevronDown,
  AlertCircle,
} from "lucide-react";
import { Button } from "./ui/button";
import { IconButton } from "./ui/icon-button";
import { IconToggle } from "./ui/icon-toggle";
import { Input } from "./ui/input";
import { useStatusAnnouncer } from "@/hooks/use-status-announcer";
import {
  type LogLevel,
  LOG_LEVELS,
  LOG_LEVEL_LABELS,
  LOG_LEVEL_STYLES,
} from "@/lib/log-level-styles";
import { FOCUS_VISIBLE_RING_CLASS } from "./ui/utils";

import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "./ui/select";
import { Separator } from "./ui/separator";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  TooltipProvider,
} from "./ui/tooltip";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "./ui/popover";
import { cn } from "@/lib/utils";

// ── Types ──

interface LogMonitorProps {
  connectionId?: string;
  /** When set, auto-add this file path as a custom source and select it */
  externalLogPath?: string;
  /** Increment to re-trigger loading the same externalLogPath */
  externalLogPathKey?: number;
  /** Visible sidebar tab; hidden panels retain state but stop remote work. */
  active?: boolean;
  /** Retry signal for discovery while a connection is finishing setup. */
  connectionStatus?: 'connected' | 'connecting' | 'disconnected' | 'pending';
}

interface LogSource {
  id: string;
  name: string;
  source_type: "file" | "journal" | "docker";
  path: string;
  category: string;
  size_human?: string;
}

interface LogSourcesResponse {
  success: boolean;
  sources: LogSource[];
  error?: string;
}

interface ParsedLogLine {
  lineNumber: number;
  raw: string;
  level: LogLevel;
  timestamp?: string;
  message: string;
}

// ── Constants ──

const LEVEL_COLORS = LOG_LEVEL_STYLES;
const LEVEL_LABELS = LOG_LEVEL_LABELS;

const LINE_COUNT_OPTIONS = [50, 100, 200, 500, 1000];
const MAX_DISCOVERY_ATTEMPTS = 4;
const RETRY_BASE_MS = 1500;
const REFRESH_INTERVALS = [1, 2, 3, 5, 10] as const;

// ── Utility Functions ──

/** Detect log level from a raw log line */
function detectLevel(line: string): LogLevel {
  const lower = line.toLowerCase();
  if (/\b(error|err\b|fatal|crit(?:ical)?|panic|exception|fail(?:ed|ure)?)\b/.test(lower))
    return "error";
  if (/\b(warn(?:ing)?)\b/.test(lower)) return "warn";
  if (/\b(info|notice)\b/.test(lower)) return "info";
  if (/\b(debug|dbg)\b/.test(lower)) return "debug";
  if (/\b(trace|verbose)\b/.test(lower)) return "trace";
  return "unknown";
}

/** Extract timestamp from common log formats */
function extractTimestamp(line: string): { timestamp?: string; rest: string } {
  // ISO format: 2024-01-15T10:30:01.123Z or 2024-01-15 10:30:01
  const isoMatch = line.match(
    /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s+(.*)$/
  );
  if (isoMatch) {
    return { timestamp: isoMatch[1], rest: isoMatch[2] };
  }

  // Syslog format: Jan 15 10:30:01
  const syslogMatch = line.match(
    /^([A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})\s+(.*)$/
  );
  if (syslogMatch) {
    return { timestamp: syslogMatch[1], rest: syslogMatch[2] };
  }

  // Brackets format: [2024-01-15 10:30:01]
  const bracketMatch = line.match(
    /^\[(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?)\]\s*(.*)$/
  );
  if (bracketMatch) {
    return { timestamp: bracketMatch[1], rest: bracketMatch[2] };
  }

  // Time only: 10:30:01 or 10:30:01.123
  const timeMatch = line.match(
    /^(\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+(.*)$/
  );
  if (timeMatch) {
    return { timestamp: timeMatch[1], rest: timeMatch[2] };
  }

  return { rest: line };
}

/** Parse raw lines into structured log entries */
function parseLogLines(rawLines: string[]): ParsedLogLine[] {
  return rawLines
    .filter((line) => line.trim().length > 0)
    .map((line, i) => {
      const level = detectLevel(line);
      const { timestamp, rest } = extractTimestamp(line);
      return {
        lineNumber: i + 1,
        raw: line,
        level,
        timestamp,
        message: rest,
      };
    });
}

/** Group log sources by type for the dropdown */
function groupSources(sources: LogSource[]) {
  const groups: Record<string, LogSource[]> = {};
  for (const src of sources) {
    const key = src.source_type;
    if (!groups[key]) groups[key] = [];
    groups[key].push(src);
  }
  return groups;
}

const SOURCE_TYPE_LABELS: Record<string, { icon: React.ReactNode; label: string }> = {
  file: { icon: <FileText className="h-3 w-3 inline mr-1" />, label: "Log Files" },
  journal: { icon: <ScrollText className="h-3 w-3 inline mr-1" />, label: "Services (journalctl)" },
  docker: { icon: <Container className="h-3 w-3 inline mr-1" />, label: "Containers (docker)" },
};

// ── Component ──

export function LogMonitor({
  connectionId,
  externalLogPath,
  externalLogPathKey,
  active = true,
  connectionStatus = 'connected',
}: LogMonitorProps) {
  const { t } = useTranslation();
  const intervalLabel = (seconds: number) => t('logMonitor.intervalSeconds', { seconds });
  // Source state
  const [sources, setSources] = useState<LogSource[]>([]);
  const [selectedSourceId, setSelectedSourceId] = useState("");
  const [customPath, setCustomPath] = useState("");
  const [showCustomInput, setShowCustomInput] = useState(false);
  const customPathInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // This field opens only after the user explicitly chooses "Add custom path".
    if (showCustomInput) customPathInputRef.current?.focus();
  }, [showCustomInput]);
  const [isDiscovering, setIsDiscovering] = useState(false);

  // Log data state
  const [rawLines, setRawLines] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(false);

  // Filter state
  const [searchTerm, setSearchTerm] = useState("");
  const [isRegex, setIsRegex] = useState(false);
  const [activeFilters, setActiveFilters] = useState<Set<LogLevel>>(new Set());
  const [lineCount, setLineCount] = useState(200);

  // Auto-refresh state
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [refreshInterval, setRefreshInterval] = useState(3);

  // Scroll state
  const [scrollLocked, setScrollLocked] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastScrollTop = useRef(0);
  const currentConnectionRef = useRef(connectionId);
  const externalSourceForRef = useRef(new Map<string, LogSource>());
  const selectionBelongsToHost = currentConnectionRef.current === connectionId;
  const discoveredForRef = useRef<string | null>(null);
  const attemptRef = useRef(0);
  const [retryNonce, setRetryNonce] = useState(0);
  const announcer = useStatusAnnouncer({ debounceMs: 300 });
  const wasLoadingRef = useRef(false);
  const emptyReadRef = useRef<{ host: string; source: string } | null>(null);

  // ── Source discovery ──

  const discoverSources = useCallback(async (): Promise<boolean> => {
    if (!connectionId) return false;
    setIsDiscovering(true);
    try {
      const result = await invoke<LogSourcesResponse>("discover_log_sources", {
        connectionId,
      });
      if (currentConnectionRef.current !== connectionId) return true;

      if (result.success) {
        setSources((prev) => [
          ...result.sources,
          ...prev.filter((s) => s.category === "custom" && !result.sources.some((r) => r.id === s.id)),
        ]);
        if (result.sources.length === 0) {
          toast.info(t('logMonitor.noSourcesDiscovered'));
        }
        return true;
      } else if (result.error && (
        result.error.includes('Connection not found') ||
        result.error.includes('Session not found')
      )) {
        // Transient: the SSH session was just created and may not be fully
        // initialized yet. Silently skip — the user can rediscover later.
        console.debug('[LogMonitor] Session not ready yet, skipping source discovery:', result.error);
        return false;
      } else {
        toast.error(t('logMonitor.failedToDiscoverSources'), {
          description: result.error,
        });
        return true;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Connection not found') || msg.includes('Session not found')) {
        console.debug('[LogMonitor] Session not ready yet, skipping source discovery:', msg);
        return false;
      } else {
        toast.error(t('logMonitor.failedToDiscoverSources'), {
          description: msg,
        });
        return true;
      }
    } finally {
      setIsDiscovering(false);
    }
  }, [connectionId]);

  // Discover only while visible. If the backend session is not ready yet,
  // retry with a short bounded backoff rather than leaving the panel empty.
  useEffect(() => {
    if (!connectionId || !active) return;
    if (discoveredForRef.current === connectionId) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    void (async () => {
      const done = await discoverSources();
      if (cancelled) return;
      if (done) {
        discoveredForRef.current = connectionId;
        attemptRef.current = 0;
        return;
      }
      if (attemptRef.current >= MAX_DISCOVERY_ATTEMPTS) return;
      attemptRef.current += 1;
      timer = setTimeout(
        () => setRetryNonce((n) => n + 1),
        attemptRef.current * RETRY_BASE_MS,
      );
    })();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [connectionId, active, connectionStatus, retryNonce, discoverSources]);

  // Sources and loaded lines belong to the active connection. Reset them on a
  // host switch, but keep the user's filters and refresh preferences.
  useEffect(() => {
    if (currentConnectionRef.current === connectionId) return;
    currentConnectionRef.current = connectionId;
    discoveredForRef.current = null;
    attemptRef.current = 0;
    setRetryNonce(0);
    const remembered = connectionId ? externalSourceForRef.current.get(connectionId) : undefined;
    setSources(remembered ? [remembered] : []);
    setSelectedSourceId(remembered?.id ?? "");
    setRawLines([]);
  }, [connectionId]);

  // ── Find selected source ──
  const selectedSource = useMemo(
    () => sources.find((s) => s.id === selectedSourceId) ?? null,
    [sources, selectedSourceId]
  );

  // ── Load log content ──

  const loadLog = useCallback(
    async (isAutoRefresh = false) => {
      if (!connectionId || !selectedSourceId || !selectionBelongsToHost) return;

      // Determine source type and path
      let sourceType = "file";
      let path = selectedSourceId;

      if (selectedSourceId.startsWith("custom:")) {
        sourceType = "custom";
        path = selectedSourceId.replace("custom:", "");
      } else if (selectedSource) {
        sourceType = selectedSource.source_type;
        path = selectedSource.path;
      }

      if (!isAutoRefresh) {
        emptyReadRef.current = null;
        setIsLoading(true);
      }

      try {
        const requestedFor = connectionId;
        const result = await invoke<{
          success: boolean;
          output?: string;
          error?: string;
        }>("read_log", {
          connectionId,
          sourceType,
          path,
          lines: lineCount,
        });

        if (currentConnectionRef.current !== requestedFor) return;

        if (result.success && typeof result.output === "string") {
          const _prevScrollHeight = scrollRef.current?.scrollHeight ?? 0;
          const wasAtBottom = scrollRef.current
            ? scrollRef.current.scrollHeight -
                scrollRef.current.scrollTop -
                scrollRef.current.clientHeight <
              50
            : true;

          if (!result.output && !isAutoRefresh) {
            emptyReadRef.current = { host: requestedFor, source: selectedSourceId };
          }
          setRawLines(result.output ? result.output.split("\n") : []);

          // Auto-scroll to bottom if locked
          if (scrollLocked || wasAtBottom) {
            requestAnimationFrame(() => {
              if (scrollRef.current) {
                scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
              }
            });
          }
        } else if (!isAutoRefresh) {
          toast.error(t('logMonitor.failedToLoadLog'), {
            description: result.error ?? t('logMonitor.unknownError'),
          });
        }
      } catch (err) {
        if (!isAutoRefresh) {
          toast.error(t('logMonitor.failedToLoadLog'), {
            description: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        if (!isAutoRefresh) setIsLoading(false);
      }
    },
    [connectionId, selectedSourceId, selectedSource, lineCount, scrollLocked, selectionBelongsToHost]
  );

  // Load when source changes
  useEffect(() => {
    if (active && selectionBelongsToHost && selectedSourceId) {
      setRawLines([]);
      loadLog();
    }
  }, [connectionId, active, selectionBelongsToHost, selectedSourceId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-refresh timer. Hidden panels perform no remote reads.
  useEffect(() => {
    if (!autoRefresh || !selectedSourceId || !active) return;
    const interval = setInterval(
      () => { void loadLog(true); },
      refreshInterval * 1000
    );
    return () => clearInterval(interval);
  }, [autoRefresh, selectedSourceId, refreshInterval, loadLog, active]);

  // Handle external log path (sent from file browser)
  useEffect(() => {
    if (!externalLogPath) return;
    const path = externalLogPath.trim();
    if (!path) return;

    const id = `custom:${path}`;
    const name = path.split("/").pop() ?? path;

    const source: LogSource = { id, name, source_type: "file", path, category: "custom" };
    if (currentConnectionRef.current) externalSourceForRef.current.set(currentConnectionRef.current, source);
    setSources((prev) => prev.some((s) => s.id === id) ? prev : [...prev, source]);

    // Select and load it
    setSelectedSourceId(id);
  }, [externalLogPath, externalLogPathKey]);

  // ── Parse and filter lines ──

  const parsedLines = useMemo(() => parseLogLines(rawLines), [rawLines]);

  const filteredLines = useMemo(() => {
    let lines = parsedLines;

    // Filter by level
    if (activeFilters.size > 0) {
      lines = lines.filter((l) => activeFilters.has(l.level));
    }

    // Filter by search term
    if (searchTerm) {
      if (isRegex) {
        try {
          const re = new RegExp(searchTerm, "i");
          lines = lines.filter((l) => re.test(l.raw));
        } catch {
          // Invalid regex, fall back to literal
          const lower = searchTerm.toLowerCase();
          lines = lines.filter((l) => l.raw.toLowerCase().includes(lower));
        }
      } else {
        const lower = searchTerm.toLowerCase();
        lines = lines.filter((l) => l.raw.toLowerCase().includes(lower));
      }
    }

    return lines;
  }, [parsedLines, activeFilters, searchTerm, isRegex]);

  // ── Level statistics ──

  const levelCounts = useMemo(() => {
    const counts: Record<LogLevel, number> = {
      error: 0,
      warn: 0,
      info: 0,
      debug: 0,
      trace: 0,
      unknown: 0,
    };
    for (const line of parsedLines) {
      counts[line.level]++;
    }
    return counts;
  }, [parsedLines]);

  // ── Accessible status announcements ──

  // Hidden tabs remain mounted. A pending filter result belongs to the old view.
  useEffect(() => () => {
    announcer.cancelPending();
    announcer.resetTransitions();
    wasLoadingRef.current = false;
  }, [active, connectionId, selectedSourceId, announcer]);

  useEffect(() => {
    if (!active) return;
    if (isLoading && !wasLoadingRef.current) {
      announcer.announceTransition("loading", t("logMonitor.loadingLogs"));
    } else if (!isLoading && wasLoadingRef.current) {
      announcer.resetTransitions();
      if (selectedSourceId && rawLines.length === 0 && emptyReadRef.current?.host === connectionId &&
          emptyReadRef.current?.source === selectedSourceId) {
        announcer.announcePolite(t("logMonitor.noLogContent"));
      }
    }
    wasLoadingRef.current = isLoading;
  }, [active, connectionId, isLoading, selectedSourceId, rawLines.length, announcer, t]);

  const filterSignature = useMemo(() => {
    const levels = Array.from(activeFilters).sort().join(",");
    return `${searchTerm}\0${isRegex ? "1" : "0"}\0${levels}`;
  }, [searchTerm, isRegex, activeFilters]);
  const prevFilterSignatureRef = useRef(filterSignature);

  useEffect(() => {
    if (prevFilterSignatureRef.current === filterSignature) return;
    prevFilterSignatureRef.current = filterSignature;
    if (!active || !selectedSourceId) return;

    const message =
      filteredLines.length === 0
        ? rawLines.length > 0
          ? t("logMonitor.noMatchingLines")
          : t("logMonitor.noLogContent")
        : filteredLines.length === parsedLines.length
          ? t("logMonitor.nLines", { count: parsedLines.length })
          : t("logMonitor.a11y.announceFilteredLines", {
              filtered: filteredLines.length,
              total: parsedLines.length,
            });
    announcer.announceDebounced(message);
  }, [
    filterSignature,
    active,
    selectedSourceId,
    filteredLines.length,
    parsedLines.length,
    rawLines.length,
    announcer,
    t,
  ]);

  // ── Event handlers ──

  const handleSourceChange = useCallback((value: string) => {
    setSelectedSourceId(value);
    setAutoRefresh(false);
  }, []);

  const handleAddCustomPath = useCallback(() => {
    const path = customPath.trim();
    if (!path) return;

    const id = `custom:${path}`;
    const name = path.split("/").pop() ?? path;

    // Add to sources if not already present
    setSources((prev) => {
      if (prev.some((s) => s.id === id)) return prev;
      return [
        ...prev,
        {
          id,
          name,
          source_type: "file" as const,
          path,
          category: "custom",
          size_human: undefined,
        },
      ];
    });

    setSelectedSourceId(id);
    setCustomPath("");
    setShowCustomInput(false);
  }, [customPath]);

  const toggleLevel = useCallback((level: LogLevel) => {
    setActiveFilters((prev) => {
      const next = new Set(prev);
      if (next.has(level)) {
        next.delete(level);
      } else {
        next.add(level);
      }
      return next;
    });
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;

    const isAtBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight < 50;

    if (isAtBottom && !scrollLocked) {
      setScrollLocked(true);
    } else if (
      !isAtBottom &&
      scrollLocked &&
      el.scrollTop < lastScrollTop.current
    ) {
      setScrollLocked(false);
    }

    lastScrollTop.current = el.scrollTop;
  }, [scrollLocked]);

  const handleDownload = useCallback(() => {
    const text = rawLines.join("\n");
    if (!text) return;
    const blob = new Blob([text], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    const sourceName =
      selectedSource?.name ?? selectedSourceId.replace("custom:", "").split("/").pop() ?? "log";
    a.download = `${sourceName}_${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
    a.click();
    URL.revokeObjectURL(url);
  }, [rawLines, selectedSource, selectedSourceId]);

  // ── Search highlight helper ──

  const highlightSearch = useCallback(
    (text: string) => {
      if (!searchTerm) return text;

      try {
        const re = isRegex
          ? new RegExp(`(${searchTerm})`, "gi")
          : new RegExp(`(${searchTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi");

        const parts = text.split(re);
        if (parts.length <= 1) return text;

        return parts.map((part, i) =>
          re.test(part) ? (
            <mark
              key={i}
              className="bg-highlight-bg text-highlight-fg rounded-sm px-0.5"
            >
              {part}
            </mark>
          ) : (
            part
          )
        );
      } catch {
        return text;
      }
    },
    [searchTerm, isRegex]
  );

  // ── Grouped sources for dropdown ──

  const groupedSources = useMemo(() => groupSources(sources), [sources]);

  // ── No connection state ──

  if (!connectionId) {
    return (
      <div className="h-full flex items-center justify-center text-sm text-muted-foreground">
        {t('logMonitor.connectToViewLogs')}
      </div>
    );
  }

  // ── Render ──

  return (
    <TooltipProvider delayDuration={300}>
      <div className="h-full flex flex-col text-foreground">
        {/* ── Row 1: Source selector ── */}
        <div className="flex items-center gap-1 px-2 py-1 border-b border-border bg-muted/30 shrink-0">
          <Select value={selectedSourceId} onValueChange={handleSourceChange}>
            <SelectTrigger aria-label={t('logMonitor.a11y.logSource')} className="h-7 text-xs flex-1 min-w-0">
              <SelectValue placeholder={t('logMonitor.selectLogSource')} />
            </SelectTrigger>
            <SelectContent className="max-h-[300px]">
              {Object.entries(groupedSources).map(([type, items]) => {
                const meta = SOURCE_TYPE_LABELS[type] ?? {
                  icon: <FileText className="h-3 w-3 inline mr-1" />,
                  label: type,
                };
                return (
                  <SelectGroup key={type}>
                    <SelectLabel className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1">
                      {meta.icon}
                      {meta.label}
                    </SelectLabel>
                    {items.map((src) => (
                      <SelectItem
                        key={src.id}
                        value={src.id}
                        className="text-xs"
                      >
                        <div className="flex items-center justify-between gap-2 w-full">
                          <span className="truncate">{src.name}</span>
                          {src.size_human && (
                            <span className="text-[10px] text-muted-foreground shrink-0">
                              {src.size_human}
                            </span>
                          )}
                        </div>
                      </SelectItem>
                    ))}
                  </SelectGroup>
                );
              })}

              {/* Custom sources */}
              {sources.some((s) => s.category === "custom") && (
                <SelectGroup>
                  <SelectLabel className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1">
                    <FolderOpen className="h-3 w-3 inline mr-1" />
                    {t('logMonitor.customPaths')}
                  </SelectLabel>
                  {sources
                    .filter((s) => s.category === "custom")
                    .map((src) => (
                      <SelectItem
                        key={src.id}
                        value={src.id}
                        className="text-xs"
                      >
                        {src.path}
                      </SelectItem>
                    ))}
                </SelectGroup>
              )}
            </SelectContent>
          </Select>

          <Tooltip>
            <TooltipTrigger asChild>
              <IconButton
                size="icon"
                variant="ghost"
                className="h-7 w-7 shrink-0"
                aria-label={t('logMonitor.rediscoverSources')}
                onClick={discoverSources}
                disabled={isDiscovering}
              >
                <RefreshCw
                  className={cn(
                    "h-3.5 w-3.5",
                    isDiscovering && "animate-spin"
                  )}
                />
              </IconButton>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('logMonitor.rediscoverSources')}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <IconButton
                size="icon"
                variant={showCustomInput ? "secondary" : "ghost"}
                className="h-7 w-7 shrink-0"
                aria-label={t('logMonitor.addCustomPath')}
                aria-pressed={showCustomInput}
                onClick={() => setShowCustomInput(!showCustomInput)}
              >
                <Plus className="h-3.5 w-3.5" />
              </IconButton>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('logMonitor.addCustomPath')}</TooltipContent>
          </Tooltip>

          <Separator orientation="vertical" className="h-4 mx-0.5" />

          {/* Auto-refresh toggle */}
          <Tooltip>
            <TooltipTrigger asChild>
              <IconButton
                size="icon"
                variant={autoRefresh ? "default" : "ghost"}
                className={cn(
                  "h-7 w-7 shrink-0",
                  autoRefresh && "bg-green-600 hover:bg-green-700 text-white"
                )}
                aria-label={t('logMonitor.liveTail')}
                aria-pressed={autoRefresh}
                onClick={() => setAutoRefresh(!autoRefresh)}
                disabled={!selectedSourceId}
              >
                {autoRefresh ? (
                  <Pause className="h-3.5 w-3.5" />
                ) : (
                  <Play className="h-3.5 w-3.5" />
                )}
              </IconButton>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {autoRefresh ? t('logMonitor.stopLiveTail') : t('logMonitor.startLiveTail')}
            </TooltipContent>
          </Tooltip>

          {/* Refresh interval selector */}
          {autoRefresh && (
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={t('logMonitor.a11y.refreshInterval', { interval: intervalLabel(refreshInterval) })}
                  className="h-7 px-1.5 text-[10px] shrink-0 gap-0.5"
                >
                  {intervalLabel(refreshInterval)}
                  <ChevronDown className="h-2.5 w-2.5" aria-hidden="true" />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-auto p-1" side="bottom" align="end">
                <div className="flex flex-col gap-0.5">
                  {REFRESH_INTERVALS.map((seconds) => (
                    <Button
                      key={seconds}
                      variant={
                        refreshInterval === seconds ? "secondary" : "ghost"
                      }
                      size="sm"
                      className="h-6 text-xs justify-start"
                      onClick={() => setRefreshInterval(seconds)}
                    >
                      {intervalLabel(seconds)}
                    </Button>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
          )}

          <Tooltip>
            <TooltipTrigger asChild>
              <IconButton
                size="icon"
                variant="ghost"
                className="h-7 w-7 shrink-0"
                aria-label={t('logMonitor.downloadLogs')}
                onClick={handleDownload}
                disabled={rawLines.length === 0}
              >
                <Download className="h-3.5 w-3.5" />
              </IconButton>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('logMonitor.downloadLogs')}</TooltipContent>
          </Tooltip>
        </div>

        {/* ── Optional: Custom path input ── */}
        {showCustomInput && (
          <div className="flex items-center gap-1.5 px-2 py-1 border-b border-border bg-muted/20 shrink-0">
            <Input
              aria-label={t('logMonitor.addCustomPath')}
              placeholder={t('logMonitor.customPathPlaceholder')}
              value={customPath}
              onChange={(e) => setCustomPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") handleAddCustomPath();
              }}
              className="h-7 text-xs flex-1"
              ref={customPathInputRef}
            />
            <Button
              size="sm"
              className="h-7 text-xs px-2"
              onClick={handleAddCustomPath}
              disabled={!customPath.trim()}
            >
              {t('logMonitor.add')}
            </Button>
            <IconButton
              size="icon"
              variant="ghost"
              className="h-7 w-7"
              aria-label={t('common.close')}
              onClick={() => setShowCustomInput(false)}
            >
              <X className="h-3.5 w-3.5" />
            </IconButton>
          </div>
        )}

        {/* ── Row 2: Filters ── */}
        <div className="flex items-center gap-1 px-2 py-1 border-b border-border shrink-0">
          {/* Search input */}
          <div className="relative flex-1 min-w-0">
            <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-3 w-3 text-muted-foreground pointer-events-none" />
            <Input
              aria-label={t('logMonitor.a11y.searchLogs')}
              placeholder={t('logMonitor.searchLogs')}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="h-7 text-xs pl-7 pr-7"
            />
            {searchTerm && (
              <IconButton
                variant="ghost"
                size="icon"
                className="absolute right-0.5 top-1/2 -translate-y-1/2 h-6 w-6 text-muted-foreground hover:text-foreground"
                aria-label={t('logMonitor.a11y.clearSearch')}
                title={t('logMonitor.a11y.clearSearch')}
                onClick={() => setSearchTerm("")}
              >
                <X className="h-3 w-3" />
              </IconButton>
            )}
          </div>

          {/* Regex toggle */}
          <Tooltip>
            <TooltipTrigger asChild>
              <IconToggle
                size="sm"
                pressed={isRegex}
                onPressedChange={setIsRegex}
                aria-label={t('logMonitor.toggleRegex')}
                className="h-7 w-7 shrink-0 text-[10px] font-mono data-[state=on]:bg-primary data-[state=on]:text-primary-foreground"
              >
                <span>.*</span>
              </IconToggle>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('logMonitor.toggleRegex')}</TooltipContent>
          </Tooltip>

          <Separator orientation="vertical" className="h-4 mx-0.5" />

          {/* Level filter chips */}
          {LOG_LEVELS.map((level) => {
            const active = activeFilters.has(level);
            const count = levelCounts[level];
            const colors = LEVEL_COLORS[level];
            return (
              <Tooltip key={level}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-pressed={active}
                    className={cn(
                      "h-6 min-w-6 px-1.5 rounded text-[10px] border transition-all shrink-0",
                      FOCUS_VISIBLE_RING_CLASS,
                      active
                        ? cn("font-semibold", colors.badge)
                        : "font-normal border-transparent text-muted-foreground hover:text-foreground hover:bg-muted/60"
                    )}
                    onClick={() => toggleLevel(level)}
                  >
                    {LEVEL_LABELS[level]}
                    {count > 0 && active && (
                      <span className="ml-0.5 font-normal">{count}</span>
                    )}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t('logMonitor.filterLevel', { level: level.toUpperCase(), count })}
                </TooltipContent>
              </Tooltip>
            );
          })}

          <Separator orientation="vertical" className="h-4 mx-0.5" />

          {/* Line count selector */}
          <Select
            value={String(lineCount)}
            onValueChange={(v) => setLineCount(Number(v))}
          >
            <SelectTrigger aria-label={t('logMonitor.a11y.lineCount')} className="h-7 w-[70px] text-[10px] shrink-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {LINE_COUNT_OPTIONS.map((n) => (
                <SelectItem key={n} value={String(n)} className="text-xs">
                  {t('logMonitor.nLines', { count: n })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {/* Manual load button */}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="sm"
                className="h-7 text-xs px-2 shrink-0"
                onClick={() => loadLog()}
                disabled={!selectedSourceId || isLoading}
              >
                {isLoading ? (
                  <RefreshCw className="h-3 w-3 animate-spin" />
                ) : (
                  t('logMonitor.load')
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('logMonitor.reloadContent')}</TooltipContent>
          </Tooltip>
        </div>

        {/* ── Log content area ── */}
        <div
          ref={scrollRef}
          className="flex-1 min-h-0 overflow-auto font-mono text-[11px] leading-[18px]"
          onScroll={handleScroll}
        >
          {!selectedSourceId ? (
            <div className="flex flex-col items-center justify-center h-full text-muted-foreground gap-2">
              <FileText className="h-8 w-8 opacity-40" />
              <p className="text-xs">{t('logMonitor.selectSourceToBegin')}</p>
              {sources.length === 0 && !isDiscovering && (
                <Button
                  variant="outline"
                  size="sm"
                  className="text-xs"
                  onClick={discoverSources}
                >
                  <RefreshCw className="h-3 w-3 mr-1" />
                  {t('logMonitor.discoverSources')}
                </Button>
              )}
            </div>
          ) : isLoading && rawLines.length === 0 ? (
            <div className="flex items-center justify-center h-full text-muted-foreground gap-2">
              <RefreshCw className="h-4 w-4 animate-spin" />
              <span className="text-xs">{t('logMonitor.loadingLogs')}</span>
            </div>
          ) : filteredLines.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-full text-muted-foreground gap-1">
              <AlertCircle className="h-6 w-6 opacity-40" />
              <p className="text-xs">
                {rawLines.length > 0
                  ? t('logMonitor.noMatchingLines')
                  : t('logMonitor.noLogContent')}
              </p>
            </div>
          ) : (
            <div className="py-0.5">
              {filteredLines.map((line) => (
                <div
                  key={`${line.lineNumber}-${line.raw.substring(0, 20)}`}
                  className={cn(
                    "flex items-start px-1 py-0 hover:bg-muted/40 transition-colors group",
                    line.level !== "unknown" && LEVEL_COLORS[line.level].bg
                  )}
                >
                  {/* Line number */}
                  <span className="w-9 text-right text-[10px] font-normal text-muted-foreground select-none shrink-0 pr-2 mr-1.5 border-r border-border/50 pt-px">
                    {line.lineNumber}
                  </span>

                  {/* Timestamp */}
                  {line.timestamp && (
                    <span className="text-muted-foreground shrink-0 mr-1.5 whitespace-nowrap text-[10px] pt-px">
                      {line.timestamp}
                    </span>
                  )}

                  {/* Level badge */}
                  {line.level !== "unknown" && (
                    <span
                      className={cn(
                        "inline-block w-[3ch] text-center text-[10px] font-bold shrink-0 mr-1.5 pt-px",
                        LEVEL_COLORS[line.level].text
                      )}
                    >
                      {LEVEL_LABELS[line.level]}
                    </span>
                  )}

                  {/* Message */}
                  <span
                    className={cn(
                      "break-all whitespace-pre-wrap min-w-0",
                      LEVEL_COLORS[line.level].text
                    )}
                  >
                    {highlightSearch(line.message)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* ── Status bar ── */}
        <div className="flex items-center justify-between px-2 py-0.5 text-[10px] text-muted-foreground border-t border-border bg-muted/30 shrink-0">
          {/* Line counts */}
          <span>
            {filteredLines.length === parsedLines.length
              ? t('logMonitor.nLines', { count: parsedLines.length })
              : t('logMonitor.filteredLines', { filtered: filteredLines.length, total: parsedLines.length })}
          </span>

          {/* Level statistics */}
          <div className="flex items-center gap-1.5">
            {LOG_LEVELS.map((level) => {
              const count = levelCounts[level];
              if (count === 0) return null;
              return (
                <span
                  key={level}
                  className={cn("font-medium", LEVEL_COLORS[level].text)}
                >
                  {LEVEL_LABELS[level]}:{count}
                </span>
              );
            })}
          </div>

          {/* Controls */}
          <div className="flex items-center gap-1.5">
            {autoRefresh && (
              <span className="flex items-center gap-1">
                <span className="relative flex h-2 w-2">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-status-success-fg opacity-75" />
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-status-success-fg" />
                </span>
                <span className="text-status-success-fg">{t('logMonitor.live')}</span>
              </span>
            )}

            <Tooltip>
              <TooltipTrigger asChild>
                <IconToggle
                  size="sm"
                  pressed={scrollLocked}
                  onPressedChange={setScrollLocked}
                  aria-label={t('logMonitor.a11y.toggleScrollLock')}
                  className="h-6 w-6 p-0 text-muted-foreground hover:text-foreground data-[state=on]:bg-transparent data-[state=on]:text-foreground"
                >
                  {scrollLocked ? (
                    <Lock className="h-3 w-3" />
                  ) : (
                    <Unlock className="h-3 w-3" />
                  )}
                </IconToggle>
              </TooltipTrigger>
              <TooltipContent side="top">
                {scrollLocked
                  ? t('logMonitor.scrollLocked')
                  : t('logMonitor.scrollUnlocked')}
              </TooltipContent>
            </Tooltip>
          </div>
        </div>
      </div>
    </TooltipProvider>
  );
}
