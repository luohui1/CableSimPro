"use client";

import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";
import { paper } from "./surfaces";
import { take } from "../utils/range";

export interface SpecRow {
  label: string;
  value: string;
  emphasis?: boolean;
}

export function SpecSheet({
  title,
  subtitle,
  rows,
  visibleCount,
  className,
  ...props
}: Omit<
  ComponentProps<"div">,
  "children" | "title" | "subtitle" | "rows" | "visibleCount"
> & {
  title: string;
  subtitle?: string;
  rows: readonly SpecRow[];
  visibleCount: number;
}) {
  return (
    <div
      data-slot="spec-sheet"
      className={cn(
        paper,
        "flex w-full max-w-full flex-col gap-3 rounded-2xl p-4",
        className,
      )}

      {...props}
    >
      <div className="flex flex-col gap-0.5">
        <span className="text-sm font-medium">{title}</span>
        {subtitle && (
          <span className="text-muted-foreground text-xs">{subtitle}</span>
        )}
      </div>

      <div className="flex flex-col">
        {take(rows, visibleCount).map((row) => (
          <div
            key={row.label}
            className="border-foreground/[0.06] fade-in animate-in fill-mode-both grid grid-cols-label-wide items-baseline gap-3 border-t py-1.5 duration-300 first:border-t-0 first:pt-0"
          >
            <span className="text-muted-foreground min-w-0 truncate text-sm" title={row.label}>
              {row.label}
            </span>
            <span
              className={cn(
                "min-w-0 wrap-anywhere text-end text-sm tabular-nums",
                row.emphasis
                  ? "text-ink font-medium"
                  : "text-ink-2",
              )}
            >
              {row.value}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
