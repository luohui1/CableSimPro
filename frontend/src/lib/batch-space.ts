import { numeric, optionalRecord, text } from "@/api/client";
import { displayName } from "@/lib/display-names";
import { engineeringQuantity } from "@/lib/format";
import { STATUS_WORDS } from "@/lib/status-vocabulary";
import type { RunSnapshotSummary } from "@/lib/study-active-run";

export const BATCH_AXIS_MIN_LEVELS = 2;
export const BATCH_AXIS_MAX_LEVELS = 10000;

export type BatchAxisCountInput = {
  choices?: readonly unknown[] | null;
  levels?: number | string | null;
};

const batchStatusLabels: Record<string, string> = {
  preparing: "准备中",
  submitted: "已提交",
  completed: "已完成",
  pending: "待运行",
  nonconverged: "未收敛",
  interrupted: "已中断",
  disconnected: "连接中断",
  environment_missing: "环境缺失",
  timed_out: "超时",
  crashed: "进程退出",
  submission_unknown: "提交待核对",
  ...STATUS_WORDS,
};

function samplingLabel(sampling: string): string {
  if (sampling === "grid") return "网格";
  if (sampling === "latin_hypercube") return "拉丁超立方";
  if (sampling === "random") return "随机";
  return sampling || "未输出";
}

/**
 * 单个采样轴在网格采样下的有效点数：
 * - 离散轴（声明了 `choices` 数组）：取有效选项数（>= 1），空数组返回 `null`；
 * - 连续轴：仅当 `levels` 为 `[2, 10000]` 范围内的整数时返回该值，未完成或非法返回 `null`。
 */
export function batchAxisSampleCount(axis: BatchAxisCountInput): number | null {
  if (Array.isArray(axis.choices)) {
    return axis.choices.length > 0 ? axis.choices.length : null;
  }
  const raw = axis.levels;
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isInteger(parsed) &&
      parsed >= BATCH_AXIS_MIN_LEVELS &&
      parsed <= BATCH_AXIS_MAX_LEVELS
      ? parsed
      : null;
  }
  return Number.isInteger(raw) &&
    raw >= BATCH_AXIS_MIN_LEVELS &&
    raw <= BATCH_AXIS_MAX_LEVELS
    ? raw
    : null;
}

/**
 * 网格采样总样本数：无轴或任一轴未完成时 `total` 返回 `null`，不输出兜底总数。
 */
export function batchGridSampleCounts(axes: readonly BatchAxisCountInput[]): {
  perAxis: (number | null)[];
  total: number | null;
} {
  if (!axes.length) return { perAxis: [], total: null };
  const perAxis = axes.map(batchAxisSampleCount);
  if (perAxis.some((count) => count === null)) {
    return { perAxis, total: null };
  }
  const total = perAxis.reduce<number>((count, value) => count * (value as number), 1);
  return { perAxis, total: Number.isSafeInteger(total) ? total : null };
}

/**
 * 配置编辑页（tab = "space"）使用的当前可编辑批量配置摘要。
 */
export function createBatchConfigurationSummary(
  data: Record<string, unknown> | undefined,
  run: Record<string, unknown> | undefined,
  sequence: number | null,
  isLoading: boolean,
  hasError: boolean,
): RunSnapshotSummary {
  const configuration = optionalRecord(data?.configuration);
  const definition = optionalRecord(configuration.definition);
  const space = optionalRecord(definition.parameter_space);
  const axes = Array.isArray(space.axes) ? space.axes.map(optionalRecord) : [];
  const sourceModule = text(definition.source_module);
  const moduleTitle = (Array.isArray(data?.source_modules) ? data.source_modules : [])
    .map(optionalRecord)
    .find((item) => text(item.id) === sourceModule);
  const saved = Object.keys(configuration).length > 0;
  const sampling = text(space.sampling);
  const savedCount = numeric(space.sample_count);
  const gridCount =
    sampling === "grid"
      ? batchGridSampleCounts(
          axes.map((axis) => ({
            choices: Array.isArray(axis.choices) ? axis.choices : undefined,
            levels: numeric(axis.levels),
          })),
        ).total
      : null;
  const sampleCount = sampling === "grid" ? (gridCount ?? savedCount) : savedCount;
  const sampleSummary =
    sampleCount !== null
      ? `N = ${sampleCount} 个独立样本${sampling ? `（${samplingLabel(sampling)}）` : ""}`
      : saved
        ? "未输出"
        : "待补齐采样参数 · 未保存";
  const baseCase = optionalRecord(data?.base_case);
  const fields = (Array.isArray(data?.fields) ? data.fields : [])
    .map(optionalRecord)
    .filter((field) => text(field.label) && field.value !== null && field.value !== undefined)
    .slice(0, 5)
    .map((field) => ({
      label: text(field.label),
      value: `${String(field.value)}${text(field.unit) ? ` ${text(field.unit)}` : ""}`,
    }));
  const method = optionalRecord(data?.method);
  const items = data
    ? [
        {
          label: "配置状态",
          value: saved
            ? `第 ${numeric(configuration.revision) ?? "—"} 版 · 当前已保存`
            : "默认参数 · 尚未保存",
        },
        { label: "采样规模", value: sampleSummary },
        {
          label: "基准模块",
          value: text(moduleTitle?.title) || displayName(sourceModule) || sourceModule || "未选择",
        },
        { label: "基准工况", value: text(baseCase.case_id) || "当前基准输入" },
        ...fields,
      ]
    : [];
  return {
    runId: text(run?.id),
    caseId: text(baseCase.case_id),
    caseLabel: "当前可编辑配置",
    sequence,
    createdText: "",
    methodName: text(method.name) || text(method.plugin_id),
    methodVersion: text(method.version),
    items,
    inputDigest: text(data?.lock_digest),
    caseInputDigest: "",
    inputStatus: isLoading ? "loading" : hasError ? "unavailable" : "ready",
  };
}

/**
 * 批量历史数据集结果页使用的固定快照摘要：严格读取所选数据集本身的
 * `source`、`configuration_revision`、`parameter_space`、`method`、`execution`，
 * 不读取研究当前可变的 `batch-configuration`。
 */
export function createBatchDatasetSnapshotSummary(
  dataset: Record<string, unknown> | undefined,
  historyRow: Record<string, unknown> | undefined,
  isLoading: boolean,
  hasError: boolean,
): RunSnapshotSummary | null {
  const datasetId = text(dataset?.id) || text(historyRow?.id);
  if (!datasetId && !isLoading && !hasError) return null;

  const source = optionalRecord(dataset?.source);
  const space = optionalRecord(dataset?.parameter_space);
  const method = optionalRecord(dataset?.method);
  const execution = optionalRecord(dataset?.execution);
  const axes = Array.isArray(space.axes) ? space.axes.map(optionalRecord) : [];

  const created = text(dataset?.created) || text(historyRow?.created);
  const statusKey = text(dataset?.status) || text(historyRow?.status);
  const statusText = batchStatusLabels[statusKey] || statusKey;
  const configRevision =
    numeric(dataset?.configuration_revision) ?? numeric(historyRow?.configuration_revision);
  const wsRev = numeric(source.workspace_revision);
  const studyRev = numeric(source.study_revision);
  const sampling = text(space.sampling);
  const sampleCount = numeric(dataset?.sample_count) ?? numeric(space.sample_count);
  const validCount = numeric(dataset?.valid_count);
  const seed = numeric(space.seed);
  const spaceSource = text(space.source);
  const backend = text(execution.backend);
  const historical = dataset?.historical === true;

  const axisItems = axes.slice(0, 5).map((axis, index) => {
    const label = text(axis.label) || text(axis.name) || `变化轴 ${index + 1}`;
    if (Array.isArray(axis.choices)) {
      const count = batchAxisSampleCount({ choices: axis.choices });
      return {
        label,
        value: count !== null ? `离散 · ${count} 个选项` : "离散 · 未输出",
      };
    }
    const min = numeric(axis.minimum);
    const max = numeric(axis.maximum);
    const unit = text(axis.unit);
    const levels = batchAxisSampleCount({ levels: numeric(axis.levels) });
    if (min !== null && max !== null) {
      const minText = engineeringQuantity(text(axis.name), min, unit).text;
      const maxText = engineeringQuantity(text(axis.name), max, unit).text;
      return {
        label,
        value: `${minText} – ${maxText}${levels !== null ? `（${levels} 点）` : ""}`,
      };
    }
    return {
      label,
      value: levels !== null ? `${levels} 点` : "未输出",
    };
  });

  const items = dataset
    ? [
        {
          label: "数据集状态",
          value: [statusText || "未输出", historical ? "基准已变更" : ""]
            .filter(Boolean)
            .join(" · "),
        },
        {
          label: "配置修订",
          value: configRevision !== null ? `第 ${configRevision} 版（固定）` : "未输出",
        },
        {
          label: "固定来源",
          value:
            wsRev !== null || studyRev !== null
              ? `工程 v${wsRev ?? "—"} · 研究 v${studyRev ?? "—"}`
              : "未输出",
        },
        {
          label: "采样方式",
          value: sampling ? samplingLabel(sampling) : "未输出",
        },
        {
          label: "采样规模",
          value:
            sampleCount !== null
              ? `N = ${sampleCount} 个独立样本${validCount !== null ? `（有效 ${validCount}）` : ""}`
              : "未输出",
        },
        ...(seed !== null ? [{ label: "随机种子", value: String(seed) }] : []),
        ...(spaceSource ? [{ label: "空间出处", value: spaceSource }] : []),
        ...(backend ? [{ label: "执行后端", value: backend === "slurm" ? "超算 Slurm" : backend }] : []),
        ...axisItems,
      ]
    : [];

  return {
    runId: datasetId,
    caseId: "",
    caseLabel: historical
      ? `固定数据集快照${created ? ` · ${created}` : ""}`
      : `所选数据集${created ? ` · ${created}` : ""}`,
    sequence: null,
    createdText: created,
    methodName: text(method.name) || text(method.plugin_id),
    methodVersion: text(method.version),
    items,
    inputDigest: text(dataset?.plan_sha256),
    caseInputDigest: "",
    inputStatus: isLoading ? "loading" : hasError ? "unavailable" : "ready",
  };
}
