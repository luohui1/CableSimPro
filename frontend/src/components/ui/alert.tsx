import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/cn";

const variants = {
  info: "border-line bg-fill",
  warning: "border-s-[3px] border-attention/40 border-s-attention bg-attention/10",
  destructive: "border-s-[3px] border-destructive/40 border-s-destructive bg-destructive/10",
} as const;

function Alert({
  variant = "info",
  icon,
  action,
  className,
  children,
  ...props
}: ComponentProps<"div"> & { variant?: keyof typeof variants; icon?: ReactNode; action?: ReactNode }) {
  return (
    <div
      role="note"
      data-slot="alert"
      data-variant={variant}
      className={cn("flex items-start gap-3 rounded-ui-item border p-3 text-ui-note text-foreground", variants[variant], className)}
      {...props}
    >
      {icon && <span data-slot="alert-icon" className="mt-0.5 shrink-0">{icon}</span>}
      <div className="min-w-0 flex-1">{children}</div>
      {action && (
        <div
          data-slot="alert-action"
          className="flex shrink-0 flex-wrap items-center justify-end gap-2 [@container(max-width:28rem)]:order-last [@container(max-width:28rem)]:w-full [@container(max-width:28rem)]:justify-start"
        >
          {action}
        </div>
      )}
    </div>
  );
}

function AlertTitle({ className, ...props }: ComponentProps<"h5">) {
  return (
    <h5
      data-slot="alert-title"
      className={cn("mb-1 font-medium leading-none", className)}
      {...props}
    />
  );
}

function AlertDescription({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-description"
      className={cn("text-ui-note text-muted-foreground [&_p]:leading-relaxed", className)}
      {...props}
    />
  );
}

export { Alert, AlertTitle, AlertDescription };
