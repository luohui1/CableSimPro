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
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card";
import { StudyBreakdownTable, type BreakdownItem } from './study-breakdown-table';
import { FieldGroup } from "./ui/field";
import { ConclusionStrip } from "./conclusion-strip";
import { EngineeringValue } from "./engineering-value";
import { Button } from "./ui/button";
import { Icon } from "./icon";
import { Alert, AlertDescription } from "./ui/alert";
import { Badge } from "./ui/badge";
import { IecPipelineCard, resolveIecPipelineSteps } from "./iec-pipeline-card";
import { iecRunBasis } from "@/lib/iec-run-basis";
import { resultBreakdownSourceLabel } from "@/lib/result-breakdowns";
import type { InputSelection } from "./study-inputs";
import "./study-results.css";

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
  function chart(
    title: string,
    unit: string,
    digits: number,
    segments: BreakdownItem[],
    total: number,
    totalLabel: string,
    description: string,
  ) {
    return <Card aria-label={title} className="min-w-0">
      <CardHeader className="p-3">
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description} · {totalLabel} {formatNumber(total, digits)} {unit}</CardDescription>
      </CardHeader>
      <CardContent className="px-3 pb-3">
        <StudyBreakdownTable label={title + '明细'} items={segments} unit={unit} digits={digits} />
      </CardContent>
    </Card>;
  }
  return <FieldGroup className="result-breakdowns-grid" aria-label="热阻与损耗分解">
    {thermal.available ? chart('热阻分解 T1–T4', 'K·m/W', 3, thermal.segments, thermal.subtotal,
      thermal.totalLabel, [savedEntityLabel(run, caseId, thermal.entity), thermal.basis, resultBreakdownSourceLabel('thermal')].filter(Boolean).join(' · '))
      : <Alert role="status"><AlertDescription>热阻分解缺少 {thermal.missing.join('、')}。{thermal.reason}</AlertDescription></Alert>}
    {losses.available ? chart('损耗分解', 'W/m', 2, losses.items, losses.complete ? losses.total : losses.subtotal,
      losses.totalLabel, [savedEntityLabel(run, caseId, losses.entity), losses.basis, resultBreakdownSourceLabel('loss', losses.savedTotal)].filter(Boolean).join(' · '))
      : <Alert role="status"><AlertDescription>损耗分解缺少 {losses.missing.join('、')}。{losses.reason}</AlertDescription></Alert>}
  </FieldGroup>;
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
          group: "保存工况",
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
  const runBasis = hasIec60287Trace ? iecRunBasis(selected) : null;
  const operatingTask = optionalRecord(snapshot.definition).task === "operating";

  const isHistorical = run.freshness === "historical" || isVersionStale(run);
  const conclusion = runBasis?.referenceOnly ? (
    <div className="flex flex-wrap items-start gap-2" aria-label="参考运行结果">
      <Badge variant="warning" className="mt-2 shrink-0">仅供参考</Badge>
      <div className="min-w-0 flex-1">
        <ConclusionStrip
          variant="cards"
          label={operatingTask ? "负荷校核结论" : rating ? "载流量结论" : "保存结果结论"}
          historical={isHistorical}
          metrics={kpiCards}
        />
      </div>
    </div>
  ) : (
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

  const showIecPipeline =
    hasIec60287Trace &&
    resolveIecPipelineSteps(selected, snapshot, rating?.value ?? null) !== null;

  return withToolbar(
    <>
      {part === "all" && conclusion}
      {ratings.length > 1 && <EngineeringGrid label="各回路载流量与温度余量"
        rowLabel={row => row.name} selectedId={derived.selectedCircuitId} onSelect={row => setCircuit(row.id)}
        rows={ratings.map(row => {
          const summary = row.entityId === derived.selectedCircuitId ? derived : deriveStudyConclusion({
            run, selectedCase: selected, chosenCircuit: row.entityId,
            resolveEntityLabel: id => savedEntityLabel(run, selectedCaseId, id),
          });
          return { id: row.entityId, name: row.entity, metrics: summary.kpiCards,
            basis: summary.usingSimultaneous ? '全回等负荷' : '逐回条件上限' };
        })} columns={[
          { id: 'circuit', label: '回路', pinned: 'left', render: row => row.name },
          { id: 'basis', label: '载流量口径', render: row => row.basis },
          ...kpiCards.map((metric, index) => ({
            id: metric.id, label: index === 0 ? '允许电流' : metric.label, numeric: true, minWidth: 110,
            render: (row: {metrics: typeof kpiCards}) => {
              const item = row.metrics[index];
              return item.value === null ? '未输出' : <EngineeringValue quantity={item.quantity || item.id}
                value={item.value} unit={item.unit} withUnit />;
            },
          })),
        ]} />}
      {showIecPipeline ? (
        <IecPipelineCard
          caseRow={selected}
          snapshot={snapshot}
          expectedCurrent={rating?.value ?? null}
          run={run}
          breakdowns={breakdowns}
        />
      ) : (
        <ResultBreakdownsView
          selectedCase={selected}
          run={run}
          breakdowns={breakdowns}
        />
      )}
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
        options={ratings.map((row) => ({ value: row.entityId, label: row.entity, group: "回路" }))}
      />
    ),
  );
}
