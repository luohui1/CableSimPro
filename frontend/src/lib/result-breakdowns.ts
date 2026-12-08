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

export const RESULT_SOURCE_LABELS = {
  savedParts: '由保存分项合计',
  savedLoadAndAmpacity: '由保存负荷与载流量计算',
  sweepPoints: '由扫描点估算',
} as const;

export function resultBreakdownSourceLabel(
  kind: 'thermal' | 'loss',
  savedTotal?: number | null,
): string | undefined {
  return kind === 'thermal' || savedTotal == null
    ? RESULT_SOURCE_LABELS.savedParts
    : undefined;
}

export type ThermalSegment = {
  id: 't1' | 't2' | 't3' | 't4';
  label: string;
  shortLabel: string;
  value: number | null;
  singleCableValue?: number | null;
  note?: string;
};

export type ThermalBreakdown =
  | {
      available: true;
      entity: string;
      caseName: string;
      basis: string;
      complete: boolean;
      totalLabel: 'Σ' | '已知分项小计';
      total: number;
      subtotal: number;
      segments: ThermalSegment[];
    }
  | {
      available: false;
      missing: string[];
      reason?: string;
    };

export type LossItem = {
  id: 'conductor' | 'dielectric' | 'sheath' | 'armour';
  label: string;
  value: number | null;
  note?: string;
};

export type LossBreakdown =
  | {
      available: true;
      entity: string;
      caseName: string;
      basis: string;
      complete: boolean;
      totalLabel: 'Σ' | '已知分项小计';
      total: number;
      subtotal: number;
      savedTotal: number | null;
      maxItem: number;
      items: LossItem[];
    }
  | {
      available: false;
      missing: string[];
      reason?: string;
    };

function pickCaseForEntity(
  rawResults: Record<string, unknown>[],
  entity: string,
  predicate: (key: string) => boolean,
): string {
  if (!entity) return '';
  const entityRows = rawResults.filter(
    (r) => text(r.entity) === entity && text(r.status) === 'available' && predicate(text(r.key)),
  );
  if (entityRows.some((r) => text(r.case) === 'operating')) return 'operating';
  if (entityRows.some((r) => text(r.case) === 'rating')) return 'rating';
  return entityRows.length > 0 ? text(entityRows[0].case) : '';
}

function findCableStateForCase(
  trace: Record<string, unknown>,
  entity: string,
  caseName: string,
): Record<string, unknown> | undefined {
  if (!entity) return undefined;
  if (caseName === 'operating') {
    const operatingStates = Array.isArray(optionalRecord(trace.operating).cable_states)
      ? (optionalRecord(trace.operating).cable_states as unknown[]).map(optionalRecord)
      : [];
    return operatingStates.find((s) => text(s.entity) === entity);
  }
  if (caseName === 'rating') {
    const circuitRatings = Array.isArray(trace.circuit_ratings)
      ? (trace.circuit_ratings as unknown[]).map(optionalRecord)
      : [];
    for (const rated of circuitRatings) {
      const states = Array.isArray(rated.cable_states)
        ? (rated.cable_states as unknown[]).map(optionalRecord)
        : [];
      const matched = states.find((s) => text(s.entity) === entity);
      if (matched) return matched;
    }
    return undefined;
  }
  if (caseName === 'rating-simultaneous') {
    const simultaneousStates = Array.isArray(optionalRecord(trace.simultaneous_rating).cable_states)
      ? (optionalRecord(trace.simultaneous_rating).cable_states as unknown[]).map(optionalRecord)
      : [];
    return simultaneousStates.find((s) => text(s.entity) === entity);
  }
  return undefined;
}

export function extractResultBreakdowns(
  selectedCase: Record<string, unknown>,
  preferredEntity?: string,
): { thermal: ThermalBreakdown; losses: LossBreakdown } {
  const rawResults = (Array.isArray(selectedCase.results) ? selectedCase.results : []).map(optionalRecord);
  const artifacts = optionalRecord(selectedCase.artifacts);
  const trace =
    Object.values(artifacts)
      .map(optionalRecord)
      .find(
        (item) =>
          item.operating !== undefined ||
          item.rating_components !== undefined ||
          item.schema === 'cablesim.iec60287.group-trace/1' ||
          item.method === 'cablesim.iec60287.single-core-trefoil-buried',
      ) ?? {};
  const operating = optionalRecord(trace.operating);
  const operatingError = text(optionalRecord(operating.error).message);
  const ratingComponents = optionalRecord(trace.rating_components);
  const isGroupTrace = text(trace.schema) === 'cablesim.iec60287.group-trace/1';
  const isScalarTrefoilTrace =
    text(trace.method) === 'cablesim.iec60287.single-core-trefoil-buried' ||
    (!isGroupTrace && Array.isArray(trace.history));

  const focusEntity =
    preferredEntity ||
    [
      text(operating.limiting_cable),
      text(operating.hottest_cable),
      ...rawResults
        .filter(
          (r) =>
            r.status === 'available' &&
            (text(r.key).startsWith('thermal_resistance.') ||
              text(r.key).startsWith('x-cablesim.iec60287.thermal_resistance.') ||
              text(r.key).startsWith('losses.') ||
              text(r.key) === 'x-cablesim.iec60287.losses.armour'),
        )
        .map((r) => text(r.entity)),
    ].find(Boolean) ||
    '';

  function lookupExact(entity: string, caseName: string, key: string): number | null {
    if (!entity) return null;
    const matched = rawResults.find(
      (r) =>
        text(r.entity) === entity &&
        text(r.case) === caseName &&
        text(r.key) === key &&
        text(r.status) === 'available',
    );
    return matched ? numeric(matched.value) : null;
  }

  // 1. Thermal Resistance Breakdown (T1 - T4, unit K*m/W)
  const thermalCase = pickCaseForEntity(
    rawResults,
    focusEntity,
    (key) =>
      key.startsWith('thermal_resistance.') ||
      key.startsWith('x-cablesim.iec60287.thermal_resistance.') ||
      key === 'x-cablesim.iec60287.temperature_rise.mutual',
  );
  const resT1 = lookupExact(focusEntity, thermalCase, 'thermal_resistance.insulation');
  const resT2 =
    lookupExact(focusEntity, thermalCase, 'x-cablesim.iec60287.thermal_resistance.bedding') ??
    lookupExact(focusEntity, thermalCase, 'thermal_resistance.bedding');
  const resT3 = lookupExact(focusEntity, thermalCase, 'thermal_resistance.oversheath');
  const resExt = lookupExact(focusEntity, thermalCase, 'thermal_resistance.external');
  const resDuctAir = lookupExact(focusEntity, thermalCase, 'x-cablesim.iec60287.thermal_resistance.duct_air');
  const resDuctWall = lookupExact(focusEntity, thermalCase, 'x-cablesim.iec60287.thermal_resistance.duct_wall');
  const resMutualRise = lookupExact(
    focusEntity,
    thermalCase,
    'x-cablesim.iec60287.temperature_rise.mutual',
  );

  const rcT1 = numeric(ratingComponents.t1_k_m_w);
  const rcT2 = numeric(ratingComponents.t2_k_m_w);
  const rcT3 = numeric(ratingComponents.t3_k_m_w);
  const rcT4 = numeric(ratingComponents.t4_k_m_w);

  // Case-scoped trace lookups: never read rating cable_states for operating T4 or vice versa,
  // and always preserve an already-saved same-case result row before consulting same-case trace.
  const ratingThermalState = findCableStateForCase(trace, focusEntity, 'rating');
  const ratingResExt = lookupExact(focusEntity, 'rating', 'thermal_resistance.external');
  const ratingResDuctAir = lookupExact(
    focusEntity,
    'rating',
    'x-cablesim.iec60287.thermal_resistance.duct_air',
  );
  const ratingResDuctWall = lookupExact(
    focusEntity,
    'rating',
    'x-cablesim.iec60287.thermal_resistance.duct_wall',
  );
  const ratingResMutualRise = lookupExact(
    focusEntity,
    'rating',
    'x-cablesim.iec60287.temperature_rise.mutual',
  );
  const ratingStateSelfSoil = numeric(ratingThermalState?.t4_self_soil_k_m_w);
  const ratingStateDuctAir = numeric(ratingThermalState?.t4_air_gap_k_m_w);
  const ratingStateDuctWall = numeric(ratingThermalState?.t4_wall_k_m_w);
  const hasExplicitRatingSelfT4 =
    !isScalarTrefoilTrace &&
    (ratingStateSelfSoil !== null ||
      (isGroupTrace && ratingResExt !== null) ||
      ratingResMutualRise !== null);
  const explicitRatingSingleCableT4 =
    hasExplicitRatingSelfT4 && (ratingResExt !== null || ratingStateSelfSoil !== null)
      ? (ratingResExt ?? ratingStateSelfSoil!) +
        (ratingResDuctAir ?? ratingStateDuctAir ?? 0) +
        (ratingResDuctWall ?? ratingStateDuctWall ?? 0)
      : null;

  const thermalState = findCableStateForCase(trace, focusEntity, thermalCase);
  const stateSelfSoil = numeric(thermalState?.t4_self_soil_k_m_w);
  const stateDuctAir = numeric(thermalState?.t4_air_gap_k_m_w);
  const stateDuctWall = numeric(thermalState?.t4_wall_k_m_w);
  const hasExplicitCaseSelfT4 =
    !isScalarTrefoilTrace &&
    (stateSelfSoil !== null || (isGroupTrace && resExt !== null) || resMutualRise !== null);
  const explicitCaseSingleCableT4 =
    hasExplicitCaseSelfT4 && (resExt !== null || stateSelfSoil !== null)
      ? (resExt ?? stateSelfSoil!) +
        (resDuctAir ?? stateDuctAir ?? 0) +
        (resDuctWall ?? stateDuctWall ?? 0)
      : null;

  const ductAirVal = resDuctAir ?? stateDuctAir;
  const ductWallVal = resDuctWall ?? stateDuctWall;
  const hasDuct =
    (ductAirVal !== null && ductAirVal > 0) || (ductWallVal !== null && ductWallVal > 0);

  let thermal: ThermalBreakdown;
  if (rcT1 !== null && rcT3 !== null && rcT4 !== null) {
    // Formula values come directly from rating_components (rating case).
    const cT1 = rcT1;
    const cT2 = rcT2;
    const cT3 = rcT3;
    const cT4 = rcT4;
    const complete = cT2 !== null;
    const subtotal = cT1 + (cT2 ?? 0) + cT3 + cT4;
    const t4Note =
      explicitRatingSingleCableT4 !== null
        ? `公式代入 T4（含互热）：${cT4.toFixed(3)} K·m/W · 单根外部 T4：${explicitRatingSingleCableT4.toFixed(3)} K·m/W`
        : '公式实际代入外部热阻（含互热）';
    thermal =
      subtotal > 0
        ? {
            available: true,
            entity: focusEntity || text(ratingComponents.phase),
            caseName: 'rating',
            basis: '额定工况',
            complete,
            totalLabel: complete ? 'Σ' : '已知分项小计',
            total: subtotal,
            subtotal,
            segments: [
              { id: 't1', shortLabel: 'T1', label: 'T1 绝缘', value: cT1 },
              {
                id: 't2',
                shortLabel: 'T2',
                label: 'T2 内衬',
                value: cT2,
                note: cT2 === 0 ? '无铠装内衬' : undefined,
              },
              { id: 't3', shortLabel: 'T3', label: 'T3 外护套', value: cT3 },
              {
                id: 't4',
                shortLabel: 'T4',
                label: 'T4 外部·含互热',
                value: cT4,
                singleCableValue: explicitRatingSingleCableT4,
                note: t4Note,
              },
            ],
          }
        : { available: false, missing: ['有效非零热阻 T1–T4'] };
  } else {
    const extT4 =
      resExt !== null
        ? resExt + (resDuctAir ?? stateDuctAir ?? 0) + (resDuctWall ?? stateDuctWall ?? 0)
        : explicitCaseSingleCableT4;
    if (resT1 !== null && resT3 !== null && extT4 !== null) {
      const t2Val = resT2;
      const complete = t2Val !== null;
      const subtotal = resT1 + (t2Val ?? 0) + resT3 + extT4;
      const t4Label = isScalarTrefoilTrace ? 'T4 外部·含互热' : 'T4 外部';
      const t4Note = isScalarTrefoilTrace
        ? '公式实际代入外部热阻（含互热）'
        : explicitCaseSingleCableT4 !== null
          ? hasDuct
            ? '单根外部热阻（含管内空气、管壁与土壤）'
            : '单根周围介质自热阻'
          : undefined;
      thermal =
        subtotal > 0
          ? {
              available: true,
              entity: focusEntity,
              caseName: thermalCase,
              basis: thermalCase === 'operating' ? '运行工况' : '额定工况',
              complete,
              totalLabel: complete ? 'Σ' : '已知分项小计',
              total: subtotal,
              subtotal,
              segments: [
                { id: 't1', shortLabel: 'T1', label: 'T1 绝缘', value: resT1 },
                {
                  id: 't2',
                  shortLabel: 'T2',
                  label: 'T2 内衬',
                  value: t2Val,
                  note: t2Val === 0 ? '无铠装内衬' : undefined,
                },
                { id: 't3', shortLabel: 'T3', label: 'T3 外护套', value: resT3 },
                {
                  id: 't4',
                  shortLabel: 'T4',
                  label: t4Label,
                  value: extT4,
                  singleCableValue: explicitCaseSingleCableT4,
                  note: t4Note,
                },
              ],
            }
          : { available: false, missing: ['有效非零热阻 T1–T4'] };
    } else {
      const missing: string[] = [];
      if (resT1 === null && rcT1 === null) missing.push('T1 绝缘热阻');
      if (resT3 === null && rcT3 === null) missing.push('T3 外护套热阻');
      if (extT4 === null && rcT4 === null) missing.push('T4 外部热阻');
      thermal = {
        available: false,
        missing,
        reason: operatingError || undefined,
      };
    }
  }

  // 2. Losses Breakdown (导体 / 护套 / 介质 / 铠装, unit W/m)
  // Strictly look up by entity + case + key; never fall back across entities or cases.
  const lossCase = pickCaseForEntity(
    rawResults,
    focusEntity,
    (key) =>
      key.startsWith('losses.') ||
      key === 'x-cablesim.iec60287.losses.armour' ||
      key === 'x-cablesim.iec60287.loss_factor.armour',
  );
  const wConductor = lookupExact(focusEntity, lossCase, 'losses.conductor');
  const wDielectric = lookupExact(focusEntity, lossCase, 'losses.dielectric');
  const wSheath = lookupExact(focusEntity, lossCase, 'losses.sheath');
  const wArmour =
    lookupExact(focusEntity, lossCase, 'x-cablesim.iec60287.losses.armour') ??
    lookupExact(focusEntity, lossCase, 'losses.armour');
  const wSavedTotal = lookupExact(focusEntity, lossCase, 'losses.total');
  const lossFactorArmour =
    lookupExact(focusEntity, lossCase, 'x-cablesim.iec60287.loss_factor.armour') ??
    lookupExact(focusEntity, lossCase, 'loss_factor.armour');

  let losses: LossBreakdown;
  if (wConductor !== null && wDielectric !== null && wSheath !== null) {
    const lossState = findCableStateForCase(trace, focusEntity, lossCase);
    const stateLambda2 = numeric(lossState?.lambda2);
    const rcEntity = text(ratingComponents.entity);
    const ratingComponentsSameCaseAndEntity =
      (lossCase === 'rating' || lossCase === '') &&
      (!rcEntity || rcEntity === focusEntity);
    const armourExplicitZero =
      wArmour === null &&
      (lossFactorArmour === 0 ||
        stateLambda2 === 0 ||
        (ratingComponentsSameCaseAndEntity && numeric(ratingComponents.lambda2) === 0));
    const armourVal = wArmour !== null ? wArmour : armourExplicitZero ? 0 : null;
    const complete = armourVal !== null;
    const subtotal = wConductor + wSheath + wDielectric + (armourVal ?? 0);
    const total = wSavedTotal ?? subtotal;
    const maxItem = Math.max(wConductor, wSheath, wDielectric, armourVal ?? 0, 1e-6);
    losses = {
      available: true,
      entity: focusEntity,
      caseName: lossCase,
      basis: lossCase === 'operating' ? '运行工况' : '额定工况',
      complete,
      totalLabel: complete ? 'Σ' : '已知分项小计',
      total,
      subtotal,
      savedTotal: wSavedTotal,
      maxItem,
      items: [
        { id: 'conductor', label: '导体', value: wConductor },
        { id: 'sheath', label: '护套', value: wSheath },
        { id: 'dielectric', label: '介质', value: wDielectric },
        {
          id: 'armour',
          label: '铠装',
          value: armourVal,
          note: armourExplicitZero ? '无铠装' : undefined,
        },
      ],
    };
  } else {
    const missing: string[] = [];
    if (wConductor === null) missing.push('导体损耗');
    if (wDielectric === null) missing.push('介质损耗');
    if (wSheath === null) missing.push('护套损耗');
    losses = {
      available: false,
      missing,
      reason: operatingError || undefined,
    };
  }

  return { thermal, losses };
}
