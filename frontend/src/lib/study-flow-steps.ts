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
  issues: StudyFlowIssue[];
  active: boolean;
};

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

/** 仅从宿主现有预检响应与插件契约参数定义提取缺项，不编造前端校验口径。 */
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
    const key = `${step}::${normalizedPath}::${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (normalizedPath) seenPaths.add(normalizedPath);
    issues.push({ path: normalizedPath, step, label, message });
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
    for (const item of checks) {
      if (item.status === "succeeded") continue;
      const error = optionalRecord(item.error);
      const rawIssues =
        Array.isArray(error.issues) && error.issues.length
          ? error.issues
          : Object.keys(error).length
            ? [error]
            : [];
      for (const raw of rawIssues) {
        const issue = optionalRecord(raw);
        const path = text(issue.path) || text(error.path);
        const step = stepForMissingPath(path, calculationModule);
        const label = path.startsWith("/parameters")
          ? preflightFieldLabel(path, parameterSchema)
          : missingInputDestination(path, calculationModule).label;
        const msg =
          text(issue.message) ||
          text(error.message) ||
          `${label || displayName(path)}需要核对。`;
        pushIssue(path, step, label, msg);
      }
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

export function deriveStudyFlowSteps({
  preflightData,
  preflightLoading = false,
  parameterSchema = {},
  currentParameters = {},
  hasConfiguration = true,
  calculationModule = "ampacity",
  domain,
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
  });

  const issuesOf = (step: Exclude<StudyFlowStepId, "delivery">) =>
    allIssues.filter((item) => item.step === step);

  const buildInputStep = (
    id: "cable" | "section" | "conditions",
    label: string,
    hasDomainObjects: boolean,
    active: boolean,
  ): StudyFlowStep => {
    const stepIssues = issuesOf(id);
    if (stepIssues.length > 0) {
      return {
        id,
        label,
        dot: "error",
        statusText: "待补齐",
        missingCount: stepIssues.length,
        firstMissingPath: stepIssues[0]?.path || undefined,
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
    if (preflightChecked || hasDomainObjects) {
      return {
        id,
        label,
        dot: "ok",
        statusText: preflightChecked ? "就绪" : "已填写",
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

  const cableStep = buildInputStep(
    "cable",
    "型号",
    Boolean(domain?.cable_types?.length),
    currentModule === "cable" || currentView === "cable",
  );

  const sectionStep = buildInputStep(
    "section",
    "敷设截面",
    Boolean(domain?.sections?.length),
    currentModule === "section" ||
      (currentModule !== "report" &&
        currentInspector !== "method" &&
        currentView === "section"),
  );

  const conditionsStep = buildInputStep(
    "conditions",
    "工况",
    Boolean(domain?.load_cases?.length),
    currentModule === "conditions" ||
      (currentModule !== "report" &&
        currentModule !== "section" &&
        currentInspector === "input" &&
        currentView !== "cable" &&
        currentView !== "section"),
  );

  const calcIssues = issuesOf("calculation");
  const runStatus = text(run?.status);
  const runVerified =
    !!run &&
    run.integrity === "verified" &&
    ["succeeded", "partial"].includes(runStatus);

  const calcActive =
    currentModule !== "report" &&
    !["cable", "section", "conditions"].includes(currentModule) &&
    (currentInspector === "method" || !!run);

  const calculationStep: StudyFlowStep =
    calcIssues.length > 0
      ? {
          id: "calculation",
          label: "计算",
          dot: "error",
          statusText: "待补齐",
          missingCount: calcIssues.length,
          firstMissingPath: calcIssues[0]?.path || undefined,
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
    active: currentModule === "report",
  };

  return [
    cableStep,
    sectionStep,
    conditionsStep,
    calculationStep,
    deliveryStep,
  ];
}
