import React, { useEffect, useRef } from "react";
import { useTranslation } from 'react-i18next';
import { invoke } from "@tauri-apps/api/core";
import { Button } from "./ui/button";
import { IconButton } from "./ui/icon-button";
import { Badge } from "./ui/badge";
import { ScrollArea } from "./ui/scroll-area";
import { FOCUS_VISIBLE_RING_CLASS } from "./ui/utils";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible";
import {
  Upload,
  Download,
  X,
  ChevronDown,
  ChevronUp,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Clock,
  Ban,
  Trash2,
  RotateCcw,
  FileUp,
  FolderOpen,
} from "lucide-react";
import type {
  TransferItem,
  TransferAction,
} from "@/lib/transfer-queue-reducer";
import { getActiveTransferCount } from "@/lib/transfer-queue-reducer";
import { formatSize } from "@/lib/file-entry-types";
import { announce } from "@/lib/live-announcer";

// ---------- Legacy type export for backward compatibility ----------
export type { TransferItem } from "@/lib/transfer-queue-reducer";

// ---------- Types ----------

interface TransferQueueProps {
  transfers: TransferItem[];
  dispatch: React.Dispatch<TransferAction>;
  /** Optional backend-aware cancel: aborts the in-flight invoke so the state
   *  isn't overwritten by the still-running transfer when it returns. */
  onCancel?: (id: string) => void;
  expanded: boolean;
  onToggleExpanded: () => void;
}

// ---------- Helpers ----------

function formatSpeed(bytesPerSec: number): string {
  if (bytesPerSec === 0) return "—";
  return `${formatSize(bytesPerSec)}/s`;
}

function formatEta(item: TransferItem): string {
  if (
    item.status !== "transferring" ||
    item.speed === 0 ||
    item.totalBytes === 0
  )
    return "—";
  const remaining = item.totalBytes - item.bytesTransferred;
  const seconds = Math.ceil(remaining / item.speed);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h ${Math.ceil((seconds % 3600) / 60)}m`;
}

function statusIcon(status: TransferItem["status"]) {
  switch (status) {
    case "queued":
      return <Clock className="h-3.5 w-3.5 text-muted-foreground" />;
    case "transferring":
      return <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-500" />;
    case "completed":
      return <CheckCircle2 className="h-3.5 w-3.5 text-green-500" />;
    case "failed":
      return <AlertCircle className="h-3.5 w-3.5 text-destructive" />;
    case "cancelled":
      return <Ban className="h-3.5 w-3.5 text-muted-foreground" />;
  }
}

// ---------- Component ----------

export function TransferQueue({
  transfers,
  dispatch,
  onCancel,
  expanded,
  onToggleExpanded,
}: TransferQueueProps) {
  const { t } = useTranslation();
  const activeCount = getActiveTransferCount(transfers);
  const prevActiveCount = useRef(activeCount);
  const prevTransferStatesRef = useRef<
    Map<string, { status: TransferItem["status"]; milestone: number }>
  >(new Map());

  // Auto-expand when new transfers arrive
  useEffect(() => {
    if (activeCount > prevActiveCount.current && !expanded) {
      onToggleExpanded();
    }
    prevActiveCount.current = activeCount;
  }, [activeCount, expanded, onToggleExpanded]);

  // Announce transfer progress milestones, completions, and failures
  useEffect(() => {
    const prevStates = prevTransferStatesRef.current;
    const nextStates = new Map<
      string,
      { status: TransferItem["status"]; milestone: number }
    >();

    for (const item of transfers) {
      const milestone =
        item.progress >= 75
          ? 75
          : item.progress >= 50
            ? 50
            : item.progress >= 25
              ? 25
              : 0;
      const prev = prevStates.get(item.id);

      if (item.status === "completed" && prev?.status !== "completed") {
        announce(
          t("transferQueue.announceCompleted", { fileName: item.fileName }),
          "polite",
        );
      } else if (item.status === "failed" && prev?.status !== "failed") {
        announce(
          t("transferQueue.announceFailed", {
            fileName: item.fileName,
            error: item.error ?? t("transferQueue.failed"),
          }),
          "assertive",
        );
      } else if (
        item.status === "transferring" &&
        milestone > 0 &&
        (prev?.milestone ?? 0) < milestone
      ) {
        announce(
          t("transferQueue.announceProgress", {
            fileName: item.fileName,
            percent: milestone,
          }),
          {
            politeness: "polite",
            throttleKey: `transfer-progress-${item.id}`,
            throttleMs: 2000,
          },
        );
      }

      nextStates.set(item.id, { status: item.status, milestone });
    }

    prevTransferStatesRef.current = nextStates;
  }, [transfers, t]);

  if (transfers.length === 0 && !expanded) {
    return null;
  }

  const completedCount = transfers.filter(
    (t) => t.status === "completed",
  ).length;
  const failedCount = transfers.filter((t) => t.status === "failed").length;

  return (
    <Collapsible
      open={expanded}
      onOpenChange={onToggleExpanded}
      className="border-t border-border bg-muted/30"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1 text-xs hover:bg-muted/50 transition">
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className={`flex flex-1 min-w-0 min-h-6 items-center gap-2 font-medium text-left rounded-sm ${FOCUS_VISIBLE_RING_CLASS}`}
          >
            {expanded ? (
              <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
            ) : (
              <ChevronUp className="h-3 w-3 shrink-0" aria-hidden="true" />
            )}
            <span>{t('transferQueue.transfers')}</span>
            <span className="flex items-center gap-2" role="status" aria-live="polite">
              {activeCount > 0 && (
                <Badge
                  variant="secondary"
                  className="text-[10px] px-1.5 py-0 h-4"
                >
                  {t('transferQueue.active', { count: activeCount })}
                </Badge>
              )}
              {completedCount > 0 && (
                <span className="text-status-success-fg">{t('transferQueue.done', { count: completedCount })}</span>
              )}
              {failedCount > 0 && (
                <span className="text-destructive">{t('transferQueue.failed', { count: failedCount })}</span>
              )}
            </span>
          </button>
        </CollapsibleTrigger>
        {transfers.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="px-1.5 text-[10px] shrink-0"
            onClick={() => dispatch({ type: "CLEAR_COMPLETED" })}
          >
            <Trash2 className="h-3 w-3" aria-hidden="true" />
            {t('transferQueue.clear')}
          </Button>
        )}
      </div>
      <CollapsibleContent>
        <ScrollArea className="max-h-40 overflow-hidden [&>[data-slot=scroll-area-viewport]]:max-h-40">
          {transfers.length === 0 ? (
            <div className="flex items-center justify-center h-12 text-xs text-muted-foreground">
              {t('transferQueue.noTransfers')}
            </div>
          ) : (
            <div className="divide-y divide-border">
              {transfers.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center gap-2 px-3 py-1 text-xs"
                >
                  {item.direction === "upload" ? (
                    <Upload className="h-3 w-3 text-blue-400 shrink-0" />
                  ) : (
                    <Download className="h-3 w-3 text-green-400 shrink-0" />
                  )}
                  {statusIcon(item.status)}
                  <span
                    className="truncate flex-1 min-w-0"
                    title={item.fileName}
                  >
                    {item.fileName}
                  </span>

                  {item.status === "transferring" && (
                    <>
                      <div
                        className="w-20 h-1.5 bg-muted rounded-full overflow-hidden"
                        role="progressbar"
                        aria-valuenow={Math.round(item.progress)}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={t('transferQueue.progressLabel', { fileName: item.fileName })}
                      >
                        <div
                          className="h-full bg-primary rounded-full transition-all duration-300"
                          style={{ width: `${item.progress}%` }}
                        />
                      </div>
                      <span className="text-muted-foreground w-10 text-right">
                        {item.progress}%
                      </span>
                      <span className="text-muted-foreground w-16 text-right">
                        {formatSpeed(item.speed)}
                      </span>
                      <span className="text-muted-foreground w-10 text-right">
                        {formatEta(item)}
                      </span>
                    </>
                  )}

                  {item.status === "completed" && (
                    <>
                      <span className="text-muted-foreground shrink-0">
                        {formatSize(item.totalBytes)}
                      </span>
                      {item.direction === "download" && (
                        <>
                          <IconButton
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground"
                            aria-label={t('transferQueue.openFile')}
                            title={t('transferQueue.openFile')}
                            onClick={() =>
                              invoke("open_in_os", {
                                path: item.destinationPath,
                              }).catch(() => {})
                            }
                          >
                            <FileUp className="h-3 w-3" />
                          </IconButton>
                          <IconButton
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground"
                            aria-label={t('transferQueue.showInFolder')}
                            title={t('transferQueue.showInFolder')}
                            onClick={() => {
                              const dir =
                                item.destinationPath.substring(
                                  0,
                                  Math.max(
                                    item.destinationPath.lastIndexOf("/"),
                                    item.destinationPath.lastIndexOf("\\"),
                                  ),
                                ) || "/";
                              invoke("open_in_os", { path: dir }).catch(
                                () => {},
                              );
                            }}
                          >
                            <FolderOpen className="h-3 w-3" />
                          </IconButton>
                        </>
                      )}
                    </>
                  )}

                  {item.status === "failed" && (
                    <span
                      className="text-destructive truncate max-w-[150px]"
                      title={item.error}
                    >
                      {item.error}
                    </span>
                  )}

                  {(item.status === "failed" ||
                    item.status === "cancelled") && (
                    <IconButton
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6 shrink-0"
                      aria-label={t('transferQueue.retry')}
                      title={t('transferQueue.retry')}
                      onClick={() =>
                        dispatch({ type: "RETRY", id: item.id })
                      }
                    >
                      <RotateCcw className="h-3 w-3" />
                    </IconButton>
                  )}

                  {(item.status === "queued" ||
                    item.status === "transferring") && (
                    <IconButton
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6 shrink-0"
                      aria-label={t('transferQueue.cancel')}
                      title={t('transferQueue.cancel')}
                      onClick={() =>
                        onCancel
                          ? onCancel(item.id)
                          : dispatch({ type: "CANCEL", id: item.id })
                      }
                    >
                      <X className="h-3 w-3" />
                    </IconButton>
                  )}
                </div>
              ))}
            </div>
          )}
        </ScrollArea>
      </CollapsibleContent>
    </Collapsible>
  );
}
