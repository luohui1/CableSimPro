import { useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { cn } from "@/lib/cn";

export function TraceDisclosure({
  title = "追溯信息",
  summary,
  copyText,
  defaultOpen = false,
  open,
  onOpenChange,
  children,
  className,
}: {
  title?: ReactNode;
  summary?: ReactNode;
  copyText?: string;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  children: ReactNode;
}) {
  const [copied, setCopied] = useState(false);

  return (
    <Disclosure
      title={title}
      meta={
        summary ? (
          typeof summary === "string" ? (
            <Badge variant="outline" className="font-mono text-ui-caption">
              {summary}
            </Badge>
          ) : (
            summary
          )
        ) : undefined
      }
      defaultOpen={defaultOpen}
      open={open}
      onOpenChange={onOpenChange}
      className={cn("trace-disclosure", className)}
    >
      <div className="flex flex-col gap-2 text-ui-note">
        {copyText && (
          <div className="flex justify-end">
            <Button
              type="button"
              variant="outline"
              size="compact"
              onClick={() => {
                if (typeof navigator !== "undefined" && navigator.clipboard) {
                  void navigator.clipboard.writeText(copyText).then(() => {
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
        {children}
      </div>
    </Disclosure>
  );
}
