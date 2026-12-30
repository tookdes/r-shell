import * as React from "react";

import { Button } from "./button";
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

export type IconButtonProps<TLabel extends string = string> = Omit<
  React.ComponentPropsWithoutRef<typeof Button>,
  "aria-label"
> & {
  "aria-label": TLabel extends "" ? never : TLabel;
};

type IconButtonComponent = (<TLabel extends string>(
  props: IconButtonProps<TLabel> & React.RefAttributes<HTMLButtonElement>,
) => React.ReactElement | null) & {
  displayName?: string;
};

const IconButtonImpl = React.forwardRef<HTMLButtonElement, IconButtonProps>(
  (
    {
      className,
      variant = "ghost",
      size = "icon",
      asChild = false,
      children,
      ...props
    },
    ref,
  ) => {
    return (
      <Button
        ref={ref}
        type={asChild ? undefined : "button"}
        variant={variant}
        size={size}
        asChild={asChild}
        className={cn("min-h-6 min-w-6 focus-visible:opacity-100", className)}
        {...props}
      >
        {asChild ? children : markDecorativeChildren(children)}
      </Button>
    );
  },
);

IconButtonImpl.displayName = "IconButton";

const IconButton = IconButtonImpl as unknown as IconButtonComponent;

export { IconButton };
