import { Icon } from "./icon";
import { TraceDisclosure } from "./trace-disclosure";
import { Button } from "./ui/button";
import { FieldDescription } from "./ui/field";
import { Tooltip } from "./ui/tooltip";
import type { RunSnapshotSummary } from "@/lib/study-active-run";
import type { StudyFlowStep } from "@/lib/study-flow-steps";
import "./study-flow-bar.css";

export function StudyFlowBar({
  steps,
  mode = "result",
  onModeChange,
  reportDisabledReason,
  onSelectStep,
  onFocusMissing,
}: {
  steps: readonly StudyFlowStep[];
  mode?: "input" | "result" | "report";
  onModeChange?: (mode: "input" | "result" | "report") => void;
  reportDisabledReason?: string;
  onSelectStep: (step: StudyFlowStep) => void;
  onFocusMissing?: (path: string, calculationModule?: string) => void;
}) {
  const missingSteps = steps.filter((step) => step.missingCount > 0);
  const totalMissing = missingSteps.reduce(
    (sum, step) => sum + step.missingCount,
    0,
  );
  const firstMissingStep = missingSteps.find((step) => step.firstMissingPath);
  const firstMissingPath = firstMissingStep?.firstMissingPath;
  const firstMissingModule = firstMissingStep?.firstMissingModule;

  return (
    <nav className="study-flow-bar" aria-label="研究流程步骤" data-mode={mode}>
      <div
        className="study-flow-mode-switch"
        role="group"
        data-slot="toggle-group"
        aria-label="研究工作模式"
      >
        <Button
          type="button"
          size="compact"
          variant="ghost"
          className="study-flow-mode-btn"
          aria-pressed={mode === "input"}
          data-active={mode === "input" || undefined}
          onClick={() => onModeChange?.("input")}
        >
          <span>输入建模</span>
        </Button>
        <Button
          type="button"
          size="compact"
          variant="ghost"
          className="study-flow-mode-btn"
          aria-pressed={mode === "result"}
          data-active={mode === "result" || undefined}
          onClick={() => onModeChange?.("result")}
        >
          <span>计算结果</span>
        </Button>
        <Button
          type="button"
          size="compact"
          variant="ghost"
          className="study-flow-mode-btn"
          aria-pressed={mode === "report"}
          data-active={mode === "report" || undefined}
          disabled={!!reportDisabledReason}
          title={reportDisabledReason}
          onClick={() => onModeChange?.("report")}
        >
          <span>正式计算书</span>
        </Button>
      </div>
      <ol className="study-flow-list">
        {steps.map((step, index) => {
          const detail =
            step.issues.length > 0
              ? step.issues
                  .slice(0, 3)
                  .map((issue) => issue.message)
                  .join("；")
              : `${step.label}：${step.statusText}`;
          return (
            <li key={step.id} className="study-flow-item">
              <Button
                type="button"
                size="compact"
                variant="ghost"
                className="study-flow-step"
                data-step={step.id}
                data-active={step.active || undefined}
                data-missing={step.missingCount > 0 || undefined}
                aria-current={step.active ? "step" : undefined}
                title={detail}
                onClick={() => onSelectStep(step)}
              >
                <span
                  className={`status-dot is-${step.dot}`}
                  aria-hidden="true"
                />
                <span className="study-flow-step-label">{step.label}</span>
                <span className="study-flow-step-meta">
                  {step.missingCount > 0
                    ? `缺 ${step.missingCount} 项`
                    : step.statusText}
                </span>
              </Button>
              {index < steps.length - 1 && (
                <Icon
                  name="action/chevron-right"
                  className="study-flow-arrow"
                />
              )}
            </li>
          );
        })}
      </ol>
      {totalMissing > 0 && firstMissingPath && onFocusMissing && (
        <div className="study-flow-aside">
          <Button
            size="compact"
            variant="outline"
            onClick={() => onFocusMissing(firstMissingPath, firstMissingModule)}
          >
            <Icon name="action/locate" />
            前往填写（缺 {totalMissing} 项）
          </Button>
        </div>
      )}
    </nav>
  );
}

export function RunSnapshotSummaryCard({
  summary,
  onReturnToLatest,
}: {
  summary: RunSnapshotSummary;
  onReturnToLatest?: () => void;
}) {
  return (
    <section className="study-snapshot-card" aria-label="历史运行输入快照">
      <div className="study-snapshot-head">
        <span className="status-dot is-running" aria-hidden="true" />
        <strong>
          {summary.sequence !== null
            ? `第 ${summary.sequence} 次运行输入快照`
            : "该运行当时的输入快照"}
          {summary.caseLabel ? ` · ${summary.caseLabel}` : ""}
        </strong>
        {summary.createdText && (
          <span className="study-snapshot-meta">{summary.createdText}</span>
        )}
        {summary.methodName && (
          <span className="study-snapshot-meta">
            {summary.methodName}
            {summary.methodVersion ? ` · ${summary.methodVersion}` : ""}
          </span>
        )}
        <span className="spacer" />
        {onReturnToLatest && (
          <Button size="compact" variant="outline" onClick={onReturnToLatest}>
            回到最新
          </Button>
        )}
      </div>
      {summary.inputStatus === "loading" ? (
        <span className="study-snapshot-meta" role="status">
          正在读取该工况保存输入…
        </span>
      ) : summary.inputStatus === "unavailable" ? (
        <span className="study-snapshot-meta" role="status">
          该工况输入未取得
        </span>
      ) : summary.items.length > 0 ? (
        <dl className="study-snapshot-grid">
          {summary.items.map((item) => (
            <div key={item.label}>
              <dt>{item.label}</dt>
              <dd>{item.value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <span className="study-snapshot-meta">
          该次运行输入快照已固定封存，可在运行记录核对完整快照。
        </span>
      )}
      {summary.inputDigest && (
        <TraceDisclosure
          rows={[{ label: "输入校验码", value: summary.inputDigest, mono: true }]}
        />
      )}
    </section>
  );
}

export function StudyNextSteps({
  reportDisabledReason,
  onReport,
  onSweep,
  onCompare,
}: {
  reportDisabledReason?: string;
  onReport: () => void;
  onSweep?: () => void;
  onCompare?: () => void;
}) {
  const reportBtn = (
    <Button
      size="compact"
      variant="outline"
      disabled={!!reportDisabledReason}
      onClick={onReport}
    >
      <Icon name="result/report" />
      出计算书
    </Button>
  );
  return (
    <nav className="study-next-steps" aria-label="下一步操作">
      <span className="study-next-label">下一步</span>
      <div className="study-next-actions">
        {reportDisabledReason ? (
          <Tooltip content={reportDisabledReason}>
            <span className="command-disabled">{reportBtn}</span>
          </Tooltip>
        ) : (
          reportBtn
        )}
        {onSweep && (
          <Button size="compact" variant="outline" onClick={onSweep}>
            <Icon name="calc/sweep" />
            参数扫描
          </Button>
        )}
        {onCompare && (
          <Button size="compact" variant="outline" onClick={onCompare}>
            <Icon name="module/method-compare" />
            对比运行
          </Button>
        )}
      </div>
    </nav>
  );
}

export function StudyStartGuide({
  title = "尚无载流量运行",
  guideEnabled,
  steps,
  onInspectSection,
  onInspectConditions,
  onInspectMethod,
  onDismissGuide,
}: {
  title?: string;
  guideEnabled: boolean;
  steps: readonly StudyFlowStep[];
  onInspectSection: () => void;
  onInspectConditions: () => void;
  onInspectMethod: () => void;
  onDismissGuide: () => void;
}) {
  if (!guideEnabled) {
    return (
      <div className="state-view state-empty" role="status">
        <h2>{title}</h2>
        <FieldDescription>核对输入后点击顶栏“预检并运行”。</FieldDescription>
      </div>
    );
  }
  const byId = new Map(steps.map((step) => [step.id, step]));
  const modelMissing =
    (byId.get("cable")?.missingCount || 0) +
    (byId.get("section")?.missingCount || 0);
  const condMissing = byId.get("conditions")?.missingCount || 0;
  const calcMissing = byId.get("calculation")?.missingCount || 0;
  const modelReady =
    byId.get("cable")?.dot === "ok" && byId.get("section")?.dot === "ok";
  const condReady = byId.get("conditions")?.dot === "ok";

  return (
    <section className="study-start-guide" aria-label="开始研究引导">
      <div className="study-start-head">
        <h2>{title}</h2>
        <Button size="compact" variant="ghost" onClick={onDismissGuide}>
          关闭引导
        </Button>
      </div>
      <ol className="study-start-steps">
        <li className="study-start-step">
          <div className="study-start-step-copy">
            <span className="study-start-step-title">
              <span
                className={`status-dot is-${modelMissing > 0 ? "error" : modelReady ? "ok" : "off"}`}
                aria-hidden="true"
              />
              核对型号与敷设
            </span>
            <p className="study-start-step-desc">
              {modelMissing > 0
                ? `待补齐 ${modelMissing} 项电缆或截面几何参数。`
                : "确认电缆分层尺寸、埋深与回路排布。"}
            </p>
          </div>
          <Button
            size="compact"
            variant="outline"
            className="study-start-step-action"
            onClick={onInspectSection}
          >
            查看敷设截面
          </Button>
        </li>
        <li className="study-start-step">
          <div className="study-start-step-copy">
            <span className="study-start-step-title">
              <span
                className={`status-dot is-${condMissing > 0 ? "error" : condReady ? "ok" : "off"}`}
                aria-hidden="true"
              />
              确认环境与负荷工况
            </span>
            <p className="study-start-step-desc">
              {condMissing > 0
                ? `待补齐 ${condMissing} 项环境或负荷条件。`
                : "核对介质热阻率、环境温度与回路电流。"}
            </p>
          </div>
          <Button
            size="compact"
            variant="outline"
            className="study-start-step-action"
            onClick={onInspectConditions}
          >
            填写工况
          </Button>
        </li>
        <li className="study-start-step">
          <div className="study-start-step-copy">
            <span className="study-start-step-title">
              <span
                className={`status-dot is-${calcMissing > 0 ? "error" : "running"}`}
                aria-hidden="true"
              />
              预检并计算交付
            </span>
            <p className="study-start-step-desc">
              {calcMissing > 0
                ? `方法参数缺 ${calcMissing} 项，补齐后可预检运行。`
                : "核对方法参数后点击命令栏“预检并运行”，完成后出计算书。"}
            </p>
          </div>
          <Button
            size="compact"
            variant="outline"
            className="study-start-step-action"
            onClick={onInspectMethod}
          >
            核对方法参数
          </Button>
        </li>
      </ol>
    </section>
  );
}
