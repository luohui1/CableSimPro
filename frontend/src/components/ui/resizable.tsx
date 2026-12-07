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

function isFiniteNumberArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === "number" && Number.isFinite(item))
  );
}

/**
 * react-resizable-panels@4.24.0 useDefaultLayout stores Layout objects (Record<panelId, number>)
 * and migrates legacy v2/v3 objects (Record<panelIdsCsv, { layout: number[] }>).
 */
function isValidStoredLayout(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return false;
  if (entries.every(([id, size]) => id.length > 0 && typeof size === "number" && Number.isFinite(size))) {
    return true;
  }
  return entries.every(
    ([id, item]) =>
      id.length > 0 &&
      typeof item === "object" &&
      item !== null &&
      !Array.isArray(item) &&
      isFiniteNumberArray((item as { layout?: unknown }).layout),
  );
}

export const safeLayoutStorage: LayoutStorage = {
  getItem(key: string) {
    try {
      if (typeof window === "undefined") return null;
      const raw = window.localStorage.getItem(key);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      return isValidStoredLayout(parsed) ? raw : null;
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
