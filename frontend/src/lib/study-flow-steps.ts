import { optionalRecord, text } from "@/api/client";
import { expand } from "@/lib/contract-schema";
import { displayName } from "@/lib/display-names";
import type { DomainDocument } from "@/lib/domain-fields";
import { missingInputDestination } from "@/lib/missing-input";
import { nullableParameter } from "@/lib/study-parameter-form";
import {
  preflightFieldLabel,
  readablePreflight,
} from "@/features/field/preflight-labels";

export type StudyFlowStepId =
  | "cable"
  | "section"
  | "conditions"
  | "calculation"
  | "delivery";

export type StudyFlowDot = "ok" | "running" | "error" | "off";

export type StudyFlowIssue = {
  path: string;
  step: Exclude<StudyFlowStepId, "delivery">;
  calculationModule: string;
  label: string;
  message: string;
};

export type StudyFlowStep = {
  id: StudyFlowStepId;
  label: string;
  dot: StudyFlowDot;
  statusText: string;
  missingCount: number;
  firstMissingPath?: string;
  firstMissingModule?: string;
  issues: StudyFlowIssue[];
  active: boolean;
};

/** 预检问题分类：方法不覆盖 / 不适用属于适用范围边界，不能计作可编辑缺项或提供“前往填写”。 */
export function isOutsidePreflightScope(
  item: Record<string, unknown>,
  issue?: Record<string, unknown>,
): boolean {
  const error = optionalRecord(item.error);
  return (
    item.status === "not_applicable" ||
    text(error.code).includes("APPLICAB") ||
    text(issue?.code).includes("APPLICAB") ||
    /不覆盖|未覆盖|不适用|不接受/.test(
      text(issue?.message) || text(error.message),
    )
  );
}

export function rawPreflightIssues(
  item: Record<string, unknown>,
): Record<string, unknown>[] {
  if (item.status === "succeeded") return [];
  const error = optionalRecord(item.error);
  if (Array.isArray(error.issues) && error.issues.length > 0) {
    return (error.issues as unknown[]).map(optionalRecord);
  }
  return Object.keys(error).length > 0 ? [error] : [{}];
}

export function editablePreflightIssues(
  item: Record<string, unknown>,
): Record<string, unknown>[] {
  return rawPreflightIssues(item).filter(
    (issue) => !isOutsidePreflightScope(item, issue),
  );
}

export type UniqueEditablePreflightIssue = {
  item: Record<string, unknown>;
  issue: Record<string, unknown>;
  path: string;
  message: string;
};

/** 按字段路径（无路径时按错误消息）去重提取可编辑预检缺项，供预检弹窗总计、单工况标题与步骤条共同使用。 */
export function collectUniqueEditablePreflightIssues(
  checks: readonly Record<string, unknown>[],
): UniqueEditablePreflightIssue[] {
  const collected: UniqueEditablePreflightIssue[] = [];
  const seenPaths = new Set<string>();
  const seenUnpathed = new Set<string>();
  for (const item of checks) {
    if (item.status === "succeeded") continue;
    const error = optionalRecord(item.error);
    for (const issue of editablePreflightIssues(item)) {
      const path = (text(issue.path) || text(error.path)).trim();
      const msg = (text(issue.message) || text(error.message)).trim();
      if (path) {
        if (seenPaths.has(path)) continue;
        seenPaths.add(path);
      } else if (msg) {
        if (seenUnpathed.has(msg)) continue;
        seenUnpathed.add(msg);
      }
      collected.push({ item, issue, path, message: msg });
    }
  }
  return collected;
}

/** 汇总可编辑缺项字段数：单工况与跨工况统一复用按字段路径去重逻辑。 */
export function countUniqueEditablePreflightFields(
  checks: readonly Record<string, unknown>[],
): number {
  return collectUniqueEditablePreflightIssues(checks).length;
}

export function stepForMissingPath(
  path: string,
  calculationModule = "ampacity",
): Exclude<StudyFlowStepId, "delivery"> {
  if (/\/driver\/candidate_ids(?:\b|\/|$)/.test(path)) return "cable";
  const destination = missingInputDestination(path, calculationModule);
  if (destination.module === "cable") return "cable";
  if (destination.module === "section") return "section";
  if (destination.module === "conditions") return "conditions";
  return "calculation";
}

/** 仅按已安装方法契约声明的 required 字段检查缺项，不在前端新造物理或业务规则。 */
export function contractMissingParameterPaths(
  schema: unknown,
  root: unknown,
  values: Record<string, unknown>,
  prefix = "",
  depth = 0,
): string[] {
  if (depth > 6 || !schema || typeof schema !== "object") return [];
  const model = expand(schema, root);
  const required = Array.isArray(model.required)
    ? (model.required as string[])
    : [];
  const properties = optionalRecord(model.properties);
  const missing: string[] = [];
  for (const key of required) {
    if (!(key in properties)) continue;
    const field = expand(properties[key], root);
    const value = values[key];
    const path = `${prefix}/${key}`;
    if (field.type === "object" && field.properties) {
      if (value === null && nullableParameter(field)) continue;
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        missing.push(path);
      } else {
        missing.push(
          ...contractMissingParameterPaths(
            field,
            root,
            optionalRecord(value),
            path,
            depth + 1,
          ),
        );
      }
      continue;
    }
    if (value === undefined || (value === null && !nullableParameter(field)) || value === "") {
      missing.push(path);
    }
  }
  for (const [key, raw] of Object.entries(properties)) {
    if (required.includes(key)) continue;
    const field = expand(raw, root);
    const value = values[key];
    if (
      field.type === "object" &&
      field.properties &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      missing.push(
        ...contractMissingParameterPaths(
          field,
          root,
          optionalRecord(value),
          `${prefix}/${key}`,
          depth + 1,
        ),
      );
    }
  }
  return missing;
}

/** 仅从宿主现有预检响应与插件契约参数定义提取可编辑缺项，不把方法超范围计作缺字段，也不编造前端校验口径。 */
export function extractStudyFlowIssues({
  preflightData,
  parameterSchema = {},
  currentParameters = {},
  hasConfiguration = true,
  calculationModule = "ampacity",
  includeContractRequired = false,
}: {
  preflightData?: Record<string, unknown>;
  parameterSchema?: Record<string, unknown>;
  currentParameters?: Record<string, unknown>;
  hasConfiguration?: boolean;
  calculationModule?: string;
  includeContractRequired?: boolean;
}): StudyFlowIssue[] {
  const issues: StudyFlowIssue[] = [];
  const seen = new Set<string>();
  const seenPaths = new Set<string>();

  const pushIssue = (
    path: string,
    step: Exclude<StudyFlowStepId, "delivery">,
    label: string,
    message: string,
  ) => {
    const normalizedPath = path.trim();
    if (normalizedPath && seenPaths.has(normalizedPath)) return;
    const key = `${step}::${normalizedPath}::${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (normalizedPath) seenPaths.add(normalizedPath);
    issues.push({
      path: normalizedPath,
      step,
      calculationModule,
      label,
      message,
    });
  };

  if (!hasConfiguration) {
    pushIssue(
      "/parameters",
      "calculation",
      "方法配置",
      "此模块尚未建立计算方法配置。",
    );
    return issues;
  }

  const readable = readablePreflight(preflightData, parameterSchema);
  if (readable) {
    const checks = [
      ...(Array.isArray(readable.cases)
        ? readable.cases.map(optionalRecord)
        : []),
      ...(Array.isArray(readable.crosschecks)
        ? readable.crosschecks.map(optionalRecord)
        : []),
    ];
    for (const { path, message } of collectUniqueEditablePreflightIssues(checks)) {
      const step = stepForMissingPath(path, calculationModule);
      const label = path.startsWith("/parameters")
        ? preflightFieldLabel(path, parameterSchema)
        : missingInputDestination(path, calculationModule).label;
      const msg = message || `${label || displayName(path)}需要核对。`;
      pushIssue(path, step, label, msg);
    }
  }

  if (includeContractRequired && Object.keys(parameterSchema).length) {
    const missingPaths = contractMissingParameterPaths(
      parameterSchema,
      parameterSchema,
      currentParameters,
    );
    for (const rawPath of missingPaths) {
      const fullPath = `/parameters${rawPath}`;
      if (seenPaths.has(fullPath) || seenPaths.has(rawPath)) continue;
      const label = preflightFieldLabel(fullPath, parameterSchema);
      pushIssue(fullPath, "calculation", label, `${label}未填写。`);
    }
  }

  return issues;
}

/** 页面层唯一当前步骤：保证步骤条每次最多只有一个按钮带 aria-current="step"。 */
export function resolveActiveFlowStepId({
  currentModule = "ampacity",
  currentView = "",
  currentInspector = "input",
  hasRun = false,
}: {
  currentModule?: string;
  currentView?: string;
  currentInspector?: string;
  hasRun?: boolean;
}): StudyFlowStepId {
  if (currentModule === "report") return "delivery";
  if (currentModule === "cable") return "cable";
  if (currentModule === "section") return "section";
  if (currentModule === "conditions") return "conditions";
  if (currentInspector === "method") return "calculation";
  if (currentView === "cable") return "cable";
  if (hasRun) return "calculation";
  if (currentView === "section") return "section";
  if (currentInspector === "input") return "conditions";
  return "calculation";
}

export function deriveStudyFlowSteps({
  preflightData,
  preflightLoading = false,
  parameterSchema = {},
  currentParameters = {},
  hasConfiguration = true,
  calculationModule = "ampacity",
  dirty = false,
  dirtyScopes = new Set<string>(),
  run,
  isHistorical = false,
  isStaleRun = false,
  pendingRun = false,
  hasCurrentDelivery = false,
  currentModule = "ampacity",
  currentView = "",
  currentInspector = "input",
}: {
  preflightData?: Record<string, unknown>;
  preflightLoading?: boolean;
  parameterSchema?: Record<string, unknown>;
  currentParameters?: Record<string, unknown>;
  hasConfiguration?: boolean;
  calculationModule?: string;
  domain?: DomainDocument;
  dirty?: boolean;
  dirtyScopes?: ReadonlySet<string>;
  run?: Record<string, unknown>;
  isHistorical?: boolean;
  isStaleRun?: boolean;
  pendingRun?: boolean;
  hasCurrentDelivery?: boolean;
  currentModule?: string;
  currentView?: string;
  currentInspector?: string;
}): StudyFlowStep[] {
  const preflightChecked = !!preflightData;
  const allIssues = extractStudyFlowIssues({
    preflightData,
    parameterSchema,
    currentParameters,
    hasConfiguration,
    calculationModule,
    includeContractRequired: !preflightChecked || dirty,
  }).filter((issue) => !dirtyScopes.has(issue.step));

  const preflightChecks = preflightData
    ? [
        ...(Array.isArray(preflightData.cases)
          ? preflightData.cases.map(optionalRecord)
          : []),
        ...(Array.isArray(preflightData.crosschecks)
          ? preflightData.crosschecks.map(optionalRecord)
          : []),
      ]
    : [];
  const allOutOfScope =
    preflightChecked &&
    preflightChecks.length > 0 &&
    preflightData?.ready === false &&
    preflightChecks.every(
      (item) =>
        item.status !== "succeeded" &&
        countUniqueEditablePreflightFields([item]) === 0 &&
        rawPreflightIssues(item).every((iss) =>
          isOutsidePreflightScope(item, iss),
        ),
    );

  const activeStepId = resolveActiveFlowStepId({
    currentModule,
    currentView,
    currentInspector,
    hasRun: !!run,
  });

  const issuesOf = (step: Exclude<StudyFlowStepId, "delivery">) =>
    allIssues.filter((item) => item.step === step);

  const buildInputStep = (
    id: "cable" | "section" | "conditions",
    label: string,
  ): StudyFlowStep => {
    const active = activeStepId === id;
    const stepIssues = issuesOf(id);
    if (stepIssues.length > 0) {
      return {
        id,
        label,
        dot: "error",
        statusText: "待补齐",
        missingCount: stepIssues.length,
        firstMissingPath: stepIssues[0]?.path || undefined,
        firstMissingModule: stepIssues[0]?.calculationModule,
        issues: stepIssues,
        active,
      };
    }
    if (dirtyScopes.has(id)) {
      return {
        id,
        label,
        dot: "running",
        statusText: "未保存",
        missingCount: 0,
        issues: [],
        active,
      };
    }
    if (preflightLoading && !preflightChecked) {
      return {
        id,
        label,
        dot: "running",
        statusText: "核对中",
        missingCount: 0,
        issues: [],
        active,
      };
    }
    if (preflightChecked) {
      return {
        id,
        label,
        dot: "ok",
        statusText: "就绪",
        missingCount: 0,
        issues: [],
        active,
      };
    }
    return {
      id,
      label,
      dot: "off",
      statusText: "待核对",
      missingCount: 0,
      issues: [],
      active,
    };
  };

  const cableStep = buildInputStep("cable", "型号");
  const sectionStep = buildInputStep("section", "敷设截面");
  const conditionsStep = buildInputStep("conditions", "工况");

  const calcIssues = issuesOf("calculation");
  const runStatus = text(run?.status);
  const runVerified =
    !!run &&
    run.integrity === "verified" &&
    ["succeeded", "partial"].includes(runStatus);

  const calcActive = activeStepId === "calculation";

  const calculationStep: StudyFlowStep =
    calcIssues.length > 0
      ? {
          id: "calculation",
          label: "计算",
          dot: "error",
          statusText: "待补齐",
          missingCount: calcIssues.length,
          firstMissingPath: calcIssues[0]?.path || undefined,
          firstMissingModule: calcIssues[0]?.calculationModule,
          issues: calcIssues,
          active: calcActive,
        }
      : pendingRun
        ? {
            id: "calculation",
            label: "计算",
            dot: "running",
            statusText: "运行中",
            missingCount: 0,
            issues: [],
            active: calcActive,
          }
        : dirty
          ? {
              id: "calculation",
              label: "计算",
              dot: "running",
              statusText: "待保存",
              missingCount: 0,
              issues: [],
              active: calcActive,
            }
          : !run && allOutOfScope
            ? {
                id: "calculation",
                label: "计算",
                dot: "error",
                statusText: "不适用",
                missingCount: 0,
                issues: [],
                active: calcActive,
              }
            : !run
              ? {
                  id: "calculation",
                  label: "计算",
                  dot: "off",
                  statusText: "待运行",
                  missingCount: 0,
                  issues: [],
                  active: calcActive,
                }
              : isStaleRun
                ? {
                    id: "calculation",
                    label: "计算",
                    dot: "running",
                    statusText: "待重算",
                    missingCount: 0,
                    issues: [],
                    active: calcActive,
                  }
                : runVerified
                  ? {
                      id: "calculation",
                      label: "计算",
                      dot: "ok",
                      statusText: "已计算",
                      missingCount: 0,
                      issues: [],
                      active: calcActive,
                    }
                  : {
                      id: "calculation",
                      label: "计算",
                      dot: "error",
                      statusText: "失败",
                      missingCount: 0,
                      issues: [],
                      active: calcActive,
                    };

  const deliveryReady = runVerified && !isHistorical && !isStaleRun && !dirty;
  const deliveryStep: StudyFlowStep = {
    id: "delivery",
    label: "交付",
    dot: hasCurrentDelivery ? "ok" : deliveryReady ? "running" : "off",
    statusText: hasCurrentDelivery
      ? "已生成"
      : deliveryReady
        ? "可出书"
        : "待计算",
    missingCount: 0,
    issues: [],
    active: activeStepId === "delivery",
  };

  return [
    cableStep,
    sectionStep,
    conditionsStep,
    calculationStep,
    deliveryStep,
  ];
}
