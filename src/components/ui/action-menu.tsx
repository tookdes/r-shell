"use client";

import * as React from "react";
import { MoreHorizontal } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "./context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./dropdown-menu";
import { IconButton, type IconButtonProps } from "./icon-button";
import { cn } from "./utils";

type ActionMenuKind = "context" | "dropdown";

const ActionMenuKindContext = React.createContext<ActionMenuKind>("dropdown");

interface ActionMenuContextValue {
  menuContent: React.ReactNode;
  contentClassName?: string;
  align?: React.ComponentProps<typeof DropdownMenuContent>["align"];
  side?: React.ComponentProps<typeof DropdownMenuContent>["side"];
  dropdownOpen: boolean;
  setDropdownOpen: (open: boolean) => void;
  openFromKeyboard: (target: HTMLElement | null) => void;
  handleContextOpenChange: (open: boolean) => void;
  handleDropdownOpenChange: (open: boolean) => void;
  markClosedByEscape: () => void;
  handleCloseAutoFocus: (event: Event) => void;
}

const ActionMenuContext = React.createContext<ActionMenuContextValue | null>(
  null,
);

function useActionMenuContext(componentName: string): ActionMenuContextValue {
  const ctx = React.useContext(ActionMenuContext);
  if (!ctx) {
    throw new Error(`${componentName} must be used within an <ActionMenu>.`);
  }
  return ctx;
}

function isEditableOrTerminalTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  ) {
    return true;
  }
  return Boolean(target.closest(".xterm"));
}

function isContextMenuShortcut(
  event: React.KeyboardEvent<HTMLElement>,
): boolean {
  if (event.key === "ContextMenu") return true;
  return (
    event.key === "F10" &&
    event.shiftKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.metaKey
  );
}

function isFocusManagedByOverlayOrInput(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  const tag = active.tagName;
  if (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    active.isContentEditable
  ) {
    return true;
  }
  return Boolean(
    active.closest('[role="dialog"], [role="alertdialog"]'),
  );
}

export const ACTION_MENU_REVEAL_CLASS =
  "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100";

export interface ActionMenuProps {
  children: React.ReactNode;
  menuContent: React.ReactNode;
  contentClassName?: string;
  align?: React.ComponentProps<typeof DropdownMenuContent>["align"];
  side?: React.ComponentProps<typeof DropdownMenuContent>["side"];
  onOpenChange?: (open: boolean) => void;
}

function ActionMenu({
  children,
  menuContent,
  contentClassName,
  align = "end",
  side,
  onOpenChange,
}: ActionMenuProps) {
  const [dropdownOpen, setDropdownOpen] = React.useState(false);
  const returnFocusTargetRef = React.useRef<HTMLElement | null>(null);
  const closedByEscapeRef = React.useRef(false);

  const handleContextOpenChange = React.useCallback(
    (open: boolean) => {
      if (open) {
        setDropdownOpen(false);
      }
      onOpenChange?.(open);
    },
    [onOpenChange],
  );

  const handleDropdownOpenChange = React.useCallback(
    (open: boolean) => {
      if (open) {
        closedByEscapeRef.current = false;
      }
      setDropdownOpen(open);
      onOpenChange?.(open);
    },
    [onOpenChange],
  );

  const openFromKeyboard = React.useCallback(
    (target: HTMLElement | null) => {
      returnFocusTargetRef.current = target;
      closedByEscapeRef.current = false;
      setDropdownOpen(true);
      onOpenChange?.(true);
    },
    [onOpenChange],
  );

  const markClosedByEscape = React.useCallback(() => {
    closedByEscapeRef.current = true;
  }, []);

  const handleCloseAutoFocus = React.useCallback((event: Event) => {
    const returnTarget = returnFocusTargetRef.current;
    const closedByEscape = closedByEscapeRef.current;
    returnFocusTargetRef.current = null;
    closedByEscapeRef.current = false;

    if (!closedByEscape && isFocusManagedByOverlayOrInput()) {
      event.preventDefault();
      return;
    }

    if (returnTarget && returnTarget.isConnected) {
      event.preventDefault();
      returnTarget.focus();
    }
  }, []);

  const value = React.useMemo<ActionMenuContextValue>(
    () => ({
      menuContent,
      contentClassName,
      align,
      side,
      dropdownOpen,
      setDropdownOpen,
      openFromKeyboard,
      handleContextOpenChange,
      handleDropdownOpenChange,
      markClosedByEscape,
      handleCloseAutoFocus,
    }),
    [
      menuContent,
      contentClassName,
      align,
      side,
      dropdownOpen,
      openFromKeyboard,
      handleContextOpenChange,
      handleDropdownOpenChange,
      markClosedByEscape,
      handleCloseAutoFocus,
    ],
  );

  return (
    <ActionMenuContext.Provider value={value}>
      {children}
    </ActionMenuContext.Provider>
  );
}

// Menu portals are DOM siblings but React still bubbles events through the owner row.
const stopMenuEvent = (event: React.SyntheticEvent) => event.stopPropagation();
const menuEventBoundary = {
  onClick: stopMenuEvent,
  onDoubleClick: stopMenuEvent,
  onKeyDown: stopMenuEvent,
};

export interface ActionMenuContextAreaProps {
  children: React.ReactElement<{
    onKeyDown?: React.KeyboardEventHandler<HTMLElement>;
    onPointerDown?: React.PointerEventHandler<HTMLElement>;
  }>;
  disabled?: boolean;
}

function ActionMenuContextArea({
  children,
  disabled = false,
}: ActionMenuContextAreaProps) {
  const {
    menuContent,
    contentClassName,
    openFromKeyboard,
    handleContextOpenChange,
    handleCloseAutoFocus,
  } = useActionMenuContext("ActionMenuContextArea");

  const child = React.Children.only(children);
  const existingOnKeyDown = child.props.onKeyDown;

  const clonedChild = React.cloneElement(child, {
    onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
      // Ignore clicks in a portal for row drag handlers, but let Radix observe
      // pointerdown at the document so outside-click dismissal still works.
      if (event.target instanceof Node && event.currentTarget.contains(event.target)) {
        child.props.onPointerDown?.(event);
      }
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
      if (
        !disabled &&
        !event.defaultPrevented &&
        !event.nativeEvent.isComposing &&
        event.keyCode !== 229 &&
        !isEditableOrTerminalTarget(event.target) &&
        isContextMenuShortcut(event)
      ) {
        event.preventDefault();
        event.stopPropagation();
        const activeTarget =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : event.currentTarget;
        openFromKeyboard(activeTarget);
        return;
      }
      existingOnKeyDown?.(event);
    },
  });

  return (
    <ContextMenu onOpenChange={handleContextOpenChange}>
      <ContextMenuTrigger asChild disabled={disabled}>
        {clonedChild}
      </ContextMenuTrigger>
      <ContextMenuContent
        className={contentClassName}
        onCloseAutoFocus={handleCloseAutoFocus}
        {...menuEventBoundary}
      >
        <ActionMenuKindContext.Provider value="context">
          {menuContent}
        </ActionMenuKindContext.Provider>
      </ContextMenuContent>
    </ContextMenu>
  );
}

export type ActionMenuTriggerButtonProps<TLabel extends string = string> = Omit<
  IconButtonProps<TLabel>,
  "children"
> & {
  icon?: React.ReactNode;
  revealOnHover?: boolean;
};

function ActionMenuTriggerButton<TLabel extends string = string>({
  className,
  icon,
  revealOnHover = true,
  variant = "ghost",
  size = "sm",
  onClick,
  onDoubleClick,
  onPointerDown,
  onKeyDown,
  ...props
}: ActionMenuTriggerButtonProps<TLabel>) {
  const {
    menuContent,
    contentClassName,
    align,
    side,
    dropdownOpen,
    openFromKeyboard,
    handleDropdownOpenChange,
    markClosedByEscape,
    handleCloseAutoFocus,
  } = useActionMenuContext("ActionMenuTriggerButton");

  return (
    <DropdownMenu open={dropdownOpen} onOpenChange={handleDropdownOpenChange}>
      <DropdownMenuTrigger asChild>
        <IconButton
          variant={variant}
          size={size}
          data-slot="action-menu-trigger"
          className={cn(
            "p-0 h-6 w-6 shrink-0",
            revealOnHover && ACTION_MENU_REVEAL_CLASS,
            className,
          )}
          onClick={(event) => {
            event.stopPropagation();
            onClick?.(event);
          }}
          onDoubleClick={(event) => {
            event.stopPropagation();
            onDoubleClick?.(event);
          }}
          onPointerDown={(event) => {
            event.stopPropagation();
            onPointerDown?.(event);
          }}
          onKeyDown={(event) => {
            if (isContextMenuShortcut(event)) {
              onKeyDown?.(event);
              if (!event.defaultPrevented && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                event.stopPropagation();
                openFromKeyboard(event.currentTarget);
              }
              return;
            }
            if (
              event.key === "Enter" ||
              event.key === " " ||
              event.key === "ArrowDown" ||
              event.key === "ArrowUp" ||
              event.key === "Home" ||
              event.key === "End" ||
              event.key === "Backspace"
            ) {
              event.stopPropagation();
            }
            onKeyDown?.(event);
          }}
          {...props}
        >
          {icon ?? <MoreHorizontal className="h-3.5 w-3.5" />}
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        {...menuEventBoundary}
        align={align}
        side={side}
        className={contentClassName}
        onEscapeKeyDown={markClosedByEscape}
        onCloseAutoFocus={handleCloseAutoFocus}
      >
        <ActionMenuKindContext.Provider value="dropdown">
          {menuContent}
        </ActionMenuKindContext.Provider>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type ActionMenuItemProps = Omit<
  React.ComponentProps<typeof DropdownMenuItem>,
  "onSelect"
> & {
  onSelect?: (event: Event) => void;
};

function ActionMenuItem({ ...props }: ActionMenuItemProps) {
  const kind = React.useContext(ActionMenuKindContext);
  if (kind === "context") {
    return <ContextMenuItem {...props} />;
  }
  return <DropdownMenuItem {...props} />;
}

function ActionMenuSeparator({
  ...props
}: React.ComponentProps<typeof DropdownMenuSeparator>) {
  const kind = React.useContext(ActionMenuKindContext);
  if (kind === "context") {
    return <ContextMenuSeparator {...props} />;
  }
  return <DropdownMenuSeparator {...props} />;
}

function ActionMenuShortcut({
  ...props
}: React.ComponentProps<typeof DropdownMenuShortcut>) {
  const kind = React.useContext(ActionMenuKindContext);
  if (kind === "context") {
    return <ContextMenuShortcut {...props} />;
  }
  return <DropdownMenuShortcut {...props} />;
}

function ActionMenuSub({
  ...props
}: React.ComponentProps<typeof DropdownMenuSub>) {
  const kind = React.useContext(ActionMenuKindContext);
  if (kind === "context") {
    return <ContextMenuSub {...props} />;
  }
  return <DropdownMenuSub {...props} />;
}

function ActionMenuSubTrigger({
  ...props
}: React.ComponentProps<typeof DropdownMenuSubTrigger>) {
  const kind = React.useContext(ActionMenuKindContext);
  if (kind === "context") {
    return <ContextMenuSubTrigger {...props} />;
  }
  return <DropdownMenuSubTrigger {...props} />;
}

function ActionMenuSubContent({
  ...props
}: React.ComponentProps<typeof DropdownMenuSubContent>) {
  const kind = React.useContext(ActionMenuKindContext);
  if (kind === "context") {
    return <ContextMenuSubContent {...props} />;
  }
  return <DropdownMenuSubContent {...props} />;
}

function ActionMenuLabel({
  ...props
}: React.ComponentProps<typeof DropdownMenuLabel>) {
  const kind = React.useContext(ActionMenuKindContext);
  if (kind === "context") {
    return <ContextMenuLabel {...props} />;
  }
  return <DropdownMenuLabel {...props} />;
}

function ActionMenuGroup({
  ...props
}: React.ComponentProps<typeof DropdownMenuGroup>) {
  const kind = React.useContext(ActionMenuKindContext);
  if (kind === "context") {
    return <ContextMenuGroup {...props} />;
  }
  return <DropdownMenuGroup {...props} />;
}

export {
  ActionMenu,
  ActionMenuContextArea,
  ActionMenuTriggerButton,
  ActionMenuItem,
  ActionMenuSeparator,
  ActionMenuShortcut,
  ActionMenuSub,
  ActionMenuSubTrigger,
  ActionMenuSubContent,
  ActionMenuLabel,
  ActionMenuGroup,
};
