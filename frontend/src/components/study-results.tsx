import { useState, type ReactNode } from "react";
import { displayName } from "@/lib/display-names";
import { savedRunLabel, savedCaseLabel, savedEntityLabel } from "./study-run-label";
import { isVersionStale } from "@/lib/version-status";
import {
  optionalRecord,
  record,
  array,
  text,
  message,
  ApiError,
} from "@/api/client";
import { engineeringQuantity, formatNumber } from "@/lib/format";
import { deriveStudyConclusion, type DerivedStudyConclusion, type StudyResultRow } from "@/lib/study-conclusion";
import { EngineeringGrid, type EngineeringColumn } from "./engineering-grid";
import { StudyDetailGroup } from "./study-detail-group";
import { StudyMaterialBasis } from "./study-material-basis";
import { StudyCorrection } from "./study-correction";
import { Select } from "./ui/select";
import { SourceBadge } from "./source-badge";
import { EmptyState } from "./states";
import { StudyErrorState as ErrorState } from "./study-error-state";
import { Toolbar } from "./toolbar";
import { ConclusionStrip } from "./conclusion-strip";
import { EngineeringValue } from "./engineering-value";
import { Button } from "./ui/button";
import { Icon } from "./icon";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card";
import { Disclosure } from "./ui/disclosure";
import { IecAmpacityFormula } from "./iec-ampacity-formula";
import { extractIec60287CalculationSteps } from "@/lib/iec-formula";
import type { InputSelection } from "./study-inputs";
import "./study-results.css";

function Iec60287CalculationProcess({
  caseRow,
  snapshot,
  expectedCurrent,
}: {
  caseRow: Record<string, unknown>;
  snapshot: Record<string, unknown>;
  expectedCurrent: number | null;
}) {
  const values = extractIec60287CalculationSteps(caseRow, snapshot);
  if (!values) return null;
  if (
    expectedCurrent !== null &&
    values.ampacityA !== null &&
    Math.abs(values.ampacityA - expectedCurrent) >
      Math.max(0.15, 1e-3 * Math.abs(expectedCurrent))
  ) return null;

  const format = (value: number | null, precision: number, unit: string) =>
    value === null ? "—" : `${formatNumber(value, precision)} ${unit}`;
  const steps: {
    title: string;
    equation: string;
    missing: boolean;
    terms: [string, string][];
    source?: string;
    note?: string;
  }[] = [
    {
      title: "温差",
      equation: "Δθ = θmax − θamb",
      missing: values.temperatureHeadroomK === null,
      source: values.ambientTemperatureSource || undefined,
      terms: [
        ["θmax", format(values.maxTemperatureC, 1, "°C")],
        ["θamb", format(values.ambientTemperatureC, 1, "°C")],
        ["Δθ", format(values.temperatureHeadroomK, 2, "K")],
      ],
    },
    {
      title: "损耗项",
      equation: "R(θ), Wd, λ1, λ2",
      missing: [values.resistanceOhmM, values.dielectricLossWm, values.lambda1, values.lambda2].every(value => value === null),
      terms: [
        ["R(θ)", format(values.resistanceOhmM, 6, "Ω/m")],
        ["Wd", format(values.dielectricLossWm, 3, "W/m")],
        ["λ1", format(values.lambda1, 4, "1")],
        ["λ2", format(values.lambda2, 4, "1")],
      ],
    },
    {
      title: "热阻",
      equation: "T1、T2、T3、T4",
      missing: [values.t1, values.t2, values.t3, values.t4].every(value => value === null),
      terms: [
        ["T1", format(values.t1, 3, "K·m/W")],
        ["T2", format(values.t2, 3, "K·m/W")],
        ["T3", format(values.t3, 3, "K·m/W")],
        ["T4", format(values.t4, 3, "K·m/W")],
      ],
    },
    {
      title: "允许电流",
      equation: values.ampacityA === null
        ? "I = — A"
        : `I = ${formatNumber(values.ampacityA, 1)} A`,
      missing: values.ampacityA === null,
      terms: [],
      note: "代入下方公式得到",
    },
  ];

  return (
    <Card className="iec-calculation-process" aria-label="IEC 60287 计算过程">
      <CardHeader>
        <CardTitle>计算过程</CardTitle>
        <CardDescription>分项来自当前所选保存工况；θamb 仅取保存输入快照，不从温差反推。</CardDescription>
      </CardHeader>
      <CardContent className="iec-calculation-process-content">
        <ol className="iec-calculation-steps">
          {steps.map((step, index) => (
            <li key={step.title} className="iec-calculation-step">
              <div className="iec-calculation-step-heading">
                <span className="iec-calculation-step-number">{index + 1}</span>
                <strong>{step.title}</strong>
              </div>
              <div className="iec-calculation-step-equation">{step.equation}</div>
              <dl>{step.terms.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
              {step.source && <span className="iec-calculation-step-source">{step.source}</span>}
              {step.note && <span className="iec-calculation-step-note">{step.note}</span>}
              {step.missing && <span className="iec-calculation-step-status">未输出</span>}
            </li>
          ))}
        </ol>
        <Disclosure title="公式与代入" defaultOpen>
          <IecAmpacityFormula caseRow={caseRow} />
        </Disclosure>
      </CardContent>
    </Card>
  );
}

function ResultBreakdownsView({
  selectedCase,
  run,
  breakdowns,
}: {
  selectedCase: Record<string, unknown>;
  run: Record<string, unknown>;
  breakdowns: DerivedStudyConclusion["breakdowns"];
}) {
  const caseId = text(selectedCase.case_id);
  const { thermal, losses } = breakdowns;
  const BAR_W = 480;

  const thermalEntity = thermal.available
    ? savedEntityLabel(run, caseId, thermal.entity) || thermal.entity
    : "";
  const thermalSubtitle = thermal.available ? `${thermalEntity} · ${thermal.basis}` : "";
  const thermalTotalValue = thermal.available
    ? thermal.complete
      ? thermal.total
      : thermal.subtotal
    : 0;
  const thermalTotal = thermal.available
    ? `${thermal.totalLabel} ${formatNumber(thermalTotalValue, 3)} K·m/W`
    : "";

  const lossEntity = losses.available
    ? savedEntityLabel(run, caseId, losses.entity) || losses.entity
    : "";
  const lossSubtitle = losses.available ? `${lossEntity} · ${losses.basis}` : "";
  const lossTotalValue = losses.available
    ? losses.complete
      ? losses.total
      : losses.subtotal
    : 0;
  const lossTotal = losses.available
    ? `${losses.totalLabel} ${formatNumber(lossTotalValue, 2)} W/m`
    : "";

  return (
    <section className="result-breakdowns-grid" aria-label="热阻与损耗分解">
      <article className="result-breakdown-card" aria-label="热阻分解">
        <header className="result-breakdown-head">
          <h3>热阻分解 T1–T4</h3>
          {thermal.available && (
            <span
              className="result-breakdown-meta"
              title={`${thermalSubtitle} · ${thermalTotal}`}
            >
              <span className="result-breakdown-subtitle" title={thermalSubtitle}>
                {thermalSubtitle}
              </span>
              <span className="result-breakdown-total">{thermalTotal}</span>
            </span>
          )}
        </header>
        {thermal.available ? (
          <>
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
                <li
                  key={seg.id}
                  title={
                    seg.note ||
                    (seg.value !== null
                      ? `${seg.label}：${formatNumber(seg.value, 3)} K·m/W`
                      : `${seg.label}：未输出`)
                  }
                >
                  <span className="thermal-legend-name">
                    <span className={`thermal-swatch is-${seg.id}`} aria-hidden="true" />
                    <span className="thermal-legend-text">{seg.label}</span>
                  </span>
                  <span className={`thermal-legend-val${seg.value === null ? " is-muted" : ""}`}>
                    {seg.value === null ? "未输出" : formatNumber(seg.value, 3)}
                  </span>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="result-breakdown-missing" role="status">
            未显示热阻分解图：保存运行输出缺少 {thermal.missing.join("、")}
            {thermal.reason ? `（${thermal.reason}）` : "。"}
          </p>
        )}
      </article>

      <article className="result-breakdown-card" aria-label="损耗分解">
        <header className="result-breakdown-head">
          <h3>损耗分解</h3>
          {losses.available && (
            <span
              className="result-breakdown-meta"
              title={`${lossSubtitle} · ${lossTotal}`}
            >
              <span className="result-breakdown-subtitle" title={lossSubtitle}>
                {lossSubtitle}
              </span>
              <span className="result-breakdown-total">{lossTotal}</span>
            </span>
          )}
        </header>
        {losses.available ? (
          <ul className="loss-bars-list">
            {losses.items.map((item) => {
              const barWidth =
                item.value !== null && item.value > 0
                  ? Math.max(2, (item.value / losses.maxItem) * BAR_W)
                  : 0;
              return (
                <li
                  key={item.id}
                  className="loss-bars-row"
                  title={
                    item.note ||
                    (item.value !== null
                      ? `${item.label}损耗：${formatNumber(item.value, 2)} W/m`
                      : `${item.label}损耗：未输出`)
                  }
                >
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
        ) : (
          <p className="result-breakdown-missing" role="status">
            未显示损耗分解图：保存运行输出缺少 {losses.missing.join("、")}
            {losses.reason ? `（${losses.reason}）` : "。"}
          </p>
        )}
      </article>
    </section>
  );
}

export type StudyMetricExplainInput = {
  runId: string;
  caseId: string;
  caseLabel: string;
  metricName: string;
  valueText: string;
  unit: string;
  prompt: string;
};

export function StudyResults({
  run,
  module = "",
  caseId,
  onCaseChange,
  onSelect,
  onAskAgent,
  part = "all",
  emptyState,
  chosenCircuit,
  onCircuitChange,
}: {
  run?: Record<string, unknown>;
  module?: string;
  caseId?: string;
  onCaseChange?: (caseId: string) => void;
  onSelect: (selection: InputSelection) => void;
  onAskAgent?: (payload: StudyMetricExplainInput) => void;
  emptyState?: ReactNode;
  /** conclusion：只渲染结论（工作窗口答案条）；details：只渲染明细。 */
  part?: "all" | "conclusion" | "details";
  chosenCircuit?: string;
  onCircuitChange?: (circuitId: string) => void;
}) {
  const [internalChosen, setInternalChosen] = useState("");
  const [internalCircuit, setInternalCircuit] = useState("");
  const [selectedRowId, setSelectedRowId] = useState("");
  const setChosen = onCaseChange ?? setInternalChosen;
  const circuit = chosenCircuit ?? internalCircuit;
  const setCircuit = onCircuitChange ?? setInternalCircuit;
  if (!run) return emptyState ?? <EmptyState description="" title="尚无载流量运行" />;
  let cases: Record<string, unknown>[] = [];
  try {
    if (run.integrity !== "verified")
      throw new ApiError(409, "运行记录校验未通过，不显示数值");
    cases = array(record(run.output, "保存输出").cases, "运行工况").map(
      (value) => record(value, "工况"),
    );
  } catch (error) {
    return <ErrorState title="运行结果不可用" description={message(error)} />;
  }
  const activeChosen = caseId ?? internalChosen;
  const selected =
    cases.find((value) => value.case_id === activeChosen) ||
    cases.find((value) => value.status === "succeeded") ||
    cases[0];
  if (!selected) return <EmptyState description="" title="运行没有输出工况" />;
  const snapshot = optionalRecord(run.snapshot);
  const sourceDetail =
    displayName(
      text(
        optionalRecord(optionalRecord(snapshot.definition).method).plugin_id,
      ),
    ) +
    " · " +
    savedRunLabel(run);
  const caseSelector =
    cases.length > 1 ? (
      <Select
        label="运行工况"
        value={text(selected.case_id)}
        onChange={setChosen}
        options={cases.map((value) => ({
          value: text(value.case_id),
          label:
            savedCaseLabel(run, text(value.case_id)) +
            " · " +
            (value.status === "succeeded" ? "成功" : "未成功"),
        }))}
      />
    ) : null;
  const withToolbar = (content: ReactNode, circuitSelector?: ReactNode) => {
    if (part === "conclusion" && !caseSelector) return content;
    return (
      <div className="input-module">
        <Toolbar>
          {part !== "conclusion" && (
            <>
              <h2>结果明细</h2>
              <SourceBadge kind="calculation" detail={sourceDetail} />
            </>
          )}
          <div className="spacer" />
          {circuitSelector}
          {caseSelector}
        </Toolbar>
        {content}
      </div>
    );
  };
  if (selected.status !== "succeeded")
    return withToolbar(
      <ErrorState
        title="所选工况未成功"
        description={
          text(optionalRecord(selected.error).message) || text(selected.status)
        }
      />,
    );
  const correction = optionalRecord(selected.artifacts)["x-cablesim.gb50217-correction"];
  if (correction)
    return withToolbar(
      <StudyCorrection
        artifact={optionalRecord(correction)}
        historical={run.freshness === "historical" || isVersionStale(run)}
        part={part}
      />,
    );

  const selectedCaseId = text(selected.case_id);
  const derived = deriveStudyConclusion({
    run,
    selectedCase: selected,
    chosenCircuit: circuit,
    resolveEntityLabel: (entityId) => savedEntityLabel(run, selectedCaseId, entityId),
  });
  const { rows, ratings, rating, hottest, focusEntity, kpiCards, breakdowns } = derived;
  const hasIec60287Trace = module === "ampacity" && Object.hasOwn(optionalRecord(selected.artifacts), "x-cablesim.iec60287-trace");
  const operatingTask = optionalRecord(snapshot.definition).task === "operating";

  const isHistorical = run.freshness === "historical" || isVersionStale(run);
  const conclusion = (
    <ConclusionStrip
      variant="cards"
      label={operatingTask ? "负荷校核结论" : rating ? "载流量结论" : "保存结果结论"}
      historical={isHistorical}
      metrics={kpiCards}
    />
  );
  if (part === "conclusion") return withToolbar(conclusion);

  const groupOf = (row: StudyResultRow) =>
    /temperature/.test(row.key) || row.unit === "K" || row.unit === "°C"
      ? "temperature"
      : /(?:loss|factor|lambda)/.test(row.key) || row.unit === "W/m"
        ? "losses"
        : /thermal_resistance/.test(row.key) ||
            row.unit === "K·m/W" ||
            row.unit === "K*m/W"
          ? "thermal"
          : "electrical";

  const columnsForGroup = (
    groupRows: StudyResultRow[],
  ): EngineeringColumn<StudyResultRow>[] => {
    const units = [
      ...new Set(
        groupRows
          .map((row) => engineeringQuantity(row.key, row.value, row.unit).unit)
          .filter((u) => u && u !== "—"),
      ),
    ];
    const sharedUnit = units.length === 1 ? units[0] : undefined;
    return [
      {
        id: "quantity",
        label: "物理量",
        flex: 1.5,
        minWidth: 150,
        sortValue: (row) => row.label,
        render: (row) => row.label,
      },
      {
        id: "entity",
        label: "对象",
        flex: 1.1,
        minWidth: 120,
        sortValue: (row) => row.entity,
        render: (row) => row.entity,
      },
      {
        id: "case",
        label: "输出条件",
        flex: 1,
        minWidth: 110,
        sortValue: (row) => displayName(row.conditionLabel),
        render: (row) => displayName(row.conditionLabel),
      },
      {
        id: "value",
        label: "数值",
        unit: sharedUnit,
        numeric: true,
        flex: 1,
        minWidth: 116,
        sortValue: (row) => engineeringQuantity(row.key, row.value, row.unit).value,
        render: (row) => (
          <EngineeringValue
            quantity={row.key}
            value={row.value}
            unit={row.unit}
          />
        ),
      },
      {
        id: "unit",
        label: "单位",
        width: 92,
        minWidth: 76,
        sortValue: (row) => engineeringQuantity(row.key, row.value, row.unit).unit,
        render: (row) => engineeringQuantity(row.key, row.value, row.unit).unit,
      },
    ];
  };

  const activeCaseLabel = savedCaseLabel(run, selectedCaseId);
  const explainRow = (group: string) => {
    const available = rows.filter((row) => groupOf(row) === group && row.value !== null);
    return available.find((row) => row.entityId === focusEntity) ?? available[0];
  };
  const thermalRow = explainRow("thermal");
  const lossRow = explainRow("losses");
  const explainTargets = [
    rating && rating.value !== null ? { key: "ampacity", shortLabel: "允许电流", row: rating } : null,
    hottest && hottest.value !== null ? { key: "temperature", shortLabel: "最高温度", row: hottest } : null,
    thermalRow ? { key: "thermal", shortLabel: "热阻", row: thermalRow } : null,
    lossRow ? { key: "losses", shortLabel: "损耗", row: lossRow } : null,
  ].filter((target) => target !== null);

  const triggerExplain = (row: StudyResultRow) => {
    if (!onAskAgent || row.value === null) return;
    const formatted = engineeringQuantity(row.key, row.value, row.unit);
    onAskAgent({
      runId: text(run.id),
      caseId: selectedCaseId,
      caseLabel: activeCaseLabel,
      metricName: `${row.label}（${row.entity}）`,
      valueText: formatted.text,
      unit: formatted.unit,
      prompt: `请解释本次保存运行（${savedRunLabel(run)}，${activeCaseLabel}）中「${row.entity}」的「${row.label}」数值 ${formatted.text}${formatted.unit && formatted.unit !== "—" ? " " + formatted.unit : ""} 的物理含义、主要影响因素及核对要点。`,
    });
  };

  return withToolbar(
    <>
      {part === "all" && conclusion}
      {hasIec60287Trace && <Iec60287CalculationProcess caseRow={selected} snapshot={snapshot} expectedCurrent={rating?.value ?? null} />}
      <ResultBreakdownsView
        selectedCase={selected}
        run={run}
        breakdowns={breakdowns}
      />
      {onAskAgent && explainTargets.length > 0 && (
        <div className="study-explain-strip" role="group" aria-label="问 Agent 解释关键数值">
          <span className="muted"><Icon name="agent/agent" />问 Agent 解释：</span>
          {explainTargets.map((target) => (
            <Button
              key={target.key}
              size="compact"
              variant="ghost"
              aria-label={`问 Agent 解释${target.shortLabel}`}
              onClick={() => triggerExplain(target.row)}
            >
              {target.shortLabel}
            </Button>
          ))}
        </div>
      )}
      {[
        ["temperature", "温度与电流"],
        ["losses", "损耗"],
        ["thermal", "热阻"],
        ["electrical", "电气参数"],
      ].map(([id, label]) => {
        const values = rows.filter((row) => groupOf(row) === id);
        if (!values.length) return null;
        return (
          <StudyDetailGroup
            key={id}
            id={"results:" + id}
            title={label}
            count={values.length}
          >
            <EngineeringGrid
              key={text(run.id) + selectedCaseId}
              label={`研究物理量结果 · ${label}`}
              rowLabel={(row) => `${row.label} · ${row.entity}`}
              historical={isHistorical}
              columns={columnsForGroup(values)}
              rows={values}
              selectedId={selectedRowId}
              onSelect={(row) => {
                setSelectedRowId(row.id);
                onSelect({
                  id: row.id,
                  title: row.label,
                  groups: [
                    {
                      label: row.entity,
                      items: [
                        {
                          label: "保存值",
                          value: (
                            <EngineeringValue
                              quantity={row.key}
                              value={row.value}
                              unit={row.unit}
                            />
                          ),
                          unit: engineeringQuantity(row.key, row.value, row.unit)
                            .unit,
                          source: "calculation",
                        },
                        { label: "输出条件", value: displayName(row.case) },
                        {
                          label: "保存工况",
                          value: savedCaseLabel(run, selectedCaseId),
                        },
                      ],
                    },
                  ],
                });
              }}
            />
          </StudyDetailGroup>
        );
      })}
      <StudyMaterialBasis caseRow={selected} />
    </>,
    ratings.length > 1 && (
      <Select
        label="结论回路"
        value={derived.selectedCircuitId}
        onChange={setCircuit}
        options={ratings.map((row) => ({ value: row.entityId, label: row.entity }))}
      />
    ),
  );
}
