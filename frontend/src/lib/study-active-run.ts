import { numeric, optionalRecord, text } from "@/api/client";
import type { StudyDefinition, StudyRow } from "@/api/research";
import { savedCaseLabel } from "@/components/study-run-label";
import { displayName } from "@/lib/display-names";
import { entityLabel, savedDomain, type DomainDocument } from "@/lib/domain-fields";
import { engineeringQuantity, formatDateTime } from "@/lib/format";
import { selectionView } from "@/lib/selection-view";
import { rootModule } from "@/lib/study-config";
import { isVersionStale } from "@/lib/version-status";

export type RunSnapshotItem = {
  label: string;
  value: string;
};

export type RunSnapshotInputStatus = "ready" | "loading" | "unavailable";

export type SavedCaseInputState =
  | "ready"
  | "loading"
  | "unavailable"
  | "no_domain";

export type SavedCaseDomainResult = {
  domain: DomainDocument | undefined;
  status: SavedCaseInputState;
  effectiveRun: Record<string, unknown> | undefined;
  resolvedCaseId: string;
  caseInputDigest: string;
};

export type RunSnapshotSummary = {
  runId: string;
  caseId: string;
  caseLabel: string;
  sequence: number | null;
  createdText: string;
  methodName: string;
  methodVersion: string;
  items: RunSnapshotItem[];
  inputDigest: string;
  caseInputDigest: string;
  inputStatus: RunSnapshotInputStatus;
};

export type ExtractSnapshotOptions = {
  hydratedRun?: Record<string, unknown>;
  inputLoading?: boolean;
  inputError?: boolean;
  caseLabel?: string;
};

export type StudyActiveRun = {
  /** 当前页面模块（如 ampacity、selection、sweep、method-compare、report） */
  module: string;
  /** 对应的分析计算模块 */
  analysisModule: string;
  /** 子模块配置键（根模块为空串） */
  configuredModule: string;
  /** 当前查看的单一运行对象 */
  run: Record<string, unknown> | undefined;
  /** 当前查看运行 ID（未运行时为空串） */
  runId: string;
  /** 第 n 次运行序号 */
  sequence: number | null;
  /** 当前查看工况 ID */
  caseId: string;
  /** 当前模块或研究存在更新的运行 */
  isOlderThanLatest: boolean;
  /** 该运行本身相对当前输入或方法版本已过期 */
  isStaleRun: boolean;
  /** 该运行是否为历史结果（旧序号或已过期） */
  isHistorical: boolean;
  /** 是否处于“查看历史运行”视图（顶栏显示“正在查看第 n 次运行（历史）”与“回到最新”） */
  viewingHistorical: boolean;
  /** 顶栏历史运行提示文案 */
  historicalBannerLabel: string;
  /** 是否可点击“回到最新”返回最新运行或当前工况 */
  canReturnToLatest: boolean;
  /** 研究级最近一次运行摘要 */
  studyLatestRun: Record<string, unknown> | undefined;
  /** 研究级最近运行所属子模块 */
  studyLatestModule: string;
  /** 当前模块尚无运行但研究在其他模块有最近运行 */
  studyLatestInOtherModule: boolean;
  /** 该运行当时的固定输入快照摘要（仅读取 run.snapshot，不读当前草稿） */
  snapshotSummary: RunSnapshotSummary | null;
};

const DEFAULT_INPUT_MODULES: ReadonlySet<string> = new Set([
  "cable",
  "section",
  "conditions",
]);

function formatSnapshotQuantity(
  quantity: string,
  value: number | null,
  unit: string,
): string {
  if (value === null || !Number.isFinite(value)) return "";
  const formatted = engineeringQuantity(quantity, value, unit);
  if (!formatted.text || formatted.text === "—") return "";
  return formatted.unit && formatted.unit !== "—"
    ? `${formatted.text} ${formatted.unit}`
    : formatted.text;
}

/** 校验工况 ID 是否存在于当前保存运行中，缺失或越界时回退到该运行的默认有效工况。 */
export function resolveValidatedCaseId(
  run: Record<string, unknown> | undefined,
  requestedCaseId?: string,
): string {
  if (!run) return "";
  const outputCases = Array.isArray(optionalRecord(run.output).cases)
    ? (optionalRecord(run.output).cases as unknown[]).map(optionalRecord)
    : [];
  const snapshotCases = Array.isArray(optionalRecord(run.snapshot).cases)
    ? (optionalRecord(run.snapshot).cases as unknown[]).map(optionalRecord)
    : [];
  const knownIds = new Set(
    [...outputCases, ...snapshotCases]
      .map((item) => text(item.case_id))
      .filter(Boolean),
  );
  if (
    requestedCaseId &&
    (knownIds.size === 0 || knownIds.has(requestedCaseId))
  ) {
    return requestedCaseId;
  }
  const driverKind = text(
    optionalRecord(
      optionalRecord(optionalRecord(run.snapshot).definition).driver,
    ).kind,
  );
  if (driverKind === "selection") {
    try {
      const sel = selectionView(run);
      if (
        sel.recommendation?.id &&
        (knownIds.size === 0 || knownIds.has(sel.recommendation.id))
      ) {
        return sel.recommendation.id;
      }
      return "";
    } catch {
      /* 选型视图不可用时回退至保存工况顺序 */
    }
  }
  const convergenceRef = text(
    optionalRecord(run.convergence).reference_case_id,
  );
  if (
    convergenceRef &&
    (knownIds.size === 0 || knownIds.has(convergenceRef))
  ) {
    const refCase = outputCases.find(
      (item) => text(item.case_id) === convergenceRef,
    );
    if (!refCase || refCase.status === "succeeded") {
      return convergenceRef;
    }
  }
  const succeeded = outputCases.find((item) => item.status === "succeeded");
  if (succeeded && text(succeeded.case_id)) return text(succeeded.case_id);
  if (outputCases[0] && text(outputCases[0].case_id))
    return text(outputCases[0].case_id);
  return text(snapshotCases[0]?.case_id);
}

/**
 * 按 runId + caseId 解析并核验保存运行的工况领域输入：
 * 只要 snapshot.cases 非空，就严格读取对应工况的已核验 input，绝不回退到基础 savedDomain(run)。
 */
export function resolveSavedCaseDomain(
  run: Record<string, unknown> | undefined,
  caseId = "",
  options: Pick<
    ExtractSnapshotOptions,
    "hydratedRun" | "inputLoading" | "inputError"
  > = {},
): SavedCaseDomainResult {
  if (!run) {
    return {
      domain: undefined,
      status: options.inputLoading ? "loading" : "unavailable",
      effectiveRun: undefined,
      resolvedCaseId: caseId,
      caseInputDigest: "",
    };
  }
  const integrityInvalid =
    run.integrity !== undefined && run.integrity !== "verified";
  let effectiveRun = run;
  let hasHydrateError = Boolean(options.inputError);
  if (options.hydratedRun) {
    const hydrated = options.hydratedRun;
    const hydratedValid =
      hydrated.integrity === "verified" &&
      text(hydrated.id) === text(run.id) &&
      text(hydrated.workspace) === text(run.workspace) &&
      text(hydrated.study) === text(run.study) &&
      text(hydrated.input_digest) === text(run.input_digest);
    if (hydratedValid) {
      effectiveRun = hydrated;
    } else {
      hasHydrateError = true;
    }
  }

  const snapshot = optionalRecord(effectiveRun.snapshot);
  const cases = Array.isArray(snapshot.cases)
    ? (snapshot.cases as unknown[]).map(optionalRecord)
    : [];
  const resolvedCaseId = caseId || resolveValidatedCaseId(effectiveRun);
  const matchedCase =
    cases.length > 0
      ? resolvedCaseId
        ? cases.find((row) => text(row.case_id) === resolvedCaseId)
        : cases.length === 1
          ? cases[0]
          : undefined
      : undefined;
  const caseInputDigest = text(optionalRecord(matchedCase?.input_ref).sha256);

  if (integrityInvalid || hasHydrateError) {
    return {
      domain: undefined,
      status: "unavailable",
      effectiveRun,
      resolvedCaseId,
      caseInputDigest,
    };
  }

  if (cases.length > 0) {
    if (!matchedCase) {
      return {
        domain: undefined,
        status: "unavailable",
        effectiveRun,
        resolvedCaseId,
        caseInputDigest,
      };
    }
    const rawInput = matchedCase.input;
    if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
      const caseDomain = optionalRecord(rawInput);
      if (caseDomain.schema_version === "cablesim.domain/1") {
        return {
          domain: caseDomain as DomainDocument,
          status: "ready",
          effectiveRun,
          resolvedCaseId,
          caseInputDigest,
        };
      }
      if (
        typeof caseDomain.schema_version === "string" &&
        caseDomain.schema_version.length > 0
      ) {
        return {
          domain: undefined,
          status: "no_domain",
          effectiveRun,
          resolvedCaseId,
          caseInputDigest,
        };
      }
      return {
        domain: undefined,
        status: "unavailable",
        effectiveRun,
        resolvedCaseId,
        caseInputDigest,
      };
    }
    if (matchedCase.input_ref && options.inputLoading) {
      return {
        domain: undefined,
        status: "loading",
        effectiveRun,
        resolvedCaseId,
        caseInputDigest,
      };
    }
    return {
      domain: undefined,
      status: "unavailable",
      effectiveRun,
      resolvedCaseId,
      caseInputDigest,
    };
  }

  if (caseId) {
    return {
      domain: undefined,
      status: "unavailable",
      effectiveRun,
      resolvedCaseId,
      caseInputDigest: "",
    };
  }
  const baseDomain = savedDomain(effectiveRun);
  if (baseDomain) {
    return {
      domain: baseDomain,
      status: "ready",
      effectiveRun,
      resolvedCaseId,
      caseInputDigest: "",
    };
  }
  const definitionInput = optionalRecord(
    optionalRecord(snapshot.study_definition || snapshot.definition)
      .method_input,
  );
  if (
    typeof definitionInput.schema_version === "string" &&
    definitionInput.schema_version.length > 0 &&
    definitionInput.schema_version !== "cablesim.domain/1"
  ) {
    return {
      domain: undefined,
      status: "no_domain",
      effectiveRun,
      resolvedCaseId,
      caseInputDigest: "",
    };
  }
  return {
    domain: undefined,
    status: "unavailable",
    effectiveRun,
    resolvedCaseId,
    caseInputDigest: "",
  };
}

/** 仅从保存运行的对应工况输入（内联或按需加载并通过摘要校验）提取摘要，绝不回退基础模型或编造缺失值。 */
export function extractRunSnapshotSummary(
  run: Record<string, unknown> | undefined,
  sequence: number | null,
  caseId = "",
  catalog: readonly Record<string, unknown>[] = [],
  options: ExtractSnapshotOptions = {},
): RunSnapshotSummary | null {
  if (!run) return null;
  const baseSnapshot = optionalRecord(run.snapshot);
  if (!Object.keys(baseSnapshot).length) return null;

  const resolved = resolveSavedCaseDomain(run, caseId, options);
  const effectiveRun = resolved.effectiveRun || run;
  const snapshot = optionalRecord(effectiveRun.snapshot);
  const definition = optionalRecord(
    snapshot.study_definition || snapshot.definition,
  ) as Partial<StudyDefinition>;
  const method = optionalRecord(effectiveRun.method || definition.method);
  const pluginId = text(method.plugin_id);
  const fixedManifest = Object.values(
    optionalRecord(snapshot.method_manifests || snapshot.method_cards),
  )
    .map(optionalRecord)
    .find((entry) => text(entry.id) === pluginId);
  const catalogEntry = catalog.find(
    (entry) => text(optionalRecord(entry.method).plugin_id) === pluginId,
  );
  const methodName =
    text(fixedManifest?.name) ||
    text(catalogEntry?.name) ||
    (pluginId ? displayName(pluginId) : "");
  const methodVersion = text(method.version);

  const cases = Array.isArray(snapshot.cases)
    ? (snapshot.cases as unknown[]).map(optionalRecord)
    : [];
  const resolvedCaseId = resolved.resolvedCaseId;
  const caseInputDigest = resolved.caseInputDigest;
  const domain = resolved.domain;
  const inputStatus: RunSnapshotInputStatus =
    resolved.status === "ready"
      ? "ready"
      : resolved.status === "loading"
        ? "loading"
        : "unavailable";

  const items: RunSnapshotItem[] = [];
  if (domain) {
    const cableLabels = (domain.cable_types || [])
      .map((cable) => text(cable.label))
      .filter(Boolean);
    if (cableLabels.length) {
      items.push({ label: "型号", value: cableLabels.join("、") });
    }
    const firstSection = (domain.sections || [])[0];
    if (firstSection) {
      const placements = Array.isArray(firstSection.placements)
        ? firstSection.placements.length
        : 0;
      const sectionName = text(firstSection.label) || "敷设截面";
      items.push({
        label: "敷设",
        value: placements > 0 ? `${sectionName}（${placements} 根）` : sectionName,
      });
      const medium = optionalRecord(firstSection.medium);
      const ambientRaw =
        firstSection.kind === "ground"
          ? numeric(medium.surface_temperature)
          : numeric(medium.air_temperature);
      const ambientText = formatSnapshotQuantity(
        "ambient_temperature",
        ambientRaw,
        "K",
      );
      if (ambientText) {
        items.push({
          label: firstSection.kind === "ground" ? "地表温度" : "空气温度",
          value: ambientText,
        });
      }
      const mediumMaterialId = text(medium.material);
      if (mediumMaterialId) {
        const material = (domain.materials || []).find(
          (item) => item.id === mediumMaterialId,
        );
        const rhoText = formatSnapshotQuantity(
          "thermal_resistivity",
          numeric(material?.thermal_resistivity),
          "K·m/W",
        );
        if (rhoText) {
          items.push({ label: "介质热阻率", value: rhoText });
        }
      }
    }
    const firstLoad = (domain.load_cases || [])[0];
    if (firstLoad && firstLoad.currents) {
      const currentParts = Object.entries(firstLoad.currents)
        .map(([circuitId, rawCurrent]) => {
          const currentText = formatSnapshotQuantity(
            "current",
            numeric(rawCurrent),
            "A",
          );
          if (!currentText) return "";
          const label = entityLabel(domain, circuitId);
          return label && label !== circuitId
            ? `${label}：${currentText}`
            : currentText;
        })
        .filter(Boolean);
      if (currentParts.length) {
        items.push({ label: "保存负荷", value: currentParts.join(" / ") });
      }
    }
  }

  const resolvedCaseLabel =
    options.caseLabel ??
    (cases.length > 1 && resolvedCaseId
      ? savedCaseLabel(effectiveRun, resolvedCaseId)
      : "");

  return {
    runId: text(run.id),
    caseId: resolvedCaseId,
    caseLabel: resolvedCaseLabel,
    sequence,
    createdText: text(run.created) ? formatDateTime(text(run.created)) : "",
    methodName,
    methodVersion,
    items,
    inputDigest: text(run.input_digest),
    caseInputDigest,
    inputStatus,
  };
}

/** 研究工作台单一“当前查看运行”推导：顶栏、结果区、报告、重算、Agent 侧栏共用。 */
export function resolveStudyActiveRun({
  study,
  runs,
  module,
  requestedRunId = "",
  requestedCaseId = "",
  inputModules = DEFAULT_INPUT_MODULES,
  catalog = [],
  snapshotOptions,
}: {
  study: StudyRow;
  runs: readonly Record<string, unknown>[];
  module: string;
  requestedRunId?: string;
  requestedCaseId?: string;
  inputModules?: ReadonlySet<string>;
  catalog?: readonly Record<string, unknown>[];
  snapshotOptions?: ExtractSnapshotOptions;
}): StudyActiveRun {
  const calculatedModule = rootModule(study.definition);
  const isInputOrReport = inputModules.has(module) || module === "report";
  const analysisModule = isInputOrReport ? calculatedModule : module;
  const configuredModule = study.definition.modules?.[module] ? module : "";

  const moduleRuns = runs.filter(
    (item) =>
      text(optionalRecord(item.snapshot).module) === configuredModule &&
      (!!configuredModule || module === calculatedModule),
  );
  const defaultPool = isInputOrReport ? runs : moduleRuns;
  const latestPoolRun = defaultPool.at(-1);
  const run = requestedRunId
    ? runs.find((item) => text(item.id) === requestedRunId)
    : latestPoolRun;
  const runId = text(run?.id);

  const sequence = run
    ? numeric(run.study_ordinal) ?? numeric(run.sequence)
    : null;
  const runSequence = run
    ? numeric(run.global_sequence) ?? numeric(run.sequence)
    : null;

  const overallLatestRaw = optionalRecord(study.raw.latest_run);
  const studyLatestRun = text(overallLatestRaw.id) ? overallLatestRaw : undefined;
  const studyLatestModule = studyLatestRun
    ? text(optionalRecord(studyLatestRun.snapshot).module) || calculatedModule
    : "";

  const latestModuleIds = optionalRecord(study.raw.latest_module_run_ids);
  const expectedLatestRunId = isInputOrReport
    ? text(studyLatestRun?.id) || text(latestPoolRun?.id)
    : configuredModule
      ? text(latestModuleIds[configuredModule]) ||
        (text(optionalRecord(studyLatestRun?.snapshot).module) ===
        configuredModule
          ? text(studyLatestRun?.id)
          : "") ||
        text(latestPoolRun?.id)
      : module === calculatedModule
        ? text(latestModuleIds[""]) ||
          (text(optionalRecord(studyLatestRun?.snapshot).module) === ""
            ? text(studyLatestRun?.id)
            : "") ||
          text(latestPoolRun?.id)
        : text(latestPoolRun?.id);

  const latestSequence = Math.max(
    numeric(latestPoolRun?.global_sequence) ??
      numeric(latestPoolRun?.sequence) ?? 0,
    studyLatestRun &&
      (isInputOrReport || studyLatestModule === analysisModule)
      ? (numeric(studyLatestRun.sequence) ?? 0)
      : 0,
  );

  const isOlderThanLatest =
    !!run &&
    (expectedLatestRunId
      ? runId !== expectedLatestRunId
      : runSequence !== null && latestSequence > runSequence);
  const isStaleRun =
    !!run && (run.freshness === "historical" || isVersionStale(run));
  const isHistorical = !!run && (isOlderThanLatest || isStaleRun);
  const viewingHistorical =
    !!run && (isOlderThanLatest || (!!requestedRunId && isStaleRun));
  const historicalBannerLabel =
    sequence !== null
      ? `正在查看第 ${sequence} 次运行（历史）`
      : "正在查看历史运行";
  const canReturnToLatest = viewingHistorical;

  const studyLatestInOtherModule =
    !run &&
    !!studyLatestRun &&
    !!studyLatestModule &&
    studyLatestModule !== analysisModule;

  const caseId = resolveValidatedCaseId(run, requestedCaseId);
  const snapshotSummary = isHistorical
    ? extractRunSnapshotSummary(run, sequence, caseId, catalog, snapshotOptions)
    : null;

  return {
    module,
    analysisModule,
    configuredModule,
    run,
    runId,
    sequence,
    caseId,
    isOlderThanLatest,
    isStaleRun,
    isHistorical,
    viewingHistorical,
    historicalBannerLabel,
    canReturnToLatest,
    studyLatestRun,
    studyLatestModule,
    studyLatestInOtherModule,
    snapshotSummary,
  };
}

export function formatAgentActiveContext({
  studyTitle,
  moduleLabel,
  activeRun,
  caseLabel,
}: {
  studyTitle: string;
  moduleLabel: string;
  activeRun: Pick<
    StudyActiveRun,
    "runId" | "sequence" | "caseId" | "isHistorical"
  >;
  caseLabel?: string;
}): { summary: string; contextLabel: string } {
  const runPart = activeRun.runId
    ? activeRun.sequence !== null
      ? `第 ${activeRun.sequence} 次运行${activeRun.isHistorical ? "（历史）" : "（当前）"}`
      : activeRun.isHistorical
        ? "历史运行"
        : "当前运行"
    : "未运行";
  const casePart = caseLabel || (activeRun.caseId ? "当前工况" : "");
  const summary = [moduleLabel, runPart, casePart].filter(Boolean).join(" · ");
  const contextLabel = [studyTitle, summary].filter(Boolean).join(" · ");
  return { summary, contextLabel };
}
