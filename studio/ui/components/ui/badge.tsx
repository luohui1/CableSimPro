import { mergeProps } from "@base-ui/react/merge-props"
import { useRender } from "@base-ui/react/use-render"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

// A tag states one fact in a few words. 13 px, round; the verdict tones always come with an icon (see kit/marks).
const badgeVariants = cva(
  "group/badge inline-flex h-6 w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-full border border-transparent px-2 text-xs font-medium whitespace-nowrap transition-colors duration-fast focus-visible:ring-3 focus-visible:ring-ring has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&>svg]:pointer-events-none [&>svg]:size-3.5!",
  {
    variants: {
      variant: {
        default: "bg-copper text-on-copper",
        secondary: "bg-subtle text-ink-2",
        destructive: "bg-error-fill text-error",
        outline: "border-line-strong text-ink-2",
        ghost: "text-ink-2 hover:bg-hover",
        link: "text-copper underline-offset-4 hover:underline",
        success: "bg-success-fill text-success",
        attention: "bg-attention-fill text-attention-ink",
        error: "bg-error-fill text-error",
        agent: "bg-agent-fill text-agent-ink",
        selected: "bg-copper-fill text-copper",
        current: "border-state-current-line bg-state-current-fill text-state-current-ink",
        warning: "border-state-warning-line bg-state-warning-fill text-state-warning-ink",
        stale: "border-state-stale-line bg-state-stale-fill text-state-stale-ink",
        trial: "border-dashed border-state-warning-line bg-state-warning-fill text-state-warning-ink",
        passed: "border-state-success-line bg-state-success-fill text-state-success-ink",
        failed: "border-state-danger-line bg-state-danger-fill text-state-danger-ink",
        review: "border-state-trial-line bg-state-trial-fill text-state-trial-ink",
        phaseA: "bg-phase-a-fill text-phase-a-ink",
        phaseB: "bg-phase-b-fill text-phase-b-ink",
        phaseC: "bg-phase-c-fill text-phase-c-ink",
      },
    },
    defaultVariants: {
      variant: "secondary",
    },
  }
)

function Badge({
  className,
  variant = "secondary",
  render,
  ...props
}: useRender.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return useRender({
    defaultTagName: "span",
    props: mergeProps<"span">(
      {
        className: cn(badgeVariants({ variant }), className),
      },
      props
    ),
    render,
    state: {
      slot: "badge",
      variant,
    },
  })
}

export { Badge, badgeVariants }
