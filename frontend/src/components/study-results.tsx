import { useState, type ReactNode } from "react";
import { displayName } from "@/lib/display-names";
import { savedRunLabel, savedCaseLabel, savedEntityLabel } from "./study-run-label";
import { isVersionStale } from "@/lib/version-status";
import {
  optionalRecord,
  record,
  array,
  numeric,
  text,
  message,
  ApiError,
} from "@/api/client";
import { engineeringQuantity, formatNumber } from "@/lib/format";
import { extractResultBreakdowns } from "@/lib/result-breakdowns";
import { EngineeringGrid, type EngineeringColumn } from "./engineering-grid";
import { StudyDetailGroup } from "./study-detail-group";
import { StudyMaterialBasis } from "./study-material-basis";
import { StudyCorrection } from "./study-correction";
import { Select } from "./ui/select";
import { SourceBadge } from "./source-badge";
import { EmptyState } from "./states";
import { StudyErrorState as ErrorState } from "./study-error-state";
import { Toolbar } from "./toolbar";
import { ConclusionStrip, type ConclusionStripMetric } from "./conclusion-strip";
import { EngineeringValue } from "./engineering-value";
import type { InputSelection } from "./study-inputs";
import "./study-results.css";

type ResultRow = {
  id: string;
  key: string;
  label: string;
  entity: string;
  entityId: string;
  value: number | null;
  unit: string;
  status: string;
  case: string;
  reason: string;
  conditionLabel: string;
};

function ResultBreakdownsView({
  selectedCase,
  run,
  preferredEntity,
}: {
  selectedCase: Record<string, unknown>;
  run: Record<string, unknown>;
  preferredEntity?: string;
}) {
  const caseId = text(selectedCase.case_id);
  const { thermal, losses } = extractResultBreakdowns(selectedCase, preferredEntity);
  const BAR_W = 480;

  const thermalEntity = thermal.available
    ? savedEntityLabel(run, caseId, thermal.entity) || thermal.entity
    : "";
  const thermalSubtitle = thermal.available ? `${thermalEntity} · ${thermal.basis}` : "";
  const thermalTotal = thermal.available ? `Σ ${formatNumber(thermal.total, 3)} K·m/W` : "";

  const lossEntity = losses.available
    ? savedEntityLabel(run, caseId, losses.entity) || losses.entity
    : "";
  const lossSubtitle = losses.available ? `${lossEntity} · ${losses.basis}` : "";
  const lossTotal = losses.available ? `Σ ${formatNumber(losses.total, 2)} W/m` : "";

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
              aria-label={`热阻分解 T1 至 T4，总计 ${formatNumber(thermal.total, 3)} K·m/W`}
            >
              {(() => {
                const positive = thermal.segments.filter((seg) => seg.value !== null && seg.value > 0);
                let cursor = 0;
                return positive.map((seg, idx) => {
                  const rawWidth = (seg.value! / thermal.total) * BAR_W;
                  const gap = idx < positive.length - 1 ? 1.5 : 0;
                  const segWidth = Math.max(2, rawWidth - gap);
                  const x = cursor;
                  cursor += rawWidth;
                  const share = ((seg.value! / thermal.total) * 100).toFixed(1);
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
                      : seg.label)
                  }
                >
                  <span className="thermal-legend-name">
                    <span className={`thermal-swatch is-${seg.id}`} aria-hidden="true" />
                    <span className="thermal-legend-text">{seg.label}</span>
                  </span>
                  <span className={`thermal-legend-val${seg.value === null ? " is-muted" : ""}`}>
                    {seg.value === null
                      ? seg.note || "未输出"
                      : formatNumber(seg.value, 3)}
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
                      : item.label)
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
                    {item.value === null
                      ? item.note || "未输出"
                      : `${formatNumber(item.value, 2)} W/m`}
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

export function StudyResults({
  run,
  onSelect,
  part = "all",
  emptyState,
}: {
  run?: Record<string, unknown>;
  onSelect: (selection: InputSelection) => void;
  emptyState?: ReactNode;
  /** conclusion：只渲染结论（工作窗口答案条）；details：只渲染明细。 */
  part?: "all" | "conclusion" | "details";
}) {
  const [chosen, setChosen] = useState("");
  const [circuit, setCircuit] = useState("");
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
  const selected =
    cases.find((value) => value.case_id === chosen) ||
    cases.find((value) => value.status === "succeeded") ||
    cases[0];
  if (!selected) return <EmptyState description="" title="运行没有输出工况" />;
  if (selected.status !== "succeeded")
    return (
      <ErrorState
        title="所选工况未成功"
        description={
          text(optionalRecord(selected.error).message) || text(selected.status)
        }
      />
    );
  const snapshot = optionalRecord(run.snapshot);
  const correction = optionalRecord(selected.artifacts)["x-cablesim.gb50217-correction"];
  if (correction)
    return (
      <StudyCorrection
        artifact={optionalRecord(correction)}
        historical={run.freshness === "historical" || isVersionStale(run)}
        part={part}
      />
    );
  const rows: ResultRow[] = (
    Array.isArray(selected.results) ? selected.results : []
  ).map((value, index) => {
    const result = optionalRecord(value),
      key = text(result.key),
      unit = text(result.unit);
    const numericValue =
      result.status === "available" ? numeric(result.value) : null;
    return {
      id: String(index),
      key,
      label:
        text(result.title) ||
        text(
          (Array.isArray(snapshot.headline_contract)
            ? snapshot.headline_contract
            : []
          )
            .map(optionalRecord)
            .find((spec) => spec.key === key)?.title,
        ) ||
        displayName(key),
      entity: savedEntityLabel(run, text(selected.case_id), text(result.entity)),
      entityId: text(result.entity),
      value: numericValue,
      unit,
      status: text(result.status),
      case: text(result.case),
      reason: text(optionalRecord(result.reason).message),
      conditionLabel:
        text(optionalRecord(result.rating_basis).display_name) ||
        text(result.case),
    };
  });
  const ratings = rows.filter(
    (row) => row.key === "ampacity" && row.case !== "rating-simultaneous",
  );
  const rating = ratings.find((row) => row.entityId === circuit) || ratings[0];
  const trace = Object.values(optionalRecord(selected.artifacts))
    .map(optionalRecord)
    .find(
      (artifact) =>
        Array.isArray(optionalRecord(artifact.operating).cable_states) ||
        artifact.rating_components !== undefined,
    );
  const states = (
    Array.isArray(optionalRecord(trace?.operating).cable_states)
      ? (optionalRecord(trace?.operating).cable_states as unknown[])
      : []
  ).map(optionalRecord);
  const crossing = (
    Array.isArray(trace?.crossing_derating) ? trace.crossing_derating : []
  ).map(optionalRecord)[0];
  const operating = states
    .filter((state) => !rating || state.circuit === rating.entityId)
    .sort(
      (a, b) =>
        (numeric(b.conductor_temperature_c) ?? -Infinity) -
        (numeric(a.conductor_temperature_c) ?? -Infinity),
    )[0];
  const conductorRows = rows.filter(
    (row) =>
      row.key === "conductor_temperature" &&
      row.case !== "rating" &&
      row.value !== null,
  );
  const hottest =
    conductorRows.find((row) => row.entityId === operating?.entity) ||
    conductorRows.sort(
      (a, b) =>
        (engineeringQuantity(b.key, b.value, b.unit).value ?? -Infinity) -
        (engineeringQuantity(a.key, a.value, a.unit).value ?? -Infinity),
    )[0];
  const goals = (
    Array.isArray(trace?.goal_checks) ? trace.goal_checks : []
  ).map(optionalRecord);
  const ampacityGoal = goals.find(
    (goal) =>
      goal.key === "ampacity" &&
      (!rating || !goal.entity || goal.entity === rating.entityId),
  );
  const temperatureGoal =
    goals.find(
      (goal) =>
        goal.key === "conductor_temperature" &&
        goal.entity === hottest?.entityId &&
        goal.condition === "operating",
    ) ||
    goals.find(
      (goal) =>
        goal.key === "conductor_temperature" && goal.condition === "operating",
    );
  const circuitRating = (
    Array.isArray(trace?.circuit_ratings) ? trace.circuit_ratings : []
  )
    .map(optionalRecord)
    .find((row) => row.entity === rating?.entityId);
  const simultaneousRating = optionalRecord(trace?.simultaneous_rating);
  const limitingCable =
    text(circuitRating?.limiting_cable) ||
    text(simultaneousRating.limiting_cable) ||
    text(optionalRecord(trace?.operating).limiting_cable);
  // 多回路：所选回路的条件额定（其他回路负荷固定）可能不存在；同时额定（各回路同电流）单独给出
  const simultaneous = rows.find(
    (row) =>
      row.key === "ampacity" &&
      row.case === "rating-simultaneous" &&
      row.entityId === rating?.entityId &&
      row.value !== null,
  );
  const noRating = !!rating && rating.value === null;
  const operatingTask = optionalRecord(snapshot.definition).task === "operating";
  const load = numeric(operating?.current_a),
    limit = numeric(temperatureGoal?.target),
    margin = numeric(temperatureGoal?.margin);
  const show = (key: string, value: number | null, unit: string) => {
    const display = engineeringQuantity(key, value, unit);
    return display.text + (display.unit === "—" ? "" : " " + display.unit);
  };
  const temperatureChecks = goals.filter(
    (goal) => goal.key === "conductor_temperature" && goal.condition === "operating",
  );
  const tempOverLimit =
    (margin !== null && margin < 0) ||
    temperatureChecks.some((goal) => goal.verdict === "not_satisfied");
  const operatingErrorMsg = text(optionalRecord(optionalRecord(trace?.operating).error).message);

  const focusEntity = limitingCable || text(operating?.entity) || hottest?.entityId;

  // Card 1 (Primary): 允许电流
  const effectiveAmpacity = !noRating && rating ? rating : simultaneous ?? undefined;
  const ampacityVal = effectiveAmpacity?.value ?? null;
  const loadCurrent =
    load ??
    rows.find(
      (row) =>
        row.key === "x-cablesim.iec60287.current" &&
        row.value !== null &&
        (!focusEntity || row.entityId === focusEntity),
    )?.value ??
    (ampacityGoal?.source === "共享负荷工况" ? numeric(ampacityGoal?.target) : null);

  const formatLoadAmp = (val: number) =>
    Math.abs(val - Math.round(val)) < 0.05
      ? `${formatNumber(val, 0)} A`
      : `${formatNumber(val, 1)} A`;

  const ratingPhase = text(optionalRecord(trace?.rating_components).phase);
  const limitingEntityText = limitingCable
    ? savedEntityLabel(run, text(selected.case_id), limitingCable)
    : hottest
      ? hottest.entity
      : rating && ratingPhase
        ? `${rating.entity} · ${ratingPhase}`
        : "";

  const loadRatioPct =
    loadCurrent !== null && ampacityVal !== null && ampacityVal > 0
      ? Math.round((loadCurrent / ampacityVal) * 100)
      : null;

  const primaryLabel =
    limit !== null
      ? `允许电流 · 导体温限 ${Number((limit - 273.15).toFixed(1))} °C`
      : "允许电流";

  const primarySubParts = [
    noRating && simultaneous ? "单回条件上限拒算（全回等负荷）" : "",
    limitingEntityText ? `由 ${limitingEntityText} 先到温限` : "",
    loadCurrent !== null ? `当前负荷 ${formatLoadAmp(loadCurrent)}` : "",
    loadRatioPct !== null ? `负荷率 ${loadRatioPct}%` : "",
  ].filter(Boolean);

  const currentSublabel = crossing
    ? `降额前 ${show("ampacity", numeric(crossing.baseline_current_a), "A")} · 系数 ${formatNumber(numeric(crossing.derating_factor), 3)}`
    : noRating && !simultaneous
      ? rating?.reason || "未求得正允许电流"
      : primarySubParts.length > 0
        ? primarySubParts.join(" · ")
        : effectiveAmpacity?.conditionLabel
          ? displayName(effectiveAmpacity.conditionLabel)
          : undefined;

  const ampacityBelowLoad =
    (ampacityVal !== null && loadCurrent !== null && ampacityVal < loadCurrent) ||
    ampacityGoal?.verdict === "not_satisfied";
  const primaryAlertText = tempOverLimit
    ? "温度超限"
    : ampacityBelowLoad
      ? "低于运行负荷"
      : undefined;

  // Card 4 (Secondary): 总损耗 (W/m)
  const totalLossRow =
    rows.find(
      (row) =>
        row.key === "losses.total" &&
        row.case === "operating" &&
        row.value !== null &&
        (!focusEntity || row.entityId === focusEntity),
    ) ||
    rows.find(
      (row) =>
        row.key === "losses.total" &&
        row.value !== null &&
        (!focusEntity || row.entityId === focusEntity),
    );
  const breakdownsSummary = extractResultBreakdowns(selected, focusEntity);
  const totalLossValue =
    totalLossRow?.value ??
    (breakdownsSummary.losses.available ? breakdownsSummary.losses.total : null);

  const kpiCards: ConclusionStripMetric[] = [
    {
      id: "ampacity",
      label: primaryLabel,
      value: ampacityVal,
      unit: effectiveAmpacity?.unit || "A",
      quantity: "ampacity",
      primary: true,
      alertText: primaryAlertText,
      sublabel: currentSublabel,
    },
    {
      id: "conductor_temperature",
      label: "导体最高温度",
      value: hottest?.value ?? null,
      unit: hottest?.unit || "K",
      quantity: "conductor_temperature",
      sublabel: !hottest ? operatingErrorMsg || undefined : undefined,
    },
    {
      id: "temperature_margin",
      label: "距温限",
      value: margin,
      unit: "K",
      precision: 1,
      sublabel: margin === null ? text(temperatureGoal?.reason) || undefined : undefined,
    },
    {
      id: "total_loss",
      label: "总损耗",
      value: totalLossValue,
      unit: totalLossRow?.unit || "W/m",
      precision: 2,
    },
  ];

  const isHistorical = run.freshness === "historical" || isVersionStale(run);
  const conclusion = (
    <ConclusionStrip
      variant="cards"
      label={operatingTask ? "负荷校核结论" : rating ? "载流量结论" : "保存结果结论"}
      historical={isHistorical}
      metrics={kpiCards}
    />
  );
  if (part === "conclusion") return conclusion;

  const groupOf = (row: ResultRow) =>
    /temperature/.test(row.key) || row.unit === "K" || row.unit === "°C"
      ? "temperature"
      : /(?:loss|factor|lambda)/.test(row.key) || row.unit === "W/m"
        ? "losses"
        : /thermal_resistance/.test(row.key) ||
            row.unit === "K·m/W" ||
            row.unit === "K*m/W"
          ? "thermal"
          : "electrical";

  const columnsForGroup = (groupRows: ResultRow[]): EngineeringColumn<ResultRow>[] => {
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

  return (
    <div className="input-module">
      {part === "all" && conclusion}
      <ResultBreakdownsView
        selectedCase={selected}
        run={run}
        preferredEntity={focusEntity}
      />
      <Toolbar>
        <h2>结果明细</h2>
        <SourceBadge
          kind="calculation"
          detail={
            displayName(
              text(optionalRecord(optionalRecord(snapshot.definition).method).plugin_id),
            ) +
            " · " +
            savedRunLabel(run)
          }
        />
        <div className="spacer" />
        {ratings.length > 1 && (
          <Select
            label="结论回路"
            value={rating?.entityId}
            onChange={setCircuit}
            options={ratings.map((row) => ({
              value: row.entityId,
              label: row.entity,
            }))}
          />
        )}
        {cases.length > 1 && (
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
        )}
      </Toolbar>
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
              key={text(run.id) + text(selected.case_id)}
              label={`研究物理量结果 · ${label}`}
              historical={isHistorical}
              columns={columnsForGroup(values)}
              rows={values}
              onSelect={(row) =>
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
                          value: savedCaseLabel(run, text(selected.case_id)),
                        },
                      ],
                    },
                  ],
                })
              }
            />
          </StudyDetailGroup>
        );
      })}
      <StudyMaterialBasis caseRow={selected} />
    </div>
  );
}
