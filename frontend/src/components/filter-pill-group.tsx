import type { ComponentProps, ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/cn";

export type FilterPillItem = {
  value: string;
  label: ReactNode;
  count?: number;
  badgeVariant?: ComponentProps<typeof Badge>["variant"];
  disabled?: boolean;
};

export function FilterPillGroup({
  label,
  value,
  onValueChange,
  items,
  className,
}: {
  label: string;
  value: string;
  onValueChange: (value: string) => void;
  items: FilterPillItem[];
  className?: string;
}) {
  return (
    <ToggleGroup
      type="single"
      spacing={1}
      aria-label={label}
      value={value}
      onValueChange={(next) => {
        if (next) onValueChange(next);
      }}
      className={cn("flex-wrap gap-1.5", className)}
    >
      {items.map((item) => {
        const active = item.value === value;
        return (
          <ToggleGroupItem
            key={item.value}
            value={item.value}
            disabled={item.disabled}
            className="h-8 gap-1.5 rounded-ui-pill border border-border bg-card px-3 text-ui-note data-[state=on]:border-primary data-[state=on]:bg-primary data-[state=on]:text-primary-foreground"
          >
            <span>{item.label}</span>
            {item.count !== undefined && (
              <Badge
                variant={active ? "default" : (item.badgeVariant ?? "outline")}
                className={cn(
                  "px-1.5 py-0 text-ui-caption tabular-nums",
                  active && "border-primary-foreground bg-primary-foreground text-primary",
                )}
              >
                {item.count}
              </Badge>
            )}
          </ToggleGroupItem>
        );
      })}
    </ToggleGroup>
  );
}
