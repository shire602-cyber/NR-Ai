import * as React from "react";

import { arabicDigitsToAscii } from "@/lib/numeric-input";
import { cn } from "@/lib/utils";

export interface InputProps extends React.ComponentProps<"input"> {
  /**
   * D5b: Latin identifier / figure field (TRN, IBAN, account number). Renders LTR with
   * tabular figures; in Arabic it keeps the form's start edge (rtl.css [data-ltr-num]).
   */
  ltr?: boolean;
}

function assignRef<T>(ref: React.ForwardedRef<T>, value: T | null) {
  if (typeof ref === "function") {
    ref(value);
  } else if (ref) {
    ref.current = value;
  }
}

const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type, ltr, dir, ...props }, ref) => {
    const innerRef = React.useRef<HTMLInputElement | null>(null);
    const setRef = React.useCallback(
      (node: HTMLInputElement | null) => {
        innerRef.current = node;
        assignRef(ref, node);
      },
      [ref]
    );

    React.useEffect(() => {
      if (type !== "number") return;
      const el = innerRef.current;
      if (!el) return;

      const handleBeforeInput = (e: InputEvent) => {
        if (e.isComposing || e.data === null || !e.inputType.startsWith("insert")) {
          return;
        }
        const converted = arabicDigitsToAscii(e.data);
        if (converted === null) return;
        e.preventDefault();
        if (converted !== "") {
          document.execCommand("insertText", false, converted);
        }
      };

      const handlePaste = (e: ClipboardEvent) => {
        const text = e.clipboardData?.getData("text/plain");
        if (!text) return;
        const converted = arabicDigitsToAscii(text);
        if (converted === null) return;
        e.preventDefault();
        if (converted !== "") {
          document.execCommand("insertText", false, converted);
        }
      };

      el.addEventListener("beforeinput", handleBeforeInput);
      el.addEventListener("paste", handlePaste);
      return () => {
        el.removeEventListener("beforeinput", handleBeforeInput);
        el.removeEventListener("paste", handlePaste);
      };
    }, [type]);

    const numeric =
      ltr || type === "number" || props.inputMode === "numeric" || props.inputMode === "decimal";
    const identifier = type === "email" || type === "tel" || type === "url";
    const direction = ltr ? "ltr" : (dir ?? (numeric || identifier ? "ltr" : undefined));
    return (
      <input
        type={type}
        dir={direction}
        data-ltr-num={ltr ? "" : undefined}
        className={cn(
          "flex h-control w-full min-w-0 rounded-md border border-input bg-card px-3 py-2 text-foreground",
          "shadow-xs transition-[box-shadow,border-color] duration-fast ease-standard",
          "file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground",
          "placeholder:text-muted-foreground",
          "hover:border-border-strong",
          "focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/20 focus-visible:ring-offset-0",
          "aria-[invalid=true]:border-danger aria-[invalid=true]:focus-visible:ring-danger/20",
          "disabled:cursor-not-allowed disabled:bg-muted disabled:opacity-60",
          "text-base md:text-sm [@media(pointer:coarse)]:text-base",
          numeric && "tabular-nums",
          className
        )}
        ref={setRef}
        {...props}
      />
    );
  }
);
Input.displayName = "Input";

export { Input };
