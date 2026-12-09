"use client";

import type { ComponentProps } from "react";
import { ArrowRightIcon, SquareIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { field, mono } from "./surfaces";

export function StoppedRun({
  words,
  reason,
  onContinue,
  onDiscard,
  className,
  ...props
}: Omit<
  ComponentProps<"div">,
  "children" | "words" | "reason" | "onContinue" | "onDiscard"
> & {
  words: readonly string[];
  reason: string;
  onContinue?: () => void;
  onDiscard?: () => void;
}) {
  return (
    <div
      data-slot="stopped-run"
      className={cn("flex w-full max-w-full flex-col gap-3", className)}

      {...props}
    >
      <p className="text-ink-2 text-sm leading-relaxed">
        {words.join(" ")}
        <span
          aria-hidden
          className="bg-foreground/20 ms-1 inline-block h-4 w-0.5 translate-y-0.5 rounded-full"
        />
      </p>

      <div className="flex items-center gap-2">
        <span
          className={cn(
            field,
            mono,
            "text-muted-foreground inline-flex items-center gap-1.5 rounded-full px-2.5 py-1",
          )}
        >
          <SquareIcon className="size-2.5 fill-current" />
          {reason}
        </span>

{onContinue && <button
          type="button"
          onClick={onContinue}
          className="text-ink-2 hover:bg-foreground/[0.06] hover:text-ink ms-auto flex h-7 items-center gap-1 rounded-full px-2.5 text-xs font-medium transition duration-150 active:scale-95"
        >
          继续
          <ArrowRightIcon className="size-3" />
        </button>}
{onDiscard && <button
          type="button"
          onClick={onDiscard}
          className="text-muted-foreground hover:bg-foreground/[0.06] hover:text-ink flex h-7 items-center rounded-full px-2.5 text-xs font-medium transition duration-150 active:scale-95"
        >
          丢弃
        </button>}
      </div>
    </div>
  );
}
