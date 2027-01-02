"use client";

import * as React from "react";
import { useTranslation } from "react-i18next";

import { Button } from "./button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./dialog";
import { FormField } from "./form-field";
import { Input } from "./input";
import { cn } from "./utils";

export interface PromptDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  label: React.ReactNode;
  initialValue?: string;
  placeholder?: string;
  submitLabel?: React.ReactNode;
  cancelLabel?: React.ReactNode;
  validate?: (value: string) => string | null | undefined;
  error?: string | null;
  onSubmit: (value: string) => void | Promise<void>;
  onCloseAutoFocus?: (event: Event) => void;
  selectAllOnOpen?: boolean;
  contentClassName?: string;
}

function PromptDialog({
  open,
  onOpenChange,
  title,
  description,
  label,
  initialValue = "",
  placeholder,
  submitLabel,
  cancelLabel,
  validate,
  error: externalError,
  onSubmit,
  onCloseAutoFocus,
  selectAllOnOpen = false,
  contentClassName,
}: PromptDialogProps) {
  const { t } = useTranslation();
  const [value, setValue] = React.useState(initialValue);
  const [localError, setLocalError] = React.useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const previousFocusRef = React.useRef<HTMLElement | null>(null);

  const session = React.useRef(0);
  const inFlight = React.useRef(false);
  React.useLayoutEffect(() => {
    inFlight.current = false;
    if (open) {
      setValue(initialValue);
      setLocalError(null);
      setIsSubmitting(false);
    }
    return () => { session.current++; };
  }, [open, initialValue]);

  const effectiveError = externalError ?? localError;
  const hasDescription =
    description !== undefined && description !== null && description !== false;

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && inFlight.current) return;
    onOpenChange(nextOpen);
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inFlight.current) return;

    const validationMessage = validate?.(value);
    if (validationMessage) {
      setLocalError(validationMessage);
      inputRef.current?.focus();
      return;
    }

    setLocalError(null);
    const owner = session.current;
    inFlight.current = true;
    setIsSubmitting(true);
    try {
      await onSubmit(value);
      if (session.current === owner) onOpenChange(false);
    } catch (err) {
      if (session.current !== owner) return;
      const message = err instanceof Error ? err.message : String(err);
      if (message) {
        setLocalError(message);
      }
      inputRef.current?.focus();
    } finally {
      if (session.current === owner) {
        inFlight.current = false;
        setIsSubmitting(false);
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className={cn("sm:max-w-md", contentClassName)}
        {...(!hasDescription ? { "aria-describedby": undefined } : {})}
        onOpenAutoFocus={(event) => {
          previousFocusRef.current =
            document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null;
          event.preventDefault();
          const input = inputRef.current;
          if (input) {
            input.focus();
            if (selectAllOnOpen && input.value.length > 0) {
              input.select();
            }
          }
        }}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event);
          if (!event.defaultPrevented) {
            const target = previousFocusRef.current;
            previousFocusRef.current = null;
            if (target && target.isConnected) {
              event.preventDefault();
              target.focus();
            }
          } else {
            previousFocusRef.current = null;
          }
        }}
      >
        <form onSubmit={handleSubmit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {hasDescription && (
              <DialogDescription>{description}</DialogDescription>
            )}
          </DialogHeader>

          <FormField label={label} error={effectiveError}>
            {(controlProps) => (
              <Input
                ref={inputRef}
                {...controlProps}
                value={value}
                placeholder={placeholder}
                disabled={isSubmitting}
                autoComplete="off"
                onChange={(e) => {
                  setValue(e.target.value);
                  if (localError) {
                    setLocalError(null);
                  }
                }}
              />
            )}
          </FormField>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={isSubmitting}
              onClick={() => handleOpenChange(false)}
            >
              {cancelLabel ?? t("common.cancel")}
            </Button>
            <Button type="submit" disabled={isSubmitting}>
              {submitLabel ?? t("common.confirm")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export { PromptDialog };
