"use client";

import type { ComponentProps } from "react";
import { CheckIcon, CloudOffIcon, Loader2Icon } from "lucide-react";
import { cn } from "@/lib/utils";
import { mono, paper } from "./surfaces";

export type ConnectionPhase = "online" | "dropped" | "reconnecting" | "resumed";

export function ConnectionState({
  phase,
  attempt,
  resumedTokens,
  onRetry,
  className,
  ...props
}: Omit<
  ComponentProps<"div">,
  "children" | "phase" | "attempt" | "resumedTokens" | "onRetry"
> & {
  phase: ConnectionPhase;
  attempt?: number;
  resumedTokens?: number;
  onRetry?: () => void;
}) {
  if (phase === "online") return null;

  return (
    <div
      data-slot="connection-state"
      className={cn(
        paper,
        "fade-in slide-in-from-top-1 animate-in flex w-full max-w-full items-center gap-2.5 rounded-2xl px-3.5 py-2.5 duration-300",
        className,
      )}

      {...props}
    >
      {phase === "dropped" && (
        <>
          <CloudOffIcon className="size-3.5 shrink-0 text-attention dark:text-attention" />
          <span className="min-w-0 flex-1 text-sm">
            事件连接中断，请核对服务端任务状态。
          </span>
          <button
            type="button"
            onClick={onRetry}
            className="text-ink-2 hover:bg-foreground/[0.06] hover:text-ink shrink-0 rounded-full px-2.5 py-1 text-xs font-medium transition duration-150 active:scale-95"
          >
            重新连接
          </button>
        </>
      )}

      {phase === "reconnecting" && (
        <>
          <Loader2Icon className="text-muted-foreground size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
          <span className="min-w-0 flex-1 text-sm">重新连接中…</span>
          {attempt !== undefined && (
            <span
              className={cn(
                mono,
                "text-muted-foreground shrink-0 tabular-nums",
              )}
            >
              attempt {attempt}
            </span>
          )}
        </>
      )}

      {phase === "resumed" && (
        <>
          <CheckIcon className="size-3.5 shrink-0 text-success" />
          <span className="min-w-0 flex-1 text-sm">
            连接已恢复，正在核对会话。
          </span>
          {resumedTokens !== undefined && (
            <span
              className={cn(
                mono,
                "text-muted-foreground shrink-0 tabular-nums",
              )}
            >
              +{resumedTokens} tokens
            </span>
          )}
        </>
      )}
    </div>
  );
}
