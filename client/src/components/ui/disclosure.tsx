import * as React from "react";
import { ChevronDown } from "lucide-react";

import { cn } from "@/lib/utils";

function readStoredOpen(storageKey?: string): boolean | null {
  if (!storageKey || typeof window === "undefined") return null;
  try {
    const stored = window.localStorage.getItem(storageKey);
    if (stored === "true") return true;
    if (stored === "false") return false;
    return null;
  } catch {
    return null;
  }
}

function writeStoredOpen(storageKey: string, open: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey, open ? "true" : "false");
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

export interface DisclosureProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  /** Heading or label displayed inside the toggle button. */
  title?: React.ReactNode;
  /** Collapsible content rendered inside the controlled region. */
  children?: React.ReactNode;
  /** Initial expanded state when no stored state is present (defaults to false). */
  defaultOpen?: boolean;
  /** Keeps the disclosure open (for example when the section holds a value or an error). */
  forceOpen?: boolean;
  /**
   * Opens the disclosure when this turns true (a value appeared) and then leaves it to the user:
   * clearing the value does not collapse it, and the user can still close it.
   */
  latchOpen?: boolean;
  /** Optional localStorage key that remembers the open/closed state. */
  storageKey?: string;
  /** Optional callback invoked whenever the user toggles the disclosure. */
  onOpenChange?: (open: boolean) => void;
  /** Optional extra classes applied to the toggle button. */
  triggerClassName?: string;
  /** Optional extra classes applied to the content region. */
  contentClassName?: string;
  /** Optional heading level wrapping the toggle button. */
  headingLevel?: 3;
}

const Disclosure = React.forwardRef<HTMLDivElement, DisclosureProps>(
  (
    {
      title,
      children,
      className,
      defaultOpen = false,
      forceOpen = false,
      latchOpen = false,
      storageKey,
      onOpenChange,
      triggerClassName,
      contentClassName,
      headingLevel,
      ...props
    },
    ref
  ) => {
    const [isOpen, setIsOpen] = React.useState<boolean>(() => {
      const stored = readStoredOpen(storageKey);
      return stored ?? defaultOpen;
    });

    React.useEffect(() => {
      if (latchOpen) setIsOpen(true);
    }, [latchOpen]);

    const expanded = forceOpen || isOpen;
    const baseId = React.useId();
    const triggerId = `${baseId}-trigger`;
    const contentId = `${baseId}-content`;

    const toggle = () => {
      if (forceOpen) return;
      const next = !isOpen;
      setIsOpen(next);
      if (storageKey) {
        writeStoredOpen(storageKey, next);
      }
      onOpenChange?.(next);
    };

    const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        if (!event.repeat) {
          toggle();
        }
      }
    };

    const triggerButton = (
      <button
        id={triggerId}
        type="button"
        aria-expanded={expanded}
        aria-controls={contentId}
        aria-disabled={forceOpen ? "true" : undefined}
        data-state={expanded ? "open" : "closed"}
        onClick={toggle}
        onKeyDown={handleKeyDown}
        className={cn(
          "flex min-h-control w-full items-center justify-between gap-2 rounded-lg py-2.5 pe-4 ps-4 text-start text-sm font-medium text-foreground",
          "transition-colors duration-fast ease-standard hover:bg-secondary/60",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
          "[@media(pointer:coarse)]:min-h-11",
          expanded && "rounded-b-none",
          triggerClassName
        )}
      >
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{title}</span>
        {!forceOpen && (
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-fast ease-standard motion-reduce:transition-none",
              expanded && "rotate-180"
            )}
          />
        )}
      </button>
    );

    return (
      <div
        ref={ref}
        data-state={expanded ? "open" : "closed"}
        className={cn(
          "min-w-0 rounded-lg border border-border bg-card text-card-foreground",
          className
        )}
        {...props}
      >
        {headingLevel === 3 ? <h3 className="m-0">{triggerButton}</h3> : triggerButton}
        <div
          id={contentId}
          role="region"
          aria-labelledby={triggerId}
          data-state={expanded ? "open" : "closed"}
          hidden={!expanded}
          className={cn(
            "border-t border-border py-3 pe-4 ps-4 text-sm text-foreground",
            contentClassName
          )}
        >
          {children}
        </div>
      </div>
    );
  }
);
Disclosure.displayName = "Disclosure";

export { Disclosure };
