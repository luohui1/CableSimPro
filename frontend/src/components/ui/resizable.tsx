import {
  Group,
  Panel,
  Separator,
  useDefaultLayout,
  useGroupRef,
  usePanelRef,
  type GroupImperativeHandle,
  type GroupProps,
  type LayoutStorage,
  type PanelImperativeHandle,
  type PanelProps,
  type PanelSize,
  type SeparatorProps,
} from "react-resizable-panels";
import { cn } from "@/lib/cn";

export const safeLayoutStorage: LayoutStorage = {
  getItem(key: string) {
    try {
      return typeof window === "undefined" ? null : window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string) {
    try {
      if (typeof window !== "undefined") window.localStorage.setItem(key, value);
    } catch {
      /* Private browsing or quota full: keep in-memory layout for current session. */
    }
  },
};

export function ResizablePanelGroup({ className, ...props }: Omit<GroupProps, "style">) {
  return <Group data-slot="resizable-panel-group" className={cn("resizable-group", className)} {...props} />;
}

export function ResizablePanel({ className, ...props }: Omit<PanelProps, "style">) {
  return <Panel data-slot="resizable-panel" className={cn("resizable-panel-content", className)} {...props} />;
}

export function ResizableHandle({ className, ...props }: Omit<SeparatorProps, "style">) {
  return <Separator data-slot="resizable-handle" className={cn("resizable-handle", className)} {...props} />;
}

export {
  useDefaultLayout,
  useGroupRef,
  usePanelRef,
  type GroupImperativeHandle,
  type LayoutStorage,
  type PanelImperativeHandle,
  type PanelSize,
};
