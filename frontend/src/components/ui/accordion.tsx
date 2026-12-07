"use client";

import type { ComponentProps } from "react";
import { Accordion as AccordionPrimitive } from "radix-ui";
import { Icon } from "@/components/icon";
import { cn } from "@/lib/cn";

export function Accordion({
  className,
  ...props
}: ComponentProps<typeof AccordionPrimitive.Root>) {
  return (
    <AccordionPrimitive.Root
      data-slot="accordion"
      className={cn("accordion-root", className)}
      {...props}
    />
  );
}

export function AccordionItem({
  className,
  ...props
}: Omit<ComponentProps<typeof AccordionPrimitive.Item>, "style">) {
  return (
    <AccordionPrimitive.Item
      data-slot="accordion-item"
      className={cn("accordion-item", className)}
      {...props}
    />
  );
}

export function AccordionTrigger({
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof AccordionPrimitive.Trigger>, "style">) {
  return (
    <AccordionPrimitive.Header className="accordion-header">
      <AccordionPrimitive.Trigger
        data-slot="accordion-trigger"
        className={cn("accordion-trigger", className)}
        {...props}
      >
        <span
          className="accordion-trigger-title"
          title={typeof children === "string" ? children : undefined}
        >
          {children}
        </span>
        <Icon name="action/chevron-down" />
      </AccordionPrimitive.Trigger>
    </AccordionPrimitive.Header>
  );
}

export function AccordionContent({
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof AccordionPrimitive.Content>, "style">) {
  return (
    <AccordionPrimitive.Content
      data-slot="accordion-content"
      className={cn("accordion-content", className)}
      {...props}
    >
      {children}
    </AccordionPrimitive.Content>
  );
}
