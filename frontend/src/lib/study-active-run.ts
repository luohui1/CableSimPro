import { numeric, optionalRecord, text } from "@/api/client";
import type { StudyDefinition, StudyRow } from "@/api/research";
import { displayName } from "@/lib/display-names";
import { entityLabel, savedDomain, type DomainDocument } from "@/lib/domain-fields";
import { engineeringQuantity, formatDateTime } from "@/lib/format";
import { rootModule } from "@/lib/study-config";
import { isVersionStale } from "@/lib/version-status";

export type RunSnapshotItem = {
  label: string;
  value: string;
};

export type RunSnapshotSummary = {
  runId: string;
  sequence: number | null;
  createdText: string;
  methodName: string;
  methodVersion: string;
  items: RunSnapshotItem[];
  inputDigest: string;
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

/** 仅从保存运行的固定 snapshot 提取摘要，绝不读取当前编辑态或编造缺失值。 */
export function extractRunSnapshotSummary(
  run: Record<string, unknown> | undefined,
  sequence: number | null,
  caseId = "",
  catalog: readonly Record<string, unknown>[] = [],
): RunSnapshotSummary | null {
  if (!run) return null;
  const snapshot = optionalRecord(run.snapshot);
  if (!Object.keys(snapshot).length) return null;
  const definition = optionalRecord(
    snapshot.study_definition || snapshot.definition,
  ) as Partial<StudyDefinition>;
  const method = optionalRecord(run.method || definition.method);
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
  const matchedCase =
    (caseId ? cases.find((row) => text(row.case_id) === caseId) : undefined) ||
    cases[0];
  const caseDomain = optionalRecord(matchedCase?.input);
  const domain: DomainDocument | undefined =
    caseDomain.schema_version === "cablesim.domain/1"
      ? (caseDomain as DomainDocument)
      : savedDomain(run);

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

  return {
    runId: text(run.id),
    sequence,
    createdText: text(run.created) ? formatDateTime(text(run.created)) : "",
    methodName,
    methodVersion,
    items,
    inputDigest: text(run.input_digest),
  };
}

function resolveDefaultCaseId(
  run: Record<string, unknown> | undefined,
  requestedCaseId?: string,
): string {
  if (!run) return "";
  if (requestedCaseId) return requestedCaseId;
  const outputCases = Array.isArray(optionalRecord(run.output).cases)
    ? (optionalRecord(run.output).cases as unknown[]).map(optionalRecord)
    : [];
  const succeeded = outputCases.find((item) => item.status === "succeeded");
  if (succeeded && text(succeeded.case_id)) return text(succeeded.case_id);
  if (outputCases[0] && text(outputCases[0].case_id))
    return text(outputCases[0].case_id);
  const snapshotCases = Array.isArray(optionalRecord(run.snapshot).cases)
    ? (optionalRecord(run.snapshot).cases as unknown[]).map(optionalRecord)
    : [];
  return text(snapshotCases[0]?.case_id);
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
}: {
  study: StudyRow;
  runs: readonly Record<string, unknown>[];
  module: string;
  requestedRunId?: string;
  requestedCaseId?: string;
  inputModules?: ReadonlySet<string>;
  catalog?: readonly Record<string, unknown>[];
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
    ? (numeric(run.sequence) ??
      (() => {
        const idx = runs.findIndex((item) => text(item.id) === runId);
        return idx >= 0 ? idx + 1 : null;
      })())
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
    numeric(latestPoolRun?.sequence) ?? 0,
    studyLatestRun &&
      (isInputOrReport || studyLatestModule === analysisModule)
      ? (numeric(studyLatestRun.sequence) ?? 0)
      : 0,
  );

  const isOlderThanLatest =
    !!run &&
    ((!!expectedLatestRunId && runId !== expectedLatestRunId) ||
      (sequence !== null && latestSequence > sequence));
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

  const caseId = resolveDefaultCaseId(run, requestedCaseId);
  const snapshotSummary = isHistorical
    ? extractRunSnapshotSummary(run, sequence, caseId, catalog)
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
