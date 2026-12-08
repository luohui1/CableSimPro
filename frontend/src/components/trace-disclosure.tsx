import { useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { cn } from "@/lib/cn";

export type TraceDisclosureRow = {
  label: string;
  value: ReactNode;
  mono?: boolean;
};

export function TraceDisclosure({
  title = "追溯信息",
  summary,
  copyText,
  rows,
  defaultOpen = false,
  open,
  onOpenChange,
  children,
  className,
}: {
  title?: ReactNode;
  summary?: ReactNode;
  copyText?: string;
  rows?: readonly TraceDisclosureRow[];
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  children?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const firstMonoString =
    !copyText && rows?.length === 1 && typeof rows[0].value === "string"
      ? rows[0].value
      : undefined;
  const effectiveCopyText = copyText ?? firstMonoString;
  const effectiveSummary =
    summary ??
    (firstMonoString && firstMonoString.length > 16
      ? `${firstMonoString.slice(0, 12)}…`
      : undefined);

  return (
    <Disclosure
      title={title}
      meta={
        effectiveSummary ? (
          typeof effectiveSummary === "string" ? (
            <Badge variant="outline" className="font-mono text-ui-caption">
              {effectiveSummary}
            </Badge>
          ) : (
            effectiveSummary
          )
        ) : undefined
      }
      defaultOpen={defaultOpen}
      open={open}
      onOpenChange={onOpenChange}
      className={cn("trace-disclosure", className)}
    >
      <div className="flex flex-col gap-2 text-ui-note">
        {effectiveCopyText && (
          <div className="flex justify-end">
            <Button
              type="button"
              variant="outline"
              size="compact"
              onClick={() => {
                if (typeof navigator !== "undefined" && navigator.clipboard) {
                  void navigator.clipboard.writeText(effectiveCopyText).then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  });
                }
              }}
            >
              {copied ? "已复制" : "复制摘要"}
            </Button>
          </div>
        )}
        {rows && rows.length > 0 && (
          <dl className="trace-list">
            {rows.map((row) => (
              <div key={row.label}>
                <dt>{row.label}</dt>
                <dd className={row.mono ? "font-mono" : undefined}>{row.value}</dd>
              </div>
            ))}
          </dl>
        )}
        {children}
      </div>
    </Disclosure>
  );
}
