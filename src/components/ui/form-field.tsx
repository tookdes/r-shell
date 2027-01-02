"use client";

import * as React from "react";

import { Label } from "./label";
import { cn } from "./utils";

export interface FormFieldControlProps {
  id?: string;
  required?: boolean;
  "aria-required"?: true;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: true;
}

export interface FormFieldContextValue {
  controlId: string;
  labelId: string;
  descriptionId: string;
  errorId: string;
  invalid: boolean;
  required: boolean;
  controlProps: FormFieldControlProps;
}

const FormFieldContext = React.createContext<FormFieldContextValue | null>(null);

function useFormField(): FormFieldContextValue {
  const context = React.useContext(FormFieldContext);
  if (!context) {
    throw new Error("useFormField must be used within a <FormField>");
  }
  return context;
}

export interface FormFieldProps {
  label: React.ReactNode;
  description?: React.ReactNode;
  error?: React.ReactNode;
  /** ID for a single validation message shared by related controls. */
  errorId?: string;
  /** Marks the control as required (`required` + `aria-required="true"`) and renders a decorative visual marker next to the label. */
  required?: boolean;
  orientation?: "vertical" | "horizontal";
  /**
   * Association strategy between `<Label>` and the form control:
   * - `"htmlFor"` (default): binds `<Label htmlFor={controlId}>` to labelable controls
   *   such as `<Input>`, `<SelectTrigger>`, `<Switch>`, `<Checkbox>`, `<input>`, `<textarea>` (WCAG H44).
   * - `"aria-labelledby"`: binds `<Label id={labelId}>` to non-labelable controls
   *   such as `<Slider>` whose thumb is a `span[role="slider"]` (WCAG ARIA16).
   */
  labeling?: "htmlFor" | "aria-labelledby";
  className?: string;
  labelClassName?: string;
  descriptionClassName?: string;
  errorClassName?: string;
  children:
    | React.ReactNode
    | ((controlProps: FormFieldControlProps) => React.ReactNode);
}

function FormField({
  label,
  description,
  error,
  errorId: sharedErrorId,
  required = false,
  orientation = "vertical",
  labeling = "htmlFor",
  className,
  labelClassName,
  descriptionClassName,
  errorClassName,
  children,
}: FormFieldProps) {
  const baseId = React.useId();
  const controlId = `${baseId}-control`;
  const labelId = `${baseId}-label`;
  const descriptionId = `${baseId}-description`;
  const errorId = sharedErrorId ?? `${baseId}-error`;

  const hasDescription = description !== undefined && description !== null && description !== false;
  const hasError = error !== undefined && error !== null && error !== false && error !== "";

  const describedByParts: string[] = [];
  if (hasDescription) describedByParts.push(descriptionId);
  if (hasError) describedByParts.push(errorId);
  const describedBy = describedByParts.length > 0 ? describedByParts.join(" ") : undefined;

  const controlProps: FormFieldControlProps = {
    ...(labeling === "htmlFor" ? { id: controlId } : { "aria-labelledby": labelId }),
    ...(required ? { required: true, "aria-required": true as const } : {}),
    ...(describedBy ? { "aria-describedby": describedBy } : {}),
    ...(hasError ? { "aria-invalid": true as const } : {}),
  };

  const contextValue = React.useMemo<FormFieldContextValue>(
    () => ({
      controlId,
      labelId,
      descriptionId,
      errorId,
      invalid: hasError,
      required,
      controlProps,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [controlId, labelId, descriptionId, errorId, hasError, required, labeling, describedBy],
  );

  const renderedChildren =
    typeof children === "function" ? children(controlProps) : children;

  const labelNode = (
    <Label
      id={labelId}
      htmlFor={labeling === "htmlFor" ? controlId : undefined}
      className={labelClassName}
    >
      {label}
    </Label>
  );

  const labelElement = required ? (
    <div className="inline-flex items-center gap-1">
      {labelNode}
      <span
        aria-hidden="true"
        className="text-destructive text-sm leading-none select-none"
      >
        *
      </span>
    </div>
  ) : (
    labelNode
  );

  const descriptionElement = hasDescription ? (
    <p
      id={descriptionId}
      className={cn("text-sm text-muted-foreground", descriptionClassName)}
    >
      {description}
    </p>
  ) : null;

  const errorElement = hasError ? (
    <p
      id={errorId}
      role="alert"
      className={cn("text-xs text-destructive", errorClassName)}
    >
      {error}
    </p>
  ) : null;

  return (
    <FormFieldContext.Provider value={contextValue}>
      {orientation === "horizontal" ? (
        <div className={cn("flex items-center justify-between gap-2", className)}>
          <div className={cn(hasDescription || hasError ? "space-y-0.5" : undefined, "min-w-0")}>
            {labelElement}
            {descriptionElement}
            {errorElement}
          </div>
          {renderedChildren}
        </div>
      ) : (
        <div className={cn("space-y-2", className)}>
          {labelElement}
          {renderedChildren}
          {descriptionElement}
          {errorElement}
        </div>
      )}
    </FormFieldContext.Provider>
  );
}

export { FormField, useFormField };
