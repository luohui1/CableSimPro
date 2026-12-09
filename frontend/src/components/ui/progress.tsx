"use client"

import * as React from "react"
import { cn } from '@/lib/cn'
import { Progress as ProgressPrimitive } from "radix-ui"

export function temperatureProgressTone(temperature: number, limit: number) {
  if (temperature > limit) return 'failure'
  return temperature > limit * 0.75 ? 'warning' : 'success'
}

function Progress({
  className,
  value,
  tone,
  ...props
}: React.ComponentProps<typeof ProgressPrimitive.Root> & { tone?: 'current' | 'success' | 'warning' | 'failure' }) {
  return (
    <ProgressPrimitive.Root asChild value={value}
      data-slot="progress"
      data-tone={tone}
      className={cn(
        "relative h-2 w-full overflow-hidden rounded-ui-pill bg-primary/20",
        className
      )}
      {...props}
    >
      <progress className="native-progress" value={value ?? undefined} max={100} />
    </ProgressPrimitive.Root>
  )
}

export { Progress }
