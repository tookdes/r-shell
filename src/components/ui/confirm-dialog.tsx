"use client";

import * as React from "react";
import { useTranslation } from "react-i18next";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./alert-dialog";
import { buttonVariants } from "./button";
import { cn } from "./utils";

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  description: React.ReactNode;
  confirmLabel?: React.ReactNode;
  cancelLabel?: React.ReactNode;
  variant?: "default" | "destructive";
  onConfirm: () => void | Promise<void>;
  onCancel?: () => void;
  pending?: boolean;
  contentClassName?: string;
}

function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel,
  variant = "default",
  onConfirm,
  onCancel,
  pending = false,
  contentClassName,
}: ConfirmDialogProps) {
  const { t } = useTranslation();
  const [isConfirming, setIsConfirming] = React.useState(false);
  const previousFocusRef = React.useRef<HTMLElement | null>(null);

  const session = React.useRef(0);
  const inFlight = React.useRef(false);
  const [error, setError] = React.useState<string | null>(null);
  React.useLayoutEffect(() => {
    inFlight.current = false;
    if (open) {
      setIsConfirming(false);
      setError(null);
    }
    return () => { session.current++; };
  }, [open]);

  const isBusy = pending || isConfirming;

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && (pending || inFlight.current)) return;
    onOpenChange(nextOpen);
  };

  const handleConfirmClick = async (
    event: React.MouseEvent<HTMLButtonElement>,
  ) => {
    event.preventDefault();
    if (pending || inFlight.current) return;
    const owner = session.current;
    inFlight.current = true;
    setError(null);

    setIsConfirming(true);
    try {
      await onConfirm();
      if (session.current === owner) onOpenChange(false);
    } catch (err) {
      if (session.current === owner) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (session.current === owner) {
        inFlight.current = false;
        setIsConfirming(false);
      }
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogContent
        className={contentClassName}
        onOpenAutoFocus={() => {
          previousFocusRef.current =
            document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null;
        }}
        onCloseAutoFocus={(event) => {
          const target = previousFocusRef.current;
          previousFocusRef.current = null;
          if (target && target.isConnected) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel
            disabled={isBusy}
            onClick={() => {
              onCancel?.();
            }}
          >
            {cancelLabel ?? t("common.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={isBusy}
            onClick={handleConfirmClick}
            className={cn(
              variant === "destructive" &&
                buttonVariants({ variant: "destructive" }),
            )}
          >
            {confirmLabel ?? t("common.confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export { ConfirmDialog };
