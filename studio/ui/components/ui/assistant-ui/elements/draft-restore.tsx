"use client";

import type { ComponentProps } from "react";
import { PencilLineIcon, XIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { ghostButton, mono, paper } from "./surfaces";

export function DraftRestore({
  draft,
  savedAt,
  onRestore,
  onDiscard,
  className,
  ...props
}: Omit<
  ComponentProps<"div">,
  "children" | "draft" | "savedAt" | "onRestore" | "onDiscard"
> & {
  draft: string;
  savedAt: string;
  onRestore?: () => void;
  onDiscard?: () => void;
}) {
  return (
    <div
      data-slot="draft-restore"
      className={cn(
        paper,
        "fade-in slide-in-from-bottom-1 animate-in flex w-full max-w-full items-center gap-2.5 rounded-2xl py-2 pr-2 pl-3.5 duration-300",
        className,
      )}

      {...props}
    >
      <PencilLineIcon className="text-muted-foreground size-3.5 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="text-ink-2 truncate text-sm">{draft}</span>
        <span className={cn(mono, "text-muted-foreground")}>
          未发送草稿 · {savedAt}
        </span>
      </div>
      <button
        type="button"
        onClick={onRestore}
        className="text-ink-2 hover:bg-foreground/[0.06] hover:text-ink shrink-0 rounded-full px-2.5 py-1 text-xs font-medium transition duration-150 active:scale-95"
      >
        恢复草稿
      </button>
      <button
        type="button"
        aria-label="丢弃草稿"
        onClick={onDiscard}
        className={cn(ghostButton, "size-7 shrink-0")}
      >
        <XIcon className="size-3.5" />
      </button>
    </div>
  );
}
