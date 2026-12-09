import { displayName } from './display-names.ts';
import { engineeringQuantity, formatNumber } from './format.ts';
import { extractResultBreakdowns, RESULT_SOURCE_LABELS, resultBreakdownSourceLabel, type LossBreakdown, type ThermalBreakdown } from './result-breakdowns.ts';

function optionalRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function numeric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export type StudyResultRow = {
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

export type StudyKpiMetric = {
  id: 'ampacity' | 'conductor_temperature' | 'temperature_margin' | 'total_loss';
  label: string;
  value: number | null;
  unit: string;
  quantity?: string;
  precision?: number;
  primary?: boolean;
  alertText?: string;
  textValue?: string;
  sublabel?: string;
  sublabelLines?: readonly string[];
  sublabelTail?: string;
  sourceLabel?: string;
  temperatureLimitC?: number;
};

export type DerivedStudyConclusion = {
  rows: StudyResultRow[];
  ratings: StudyResultRow[];
  rating?: StudyResultRow;
  hottest?: StudyResultRow;
  selectedCircuitId: string;
  usingSimultaneous: boolean;
  limitingCable: string;
  focusEntity: string;
  loadCurrent: number | null;
  studyTargetCurrent: number | null;
  loadRatioPct: number | null;
  operatingOverload: boolean;
  targetNotSatisfied: boolean;
  tempOverLimit: boolean;
  kpiCards: StudyKpiMetric[];
  breakdowns: { thermal: ThermalBreakdown; losses: LossBreakdown };
};

function resolveSavedTargetCircuitId(
  run: Record<string, unknown>,
  selectedCase: Record<string, unknown>,
  trace?: Record<string, unknown>,
): string {
  const caseId = text(selectedCase.case_id);
  const snapshot = optionalRecord(run.snapshot);
  const snapshotCases = Array.isArray(snapshot.cases)
    ? (snapshot.cases as unknown[]).map(optionalRecord)
    : [];
  const savedCase = (caseId ? snapshotCases.find((c) => text(c.case_id) === caseId) : snapshotCases[0]) ?? {};

  const explicitTarget =
    text(optionalRecord(selectedCase.parameters).target_circuit_id) ||
    text(optionalRecord(savedCase.parameters).target_circuit_id) ||
    text(optionalRecord(optionalRecord(snapshot.definition).parameters).target_circuit_id) ||
    text(optionalRecord(optionalRecord(snapshot.study_definition).parameters).target_circuit_id);
  if (explicitTarget) return explicitTarget;

  const goals = Array.isArray(trace?.goal_checks)
    ? (trace.goal_checks as unknown[]).map(optionalRecord)
    : [];
  const targetGoal = goals.find(
    (goal) =>
      goal.key === 'ampacity' && goal.condition === 'rating' &&
      text(goal.source) === '研究目标电流' && text(goal.entity),
  );
  return text(targetGoal?.entity);
}

function isLossResultKey(key: string): boolean {
  return (
    key.startsWith('losses.') ||
    key === 'x-cablesim.iec60287.losses.armour' ||
    key === 'x-cablesim.iec60287.loss_factor.armour'
  );
}

function readSavedLoadFromDomain(
  run: Record<string, unknown>,
  selectedCase: Record<string, unknown>,
  selectedCircuitId: string,
  usingSimultaneous: boolean,
): { loadCurrent: number | null; circuitCableIds: Set<string>; circuitCount: number } {
  const snapshot = optionalRecord(run.snapshot);
  const caseId = text(selectedCase.case_id);
  const snapshotCases = Array.isArray(snapshot.cases)
    ? (snapshot.cases as unknown[]).map(optionalRecord)
    : [];
  const savedCase = (caseId ? snapshotCases.find((c) => text(c.case_id) === caseId) : snapshotCases[0]) ?? {};
  const savedInput = optionalRecord(
    Object.keys(optionalRecord(selectedCase.input)).length
      ? selectedCase.input
      : Object.keys(optionalRecord(savedCase.input)).length
        ? savedCase.input
        : Object.keys(optionalRecord(optionalRecord(snapshot.workspace_state).domain)).length
          ? optionalRecord(snapshot.workspace_state).domain
          : snapshot.domain,
  );

  const circuitCableIds = new Set<string>();
  const allCircuits = Array.isArray(savedInput.circuits)
    ? (savedInput.circuits as unknown[]).map(optionalRecord)
    : [];
  for (const ckt of allCircuits) {
    if (selectedCircuitId && text(ckt.id) !== selectedCircuitId) continue;
    const cables = Array.isArray(ckt.cables)
      ? (ckt.cables as unknown[]).map(optionalRecord)
      : [];
    for (const cab of cables) {
      const cid = text(cab.id);
      if (cid) circuitCableIds.add(cid);
    }
  }

  const loadCases = Array.isArray(savedInput.load_cases)
    ? (savedInput.load_cases as unknown[]).map(optionalRecord)
    : [];
  if (!loadCases.length || !allCircuits.length) {
    return { loadCurrent: null, circuitCableIds, circuitCount: allCircuits.length };
  }

  const params = Object.keys(optionalRecord(selectedCase.parameters)).length
    ? optionalRecord(selectedCase.parameters)
    : optionalRecord(savedCase.parameters);
  const loadId = text(optionalRecord(params.domain_options).load_id);
  const activeLoad = loadCases.find((l) => text(l.id) === loadId) ?? loadCases[0];
  const currentsMap = optionalRecord(activeLoad.currents);

  const targetCircuits =
    usingSimultaneous || !selectedCircuitId
      ? allCircuits
      : allCircuits.filter((c) => text(c.id) === selectedCircuitId);

  const collected: number[] = [];
  for (const ckt of targetCircuits) {
    const cktId = text(ckt.id);
    const cables = Array.isArray(ckt.cables)
      ? (ckt.cables as unknown[]).map(optionalRecord)
      : [];
    if (cables.length > 0) {
      for (const cab of cables) {
        const cur = numeric(currentsMap[text(cab.id)]) ?? numeric(currentsMap[cktId]);
        if (cur !== null) collected.push(cur);
      }
    } else {
      const cur = numeric(currentsMap[cktId]);
      if (cur !== null) collected.push(cur);
    }
  }

  return {
    loadCurrent: collected.length > 0 ? Math.max(...collected) : null,
    circuitCableIds,
    circuitCount: allCircuits.length,
  };
}

function isSavedLoadGoalSource(source: string): boolean {
  return source === '共享负荷工况' || source.startsWith('保存负荷');
}

export function deriveStudyConclusion({
  run,
  selectedCase,
  chosenCircuit = '',
  resolveEntityLabel,
}: {
  run: Record<string, unknown>;
  selectedCase: Record<string, unknown>;
  chosenCircuit?: string;
  resolveEntityLabel?: (entityId: string) => string;
}): DerivedStudyConclusion {
  const snapshot = optionalRecord(run.snapshot);
  const entityLabel = resolveEntityLabel ?? ((id: string) => displayName(id) || id);

  const rows: StudyResultRow[] = (
    Array.isArray(selectedCase.results) ? selectedCase.results : []
  ).map((value, index) => {
    const result = optionalRecord(value);
    const key = text(result.key);
    const unit = text(result.unit);
    const entityId = text(result.entity);
    const numericValue = result.status === 'available' ? numeric(result.value) : null;
    return {
      id: String(index),
      key,
      label:
        text(result.title) ||
        text(
          (Array.isArray(snapshot.headline_contract) ? snapshot.headline_contract : [])
            .map(optionalRecord)
            .find((spec) => spec.key === key)?.title,
        ) ||
        displayName(key),
      entity: entityLabel(entityId),
      entityId,
      value: numericValue,
      unit,
      status: text(result.status),
      case: text(result.case),
      reason: text(optionalRecord(result.reason).message),
      conditionLabel: text(optionalRecord(result.rating_basis).display_name) || text(result.case),
    };
  });

  const trace = Object.values(optionalRecord(selectedCase.artifacts))
    .map(optionalRecord)
    .find(
      (artifact) =>
        Array.isArray(optionalRecord(artifact.operating).cable_states) ||
        artifact.rating_components !== undefined ||
        Array.isArray(artifact.circuit_ratings) ||
        artifact.simultaneous_rating !== undefined ||
        Array.isArray(artifact.goal_checks),
    );

  const savedTargetCircuitId = resolveSavedTargetCircuitId(run, selectedCase, trace);
  const requestedCircuit = chosenCircuit || savedTargetCircuitId;

  const ratings = rows.filter(
    (row) => row.key === 'ampacity' && row.case !== 'rating-simultaneous',
  );
  const rating =
    requestedCircuit ? ratings.find((row) => row.entityId === requestedCircuit) : ratings[0];
  const selectedCircuitId = requestedCircuit || rating?.entityId || '';
  const noRating = !!rating && rating.value === null;

  const simultaneous = rows.find(
    (row) =>
      row.key === 'ampacity' &&
      row.case === 'rating-simultaneous' &&
      (!selectedCircuitId || row.entityId === selectedCircuitId) &&
      row.value !== null,
  );
  const usingSimultaneous = (!rating || noRating) && !!simultaneous;
  const effectiveAmpacity = !noRating && rating ? rating : simultaneous ?? undefined;
  const ampacityVal = effectiveAmpacity?.value ?? null;

  const states = (
    Array.isArray(optionalRecord(trace?.operating).cable_states)
      ? (optionalRecord(trace?.operating).cable_states as unknown[])
      : []
  ).map(optionalRecord);

  const crossing = (
    Array.isArray(trace?.crossing_derating) ? trace.crossing_derating : []
  ).map(optionalRecord)[0];

  const circuitRating = (
    Array.isArray(trace?.circuit_ratings) ? trace.circuit_ratings : []
  )
    .map(optionalRecord)
    .find((row) => text(row.entity) === selectedCircuitId);
  const simultaneousRating = optionalRecord(trace?.simultaneous_rating);
  const scalarTrefoil =
    trace?.method === 'cablesim.iec60287.single-core-trefoil-buried' ||
    (trace?.schema !== 'cablesim.iec60287.group-trace/1' && Array.isArray(trace?.history) &&
      optionalRecord(selectedCase.artifacts)['x-cablesim.iec60287-trace'] === trace);
  const thermalNetwork = optionalRecord(selectedCase.artifacts)['x-cablesim.thermal-network-rating'] === trace && !!trace;

  // When falling back to full-circuit simultaneous rating, the limiting cable MUST come
  // from the same simultaneous_rating record rather than a refused individual circuit_rating.
  const limitingCable = usingSimultaneous
    ? text(simultaneousRating.limiting_cable)
    : rating
      ? text(circuitRating?.limiting_cable) ||
        (noRating ? text(optionalRecord(trace?.operating).limiting_cable) : '')
      : text(optionalRecord(trace?.operating).limiting_cable);

  const scopedStates = selectedCircuitId
    ? states.filter((state) => text(state.circuit) === selectedCircuitId)
    : states;

  const operating = [...scopedStates].sort(
    (a, b) =>
      (numeric(b.conductor_temperature_c) ?? -Infinity) -
      (numeric(a.conductor_temperature_c) ?? -Infinity),
  )[0];

  const domainLoad = readSavedLoadFromDomain(
    run,
    selectedCase,
    selectedCircuitId,
    usingSimultaneous,
  );
  const scopedCableIds = new Set<string>([
    ...scopedStates.map((s) => text(s.entity)).filter(Boolean),
    ...domainLoad.circuitCableIds,
  ]);
  const ratingStates = Array.isArray(circuitRating?.cable_states) ? circuitRating.cable_states : [];
  for (const state of ratingStates.map(optionalRecord)) {
    if (text(state.entity)) scopedCableIds.add(text(state.entity));
  }
  // The scalar plugins publish these fixed output IDs even for renamed input cables.
  if ((scalarTrefoil || thermalNetwork) && selectedCircuitId === 'circuit/c1') {
    for (const phase of ['A', 'B', 'C']) scopedCableIds.add(`cable/c1-${phase}`);
  }
  const inCircuit = (entity: string) =>
    !selectedCircuitId || entity === selectedCircuitId || scopedCableIds.has(entity);
  const circuitRows = rows.filter((row) => inCircuit(row.entityId));

  const conductorRows = circuitRows.filter(
    (row) =>
      row.key === 'conductor_temperature' &&
      (row.case === 'operating' ||
        (thermalNetwork && !row.case && Array.isArray(optionalRecord(trace?.operating).temperatures_c))) &&
      row.value !== null,
  );

  // Hottest conductor and its margin MUST reflect actual operating results in the selected
  // scope, never the rating limitingCable (which only describes who reaches limit at ampacity).
  const hottestOperatingStateId =
    text(optionalRecord(trace?.operating).hottest_cable) || text(operating?.entity);
  const hottest = conductorRows.sort((a, b) => {
    const diff =
      (engineeringQuantity(b.key, b.value, b.unit).value ?? -Infinity) -
      (engineeringQuantity(a.key, a.value, a.unit).value ?? -Infinity);
    if (Math.abs(diff) > 1e-9) return diff;
    if (a.entityId === hottestOperatingStateId) return -1;
    if (b.entityId === hottestOperatingStateId) return 1;
    return 0;
  })[0];

  const goals = (Array.isArray(trace?.goal_checks) ? trace.goal_checks : []).map(optionalRecord);
  const soleRatedCircuit = !!rating && ratings.length === 1 && domainLoad.circuitCount <= 1 &&
    !states.some((state) => text(state.circuit) && text(state.circuit) !== selectedCircuitId) &&
    !rows.some((row) => row.key === 'ampacity' && row.entityId !== selectedCircuitId);
  const ratingGoals = goals.filter(
    (goal) =>
      goal.key === 'ampacity' &&
      goal.condition === (rating?.case || 'rating') &&
      (goal.entity === selectedCircuitId || (!goal.entity && soleRatedCircuit)),
  );
  const targetGoal = ratingGoals.find((goal) => goal.source === '研究目标电流');
  const loadGoal = ratingGoals.find((goal) => isSavedLoadGoalSource(text(goal.source)));
  const scopedTemperatureChecks = goals.filter(
    (goal) => goal.key === 'conductor_temperature' && goal.condition === 'operating' &&
      (goal.entity ? inCircuit(text(goal.entity)) : soleRatedCircuit || !selectedCircuitId),
  );
  const temperatureGoal =
    (hottest?.entityId
      ? scopedTemperatureChecks.find((goal) => text(goal.entity) === hottest.entityId)
      : undefined) ||
    [...scopedTemperatureChecks].sort(
      (a, b) => (numeric(a.margin) ?? Infinity) - (numeric(b.margin) ?? Infinity),
    )[0];

  // Saved operating load: take max phase/cable current for the selected circuit (or across
  // all circuits when using full-circuit simultaneous rating), matching backend main.py:219.
  const stateCurrents = (usingSimultaneous ? states : scopedStates)
    .map((s) => numeric(s.current_a))
    .filter((v): v is number => v !== null);

  let loadCurrent: number | null =
    stateCurrents.length > 0 ? Math.max(...stateCurrents) : domainLoad.loadCurrent;

  if (loadCurrent === null) {
    const currentRows = rows.filter(
      (row) =>
        row.key === 'x-cablesim.iec60287.current' &&
        row.value !== null &&
        (usingSimultaneous || inCircuit(row.entityId)),
    );
    if (currentRows.length > 0) {
      loadCurrent = Math.max(...currentRows.map((r) => r.value!));
    }
  }

  if (loadCurrent === null) {
    const savedLoadGoals = goals.filter(
      (g) =>
        g.key === 'ampacity' &&
        isSavedLoadGoalSource(text(g.source)) &&
        (usingSimultaneous ||
          !selectedCircuitId ||
          !g.entity ||
          text(g.entity) === selectedCircuitId),
    );
    const goalLoads = savedLoadGoals
      .map((g) => numeric(g.target))
      .filter((v): v is number => v !== null);
    if (goalLoads.length > 0) {
      loadCurrent = Math.max(...goalLoads);
    }
  }

  const limitingTempGoal = limitingCable
    ? scopedTemperatureChecks.find((goal) => text(goal.entity) === limitingCable)
    : undefined;
  const scalarLimit = scalarTrefoil
    ? circuitRows.find((row) => row.key === 'conductor_temperature' && !row.case && row.value !== null)
    : undefined;
  const scalarLimitC = scalarLimit
    ? engineeringQuantity(scalarLimit.key, scalarLimit.value, scalarLimit.unit).value
    : null;
  const limit = numeric(limitingTempGoal?.target) ?? numeric(temperatureGoal?.target) ??
    (scalarLimitC === null ? null : scalarLimitC + 273.15);
  const margin = numeric(temperatureGoal?.margin);
  const tempOverLimit =
    (margin !== null && margin < 0) ||
    scopedTemperatureChecks.some((goal) => goal.verdict === 'not_satisfied');
  const operatingErrorMsg = text(optionalRecord(optionalRecord(trace?.operating).error).message);

  // Scoped loss rows: locate (lossTargetEntity, lossTargetCase) independently before checking
  // sub-item completeness so a standalone saved losses.total is never dropped.
  const availableLossRows = circuitRows.filter(
    (r) =>
      r.value !== null &&
      isLossResultKey(r.key),
  );
  const fallbackLossEntity =
    availableLossRows.find((r) => r.case === 'operating')?.entityId ||
    availableLossRows.find((r) => r.case === 'rating')?.entityId ||
    availableLossRows[0]?.entityId ||
    '';

  const focusEntity =
    hottest?.entityId ||
    text(operating?.entity) ||
    (inCircuit(limitingCable) ? limitingCable : '') ||
    fallbackLossEntity ||
    '';

  const show = (key: string, value: number | null, unit: string) => {
    const display = engineeringQuantity(key, value, unit);
    return display.text + (display.unit === '—' ? '' : ' ' + display.unit);
  };
  const formatLoadAmp = (val: number) =>
    Math.abs(val - Math.round(val)) < 0.05
      ? `${formatNumber(val, 0)} A`
      : `${formatNumber(val, 1)} A`;

  const ratingPhase = text(optionalRecord(trace?.rating_components).phase);
  const limitingEntityText = limitingCable
    ? entityLabel(limitingCable)
    : rating && ratingPhase
      ? `${rating.entity} · ${ratingPhase}`
      : '';

  const loadRatioPct =
    loadCurrent !== null && ampacityVal !== null && ampacityVal > 0
      ? Math.round((loadCurrent / ampacityVal) * 100)
      : null;

  const studyTargetCurrent = numeric(targetGoal?.target);
  const targetUnavailable = targetGoal?.verdict === 'unavailable';

  const operatingOverload =
    (ampacityVal !== null && loadCurrent !== null && ampacityVal < loadCurrent) ||
    (!usingSimultaneous && loadGoal?.verdict === 'not_satisfied');

  const targetNotSatisfied = targetGoal?.verdict === 'not_satisfied';

  let primaryAlertText: string | undefined;
  if (tempOverLimit && targetNotSatisfied) {
    primaryAlertText = '温度超限 · 未达研究目标';
  } else if (tempOverLimit) {
    primaryAlertText = '温度超限';
  } else if (operatingOverload && targetNotSatisfied) {
    primaryAlertText = '运行过载 · 未达研究目标';
  } else if (operatingOverload) {
    primaryAlertText = '运行过载';
  } else if (targetNotSatisfied) {
    primaryAlertText = '未达研究目标';
  }

  const primaryLabel =
    limit !== null
      ? `允许电流 · 导体温限 ${Number((limit - 273.15).toFixed(1))} °C`
      : '允许电流';

  const loadRatioText = loadRatioPct !== null ? `负荷率 ${loadRatioPct}%` : undefined;
  const currentSublabelLines = [
    noRating && simultaneous ? '单回条件上限拒算（全回等负荷）' : '',
    limitingEntityText ? `由 ${limitingEntityText} 先到温限` : '',
    [loadCurrent !== null ? `当前负荷 ${formatLoadAmp(loadCurrent)}` : '', loadRatioText].filter(Boolean).join(' · '),
    studyTargetCurrent !== null ? `研究目标 ${formatLoadAmp(studyTargetCurrent)}` : '',
  ].filter(Boolean);

  const currentSublabel = crossing
    ? `降额前 ${show('ampacity', numeric(crossing.baseline_current_a), 'A')} · 系数 ${formatNumber(numeric(crossing.derating_factor), 3)}`
      : noRating && !simultaneous
      ? rating?.reason || '未求得正允许电流'
      : currentSublabelLines.length > 0
        ? currentSublabelLines.join(' · ')
        : effectiveAmpacity?.conditionLabel
          ? displayName(effectiveAmpacity.conditionLabel)
          : undefined;

  const currentSublabelTail = targetUnavailable
    ? '目标校核不可用'
    : !crossing && !(noRating && !simultaneous) ? loadRatioText : undefined;

  // Card 4: Total loss — independently resolve (lossTargetEntity, lossTargetCase) and check
  // same-entity, same-case losses.total FIRST before inspecting sub-item breakdown completeness.
  const lossTargetEntity =
    (focusEntity && availableLossRows.some((r) => r.entityId === focusEntity)
      ? focusEntity
      : fallbackLossEntity) || focusEntity;
  const entityLossRows = lossTargetEntity
    ? rows.filter(
        (r) => r.entityId === lossTargetEntity && r.value !== null && isLossResultKey(r.key),
      )
    : [];
  const lossTargetCase = entityLossRows.some((r) => r.case === 'operating')
    ? 'operating'
    : entityLossRows.some((r) => r.case === 'rating')
      ? 'rating'
      : entityLossRows[0]?.case ?? '';

  const totalLossRow = lossTargetEntity
    ? rows.find(
        (row) =>
          row.key === 'losses.total' &&
          row.entityId === lossTargetEntity &&
          row.case === lossTargetCase &&
          row.value !== null,
      )
    : undefined;

  const scopedCase = { ...selectedCase, results: Array.isArray(selectedCase.results)
    ? selectedCase.results.filter((row) => inCircuit(text(optionalRecord(row).entity)))
    : [] };
  const breakdowns = extractResultBreakdowns(scopedCase, focusEntity || undefined);
  const lossBreakdownForTarget =
    lossTargetEntity && lossTargetEntity !== focusEntity
      ? extractResultBreakdowns(scopedCase, lossTargetEntity).losses
      : breakdowns.losses;

  let lossCardLabel = '总损耗';
  let lossCardValue: number | null = null;
  const lossCardUnit = totalLossRow?.unit || 'W/m';

  if (totalLossRow && totalLossRow.value !== null) {
    lossCardLabel = '总损耗';
    lossCardValue = totalLossRow.value;
  } else if (
    lossBreakdownForTarget.available &&
    (!lossTargetEntity || lossBreakdownForTarget.entity === lossTargetEntity) &&
    (!lossTargetCase || lossBreakdownForTarget.caseName === lossTargetCase)
  ) {
    if (lossBreakdownForTarget.complete) {
      lossCardLabel = '总损耗';
      lossCardValue = lossBreakdownForTarget.total;
    } else {
      lossCardLabel = '已知分项小计';
      lossCardValue = lossBreakdownForTarget.subtotal;
    }
  }

  const kpiCards: StudyKpiMetric[] = [
    {
      id: 'ampacity',
      label: primaryLabel,
      value: ampacityVal,
      unit: effectiveAmpacity?.unit || 'A',
      quantity: 'ampacity',
      primary: true,
      alertText: primaryAlertText,
      sublabel: currentSublabel,
      sublabelTail: currentSublabelTail,
      sublabelLines: !crossing && !(noRating && !simultaneous) ? currentSublabelLines.slice(0, 2) : undefined,
      sourceLabel: loadRatioPct !== null ? RESULT_SOURCE_LABELS.savedLoadAndAmpacity : undefined,
    },
    {
      id: 'conductor_temperature',
      label: '导体最高温度',
      value: hottest?.value ?? null,
      textValue: !hottest ? '未输出' : undefined,
      unit: hottest?.unit || 'K',
      quantity: 'conductor_temperature',
      temperatureLimitC: hottest && numeric(temperatureGoal?.target) !== null
        && (text(temperatureGoal?.entity) === hottest.entityId || !temperatureGoal?.entity && soleRatedCircuit)
        ? Number(temperatureGoal!.target) - 273.15 : undefined,
      sublabel: !hottest ? operatingErrorMsg || undefined : undefined,
    },
    {
      id: 'temperature_margin',
      label: '距温限',
      value: margin,
      textValue: margin === null ? '未输出' : undefined,
      unit: 'K',
      precision: 1,
      sublabel: margin === null ? text(temperatureGoal?.reason) || undefined : undefined,
    },
    {
      id: 'total_loss',
      label: lossCardLabel,
      value: lossCardValue,
      textValue: lossCardValue === null ? '未输出' : undefined,
      unit: lossCardUnit,
      precision: 2,
      sourceLabel: breakdowns.losses.available
        ? resultBreakdownSourceLabel('loss', breakdowns.losses.savedTotal)
        : undefined,
    },
  ];

  return {
    rows: rows.filter((row) => {
      if (/temperature|loss|factor|lambda/.test(row.key) || row.unit === 'W/m') {
        return inCircuit(row.entityId) && !(scalarTrefoil && row.key === 'conductor_temperature' && !row.case);
      }
      return true;
    }),
    ratings,
    rating,
    hottest,
    selectedCircuitId,
    usingSimultaneous,
    limitingCable,
    focusEntity,
    loadCurrent,
    studyTargetCurrent,
    loadRatioPct,
    operatingOverload,
    targetNotSatisfied,
    tempOverLimit,
    kpiCards,
    breakdowns,
  };
}
