import { optionalRecord, text } from "@/api/client";
import { resolveValidatedCaseId } from "@/lib/study-active-run";

export const RESULT_INSPECTOR_COLLAPSE_BREAKPOINT = 1600;
export const RESULT_INSPECTOR_STORAGE_KEY = "cablesim:study-result-inspector";

/**
 * 结果模式右侧“运行快照”检查器折叠判定：
 * - 用户手动切换后（userOverride !== null）始终尊重其选择；
 * - 无手动偏好且存在有效视口宽度时，width < 1600 默认收起以让出内容宽度；
 * - SSR 或未提供视口宽度的最小 DOM 环境中默认不强行折叠。
 */
export function resolveResultInspectorCollapsed(
  viewportWidth: number | undefined,
  userOverride: boolean | null,
): boolean {
  if (userOverride !== null) return userOverride;
  if (
    typeof viewportWidth !== "number" ||
    !Number.isFinite(viewportWidth) ||
    viewportWidth <= 0
  ) {
    return false;
  }
  return viewportWidth < RESULT_INSPECTOR_COLLAPSE_BREAKPOINT;
}

export type ResultInspectorTargetOptions = {
  viewportWidth: number | undefined;
  userOverride: boolean | null;
  temporaryExpanded: boolean;
  temporaryDismissed?: boolean;
};

/**
 * 结果模式右侧检查器目标折叠状态：
 * - 方法面板、Agent 面板、对象选择或预检缺项聚焦触发临时展开（不改写 userOverride）；
 * - 退出临时展开回到普通结果视图后，显式恢复 userOverride，无偏好时按 1600px 断点决定。
 */
export function computeResultInspectorTargetCollapsed({
  viewportWidth,
  userOverride,
  temporaryExpanded,
  temporaryDismissed = false,
}: ResultInspectorTargetOptions): boolean {
  if (temporaryExpanded) return temporaryDismissed;
  return resolveResultInspectorCollapsed(viewportWidth, userOverride);
}

export function readResultInspectorOverride(): boolean | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(RESULT_INSPECTOR_STORAGE_KEY);
    if (raw === "collapsed") return true;
    if (raw === "expanded") return false;
    return null;
  } catch {
    return null;
  }
}

export function writeResultInspectorOverride(collapsed: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(
      RESULT_INSPECTOR_STORAGE_KEY,
      collapsed ? "collapsed" : "expanded",
    );
  } catch {
    // 存储配额或隐私模式失败时退回当前会话内存态。
  }
}

export type StudyResultSelection = {
  module: string;
  run: string;
  case: string;
  view?: "section" | "cable" | "three" | "field";
};

export function restoreStudyResultSelection(
  selection: StudyResultSelection | null,
  {
    calculatedModule,
    resultModules,
    runs,
  }: {
    calculatedModule: string;
    resultModules: readonly string[];
    runs: readonly Record<string, unknown>[];
  },
): StudyResultSelection {
  const module =
    selection && resultModules.includes(selection.module)
      ? selection.module
      : calculatedModule;
  if (!selection || module !== selection.module) {
    return { module, run: "", case: "", view: selection?.view };
  }

  const expectedModule = selection.module === calculatedModule ? "" : selection.module;
  const moduleRuns = runs.filter(
    (item) => text(optionalRecord(item.snapshot).module) === expectedModule,
  );
  const run = selection.run
    ? moduleRuns.find((item) => text(item.id) === selection.run)
    : moduleRuns.at(-1);
  if (!run) return { module, run: "", case: "", view: selection.view };

  const resolvedCase = selection.case
    ? resolveValidatedCaseId(run, selection.case)
    : "";
  return {
    module,
    run: selection.run || "",
    case: resolvedCase === selection.case ? selection.case : "",
    view: selection.view,
  };
}
