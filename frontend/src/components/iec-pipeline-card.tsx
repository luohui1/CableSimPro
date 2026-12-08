import { text } from "@/api/client";
import { formatNumber, formatValueWithUnit } from "@/lib/format";
import { iecRunBasis } from "@/lib/iec-run-basis";
import { resultBreakdownSourceLabel } from "@/lib/result-breakdowns";
import { extractIec60287CalculationSteps, type Iec60287CalculationSteps } from "@/lib/iec-formula";
import type { DerivedStudyConclusion } from "@/lib/study-conclusion";
import { savedEntityLabel } from "./study-run-label";
import { IecAmpacityFormula } from "./iec-ampacity-formula";
import { Badge } from "./ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card";

const BAR_W = 480;

export function resolveIecPipelineSteps(
  caseRow: Record<string, unknown>,
  snapshot: Record<string, unknown>,
  expectedCurrent: number | null,
): Iec60287CalculationSteps | null {
  const values = extractIec60287CalculationSteps(caseRow, snapshot);
  if (!values) return null;
  if (
    expectedCurrent !== null &&
    values.ampacityA !== null &&
    Math.abs(values.ampacityA - expectedCurrent) >
      Math.max(0.15, 1e-3 * Math.abs(expectedCurrent))
  ) {
    return null;
  }
  return values;
}

function formatStepTerm(value: number | null, precision: number, unit: string): string {
  if (value === null) return "未输出";
  return formatValueWithUnit(formatNumber(value, precision), unit);
}

export function IecPipelineCard({
  caseRow,
  snapshot,
  expectedCurrent,
  run,
  breakdowns,
}: {
  caseRow: Record<string, unknown>;
  snapshot: Record<string, unknown>;
  expectedCurrent: number | null;
  run?: Record<string, unknown>;
  breakdowns?: DerivedStudyConclusion["breakdowns"];
}) {
  const values = resolveIecPipelineSteps(caseRow, snapshot, expectedCurrent);
  if (!values) return null;

  const runBasis = iecRunBasis(caseRow);
  const caseId = text(caseRow.case_id);
  const thermal = breakdowns?.thermal;
  const losses = breakdowns?.losses;

  const thermalEntity =
    thermal?.available && run
      ? savedEntityLabel(run, caseId, thermal.entity) || thermal.entity
      : thermal?.available
        ? thermal.entity
        : "";
  const thermalTotalValue = thermal?.available
    ? thermal.complete
      ? thermal.total
      : thermal.subtotal
    : 0;
  const thermalTotalLabel = thermal?.available
    ? `${thermal.totalLabel} ${formatNumber(thermalTotalValue, 3)} K·m/W`
    : "";

  const lossEntity =
    losses?.available && run
      ? savedEntityLabel(run, caseId, losses.entity) || losses.entity
      : losses?.available
        ? losses.entity
        : "";
  const lossTotalValue = losses?.available
    ? losses.complete
      ? losses.total
      : losses.subtotal
    : 0;
  const lossTotalLabel = losses?.available
    ? `${losses.totalLabel} ${formatNumber(lossTotalValue, 2)} W/m`
    : "";

  const topSteps = [
    {
      index: 1,
      title: "允许温升 Δθ",
      equation: "Δθ = θmax − θamb",
      terms: [
        ["θmax", formatStepTerm(values.maxTemperatureC, 1, "°C")],
        ["θamb", formatStepTerm(values.ambientTemperatureC, 1, "°C")],
        ["Δθ", formatStepTerm(values.temperatureHeadroomK, 2, "K")],
      ] as [string, string][],
      source: values.ambientTemperatureSource || undefined,
    },
    {
      index: 2,
      title: "损耗与无量纲因数",
      equation: "R(θ), Wd, λ1, λ2",
      terms: [
        ["R(θ)", formatStepTerm(values.resistanceOhmM, 6, "Ω/m")],
        ["Wd", formatStepTerm(values.dielectricLossWm, 3, "W/m")],
        ["λ1", formatStepTerm(values.lambda1, 4, "1")],
        ["λ2", formatStepTerm(values.lambda2, 4, "1")],
      ] as [string, string][],
    },
    {
      index: 3,
      title: "热阻 T1–T4",
      equation: "T1、T2、T3、T4",
      terms: [
        ["T1", formatStepTerm(values.t1, 3, "K·m/W")],
        ["T2", formatStepTerm(values.t2, 3, "K·m/W")],
        ["T3", formatStepTerm(values.t3, 3, "K·m/W")],
        ["T4", formatStepTerm(values.t4, 3, "K·m/W")],
      ] as [string, string][],
    },
  ];

  return (
    <Card className="iec-calculation-process iec-pipeline-card" aria-label="IEC 60287 计算过程">
      <CardHeader className="iec-pipeline-header">
        <div className="iec-pipeline-title-row">
          <CardTitle>IEC 60287 载流量计算链</CardTitle>
          <div className="iec-pipeline-basis" aria-label="运行依据">
            {runBasis.label.split(" · ").map((label) => (
              <Badge key={label} variant="outline">{label}</Badge>
            ))}
            {runBasis.referenceOnly && <Badge variant="warning">仅供参考</Badge>}
          </div>
        </div>
        <CardDescription>
          分项均读取当前所选保存工况输出；θamb 仅取保存输入快照，不从温差反推，不补算未输出分量。
        </CardDescription>
      </CardHeader>
      <CardContent className="iec-calculation-process-content">
        <ol className="iec-calculation-steps iec-pipeline-steps">
          {topSteps.map((step) => (
            <li key={step.title} className="iec-calculation-step">
              <div className="iec-calculation-step-heading">
                <span className="iec-calculation-step-number">{step.index}</span>
                <strong>{step.title}</strong>
              </div>
              <div className="iec-calculation-step-equation">{step.equation}</div>
              <dl>
                {step.terms.map(([label, val]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd className={val === "未输出" ? "is-muted" : undefined}>{val}</dd>
                  </div>
                ))}
              </dl>
              {step.source && (
                <div className="iec-pipeline-step-foot">
                  <Badge variant="outline" className="iec-calculation-step-source">
                    {step.source}
                  </Badge>
                </div>
              )}
              {step.index === 2 && losses?.available && (
                <div className="iec-pipeline-visual" aria-label="已保存损耗分解">
                  <div className="iec-pipeline-visual-head">
                    <span>{lossEntity ? `${lossEntity} · ${losses.basis}` : losses.basis}</span>
                    <span className="iec-pipeline-derived-total">
                      <strong>{lossTotalLabel}</strong>
                      {resultBreakdownSourceLabel("loss", losses.savedTotal) && (
                        <small>{resultBreakdownSourceLabel("loss", losses.savedTotal)}</small>
                      )}
                    </span>
                  </div>
                  <ul className="loss-bars-list">
                    {losses.items.map((item) => {
                      const barWidth =
                        item.value !== null && item.value > 0 && losses.maxItem > 0
                          ? Math.max(2, (item.value / losses.maxItem) * BAR_W)
                          : 0;
                      return (
                        <li key={item.id} className="loss-bars-row">
                          <span className="loss-bars-label">{item.label}</span>
                          <svg
                            className="loss-bar-svg"
                            viewBox={`0 0 ${BAR_W} 8`}
                            preserveAspectRatio="none"
                            aria-hidden="true"
                          >
                            <rect x={0} y={0} width={BAR_W} height={8} className="loss-bar-track" />
                            {barWidth > 0 && (
                              <rect
                                x={0}
                                y={0}
                                width={barWidth}
                                height={8}
                                className={`loss-bar-${item.id}`}
                              />
                            )}
                          </svg>
                          <span className={`loss-bars-value${item.value === null ? " is-muted" : ""}`}>
                            {item.value === null ? "未输出" : `${formatNumber(item.value, 2)} W/m`}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
              {step.index === 3 && thermal?.available && (
                <div className="iec-pipeline-visual" aria-label="热阻比例条">
                  <div className="iec-pipeline-visual-head">
                    <span title={thermalEntity ? `${thermalEntity} · ${thermal.basis}` : thermal.basis}>
                      {thermalEntity ? `${thermalEntity} · ${thermal.basis}` : thermal.basis}
                    </span>
                    <span className="iec-pipeline-derived-total">
                      <strong>{thermalTotalLabel}</strong>
                      <small>{resultBreakdownSourceLabel("thermal")}</small>
                    </span>
                  </div>
                  <svg
                    className="thermal-stack-svg"
                    viewBox={`0 0 ${BAR_W} 14`}
                    preserveAspectRatio="none"
                    role="img"
                    aria-label={
                      thermal.complete
                        ? `热阻分解 T1 至 T4，总计 ${formatNumber(thermal.total, 3)} K·m/W`
                        : `热阻分解，已知分项小计 ${formatNumber(thermal.subtotal, 3)} K·m/W`
                    }
                  >
                    {(() => {
                      const positive = thermal.segments.filter(
                        (seg) => seg.value !== null && seg.value > 0,
                      );
                      let cursor = 0;
                      return positive.map((seg, idx) => {
                        const rawWidth = (seg.value! / thermal.subtotal) * BAR_W;
                        const gap = idx < positive.length - 1 ? 1.5 : 0;
                        const segWidth = Math.max(2, rawWidth - gap);
                        const x = cursor;
                        cursor += rawWidth;
                        const share = ((seg.value! / thermal.subtotal) * 100).toFixed(1);
                        const hoverTitle =
                          seg.id === "t4" && seg.singleCableValue != null
                            ? `${seg.label}（${share}%） · ${seg.note}`
                            : `${seg.label}：${formatNumber(seg.value, 3)} K·m/W（${share}%）${seg.note ? " · " + seg.note : ""}`;
                        return (
                          <rect
                            key={seg.id}
                            x={x}
                            y={0}
                            width={segWidth}
                            height={14}
                            className={`thermal-seg-${seg.id}`}
                          >
                            <title>{hoverTitle}</title>
                          </rect>
                        );
                      });
                    })()}
                  </svg>
                  <ul className="thermal-stack-legend">
                    {thermal.segments.map((seg) => (
                      <li key={seg.id}>
                        <span className="thermal-legend-name">
                          <span className={`thermal-swatch is-${seg.id}`} aria-hidden="true" />
                          <span className="thermal-legend-text">{seg.id.toUpperCase()}</span>
                        </span>
                        <span className={`thermal-legend-val${seg.value === null ? " is-muted" : ""}`}>
                          {seg.value === null ? "未输出" : formatNumber(seg.value, 3)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </li>
          ))}
        </ol>

        <div className="iec-pipeline-formula-step" aria-label="步骤 4：允许电流公式与代入">
          <div className="iec-pipeline-formula-head">
            <div className="iec-calculation-step-heading">
              <span className="iec-calculation-step-number">4</span>
              <strong>允许电流公式与实际值代入</strong>
            </div>
            <Badge variant={values.ampacityA === null ? "outline" : "secondary"}>
              {values.ampacityA === null
                ? "I：未输出"
                : `I = ${formatNumber(values.ampacityA, 1)} A`}
            </Badge>
          </div>
          <div className="iec-calculation-step-equation">代入下方公式得到</div>
          <IecAmpacityFormula caseRow={caseRow} />
        </div>
      </CardContent>
    </Card>
  );
}
