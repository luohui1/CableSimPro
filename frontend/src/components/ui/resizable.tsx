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

const LAYOUT_TOTAL_PERCENT = 100;
const LAYOUT_TOTAL_TOLERANCE = 0.5;

function isValidLayoutRatios(entries: ReadonlyArray<readonly [string, unknown]>): boolean {
  if (entries.length === 0) return false;
  let total = 0;
  let workspaceSize: number | undefined;
  const seen = new Set<string>();
  for (const [id, size] of entries) {
    if (id.length === 0 || seen.has(id)) return false;
    if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
      return false;
    }
    seen.add(id);
    total += size;
    if (id === "workspace") workspaceSize = size;
  }
  return (
    Math.abs(total - LAYOUT_TOTAL_PERCENT) <= LAYOUT_TOTAL_TOLERANCE &&
    workspaceSize !== undefined &&
    workspaceSize > 0
  );
}

/**
 * react-resizable-panels@4.24.0 useDefaultLayout stores Layout objects (Record<panelId, number>)
 * and migrates legacy v2/v3 objects (Record<panelIdsCsv, { layout: number[] }>).
 */
export function isValidStoredLayout(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return false;
  if (entries.every(([, item]) => typeof item === "number")) {
    return isValidLayoutRatios(entries);
  }
  return entries.every(([idCsv, item]) => {
    if (
      idCsv.length === 0 ||
      typeof item !== "object" ||
      item === null ||
      Array.isArray(item)
    ) {
      return false;
    }
    const layout = (item as { layout?: unknown }).layout;
    if (!Array.isArray(layout)) return false;
    const panelIds = idCsv.split(",");
    if (panelIds.length !== layout.length) return false;
    return isValidLayoutRatios(panelIds.map((id, index) => [id, layout[index]] as const));
  });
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
