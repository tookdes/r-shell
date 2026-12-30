"use client";

import * as React from "react";

import { Toggle } from "./toggle";
import { cn } from "./utils";

function markDecorativeChildren(children: React.ReactNode): React.ReactNode {
  return React.Children.map(children, (child) => {
    if (!React.isValidElement<Record<string, unknown>>(child)) {
      return child;
    }
    if (child.type === React.Fragment) {
      return React.cloneElement(child, {
        children: markDecorativeChildren(
          child.props.children as React.ReactNode,
        ),
      });
    }
    if ("aria-hidden" in child.props) {
      return child;
    }
    return React.cloneElement(child, { "aria-hidden": true });
  });
}

export type IconToggleProps<TLabel extends string = string> = Omit<
  React.ComponentPropsWithoutRef<typeof Toggle>,
  "aria-label"
> & {
  "aria-label": TLabel extends "" ? never : TLabel;
};

type IconToggleComponent = (<TLabel extends string>(
  props: IconToggleProps<TLabel> &
    React.RefAttributes<React.ElementRef<typeof Toggle>>,
) => React.ReactElement | null) & {
  displayName?: string;
};

const IconToggleImpl = React.forwardRef<
  React.ElementRef<typeof Toggle>,
  IconToggleProps
>(({ className, asChild = false, children, ...props }, ref) => {
  return (
    <Toggle
      ref={ref}
      asChild={asChild}
      className={cn("min-h-6 min-w-6 focus-visible:opacity-100", className)}
      {...props}
    >
      {asChild ? children : markDecorativeChildren(children)}
    </Toggle>
  );
});

IconToggleImpl.displayName = "IconToggle";

const IconToggle = IconToggleImpl as unknown as IconToggleComponent;

export { IconToggle };
