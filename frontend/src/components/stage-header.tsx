import type { ReactNode } from "react";
import { Icon } from "@/components/icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/cn";

export function StageHeader({
  step,
  title,
  description,
  status,
  picker,
  actions,
  nextStep,
  children,
  className,
}: {
  step?: string;
  title: ReactNode;
  description?: ReactNode;
  status?: ReactNode;
  picker?: ReactNode;
  actions?: ReactNode;
  nextStep?: {
    label: string;
    onClick: () => void;
    disabled?: boolean;
    title?: string;
  };
  children?: ReactNode;
  className?: string;
}) {
  return (
    <Card data-slot="stage-header" className={cn("gap-2.5 py-3", className)}>
      <CardHeader className="gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {step && <Badge variant="outline">{step}</Badge>}
            <CardTitle className="text-ui-subheading font-semibold">{title}</CardTitle>
            {status}
          </div>
          {(picker || actions || nextStep) && (
            <div className="flex flex-wrap items-center gap-2">
              {picker}
              {actions}
              {nextStep && (
                <Button
                  type="button"
                  variant="outline"
                  size="compact"
                  disabled={nextStep.disabled}
                  title={nextStep.title}
                  onClick={nextStep.onClick}
                >
                  <span>{nextStep.label}</span>
                  <Icon name="action/chevron-right" />
                </Button>
              )}
            </div>
          )}
        </div>
        {description && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      {children && <div className="border-t border-border px-3 pt-2.5">{children}</div>}
    </Card>
  );
}
