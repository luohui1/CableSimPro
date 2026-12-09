"use client";

import type { ComponentProps } from "react";
import { AlertCircleIcon, Loader2Icon, RotateCwIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { field, mono, paper } from "./surfaces";

export function ToolError({
  name,
  target,
  message,
  attempt,
  maxAttempts,
  retrying,
  onRetry,
  onSkip,
  className,
  ...props
}: Omit<
  ComponentProps<"div">,
  | "children"
  | "name"
  | "target"
  | "message"
  | "attempt"
  | "maxAttempts"
  | "retrying"
  | "onRetry"
  | "onSkip"
> & {
  name: string;
  target: string;
  message: string;
  attempt?: number;
  maxAttempts?: number;
  retrying: boolean;
  onRetry?: () => void;
  onSkip?: () => void;
}) {
  const exhausted = attempt !== undefined && maxAttempts !== undefined && attempt >= maxAttempts;
  return (
    <div
      data-slot="tool-error"
      className={cn(
        paper,
        "flex w-full max-w-full flex-col gap-3 rounded-2xl p-3.5",
        className,
      )}

      {...props}
    >
      <div className="flex items-center gap-2.5">
        <AlertCircleIcon className="size-3.5 shrink-0 text-error" />
        <span
          className={cn(mono, "text-muted-foreground min-w-0 wrap-anywhere")}
        >
          {name}
        </span>
        <span className="text-ink-2 min-w-0 flex-1 truncate text-sm">
          {target}
        </span>
        <span
          className={cn(mono, "text-muted-foreground shrink-0 tabular-nums")}
        >
          {attempt !== undefined && maxAttempts !== undefined && attempt + "/" + maxAttempts}
        </span>
      </div>

      <div
        className={cn(
          field,
          "rounded-xl px-3 py-2 font-mono text-sm leading-relaxed break-words text-error dark:text-error",
        )}
      >
        {message}
      </div>

      {(onSkip || onRetry) && <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onSkip}
          disabled={!onSkip}
          className="text-muted-foreground hover:bg-foreground/[0.06] hover:text-ink h-7 rounded-full px-2.5 text-xs font-medium transition duration-150 active:scale-95 disabled:pointer-events-none disabled:opacity-30"
        >
          跳过
        </button>
        <button
          type="button"
          onClick={onRetry}
          disabled={retrying || exhausted}
          className={cn(
            "text-ink-2 hover:bg-foreground/[0.06] hover:text-ink flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition duration-150 active:scale-95 disabled:pointer-events-none",
            exhausted && "disabled:opacity-30",
          )}
        >
          {retrying ? (
            <Loader2Icon className="size-3 animate-spin motion-reduce:animate-none" />
          ) : (
            <RotateCwIcon className="size-3" />
          )}
          {retrying ? "重试中" : "重试"}
        </button>
      </div>}
    </div>
  );
}
