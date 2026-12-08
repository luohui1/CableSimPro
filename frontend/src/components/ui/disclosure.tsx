import type { ComponentProps, ReactNode } from "react";
import { Icon } from "@/components/icon";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/cn";

type DisclosureProps = Omit<ComponentProps<typeof Collapsible>, "children" | "defaultOpen" | "title"> & {
  title: ReactNode;
  meta?: ReactNode;
  defaultOpen?: boolean;
  forceMount?: boolean;
  children: ReactNode;
};

function Disclosure({ title, meta, defaultOpen = false, forceMount = false, children, className, ...props }: DisclosureProps) {
  return (
    <Collapsible
      data-slot="disclosure"
      defaultOpen={defaultOpen}
      className={cn("overflow-hidden rounded-ui-item border border-border bg-card", className)}
      {...props}
    >
      <CollapsibleTrigger
        className="group/disclosure flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left text-ui-note font-medium text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span className="min-w-0 flex-1">{title}</span>
        {meta && <span className="shrink-0 text-muted-foreground">{meta}</span>}
        <Icon name="action/chevron-down" className="shrink-0 text-muted-foreground transition-transform group-data-[state=open]/disclosure:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent forceMount={forceMount ? true : undefined} className="overflow-hidden data-[state=closed]:hidden">
        <div className="border-t border-border p-3">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export { Disclosure };
