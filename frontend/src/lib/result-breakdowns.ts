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

export type ThermalSegment = {
  id: 't1' | 't2' | 't3' | 't4';
  label: string;
  shortLabel: string;
  value: number | null;
  note?: string;
};

export type ThermalBreakdown =
  | {
      available: true;
      entity: string;
      basis: string;
      total: number;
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
      basis: string;
      total: number;
      maxItem: number;
      items: LossItem[];
    }
  | {
      available: false;
      missing: string[];
      reason?: string;
    };

export function extractResultBreakdowns(
  selectedCase: Record<string, unknown>,
  preferredEntity?: string,
): { thermal: ThermalBreakdown; losses: LossBreakdown } {
  const rawResults = (Array.isArray(selectedCase.results) ? selectedCase.results : []).map(optionalRecord);
  const artifacts = optionalRecord(selectedCase.artifacts);
  const trace =
    Object.values(artifacts)
      .map(optionalRecord)
      .find((item) => item.operating !== undefined || item.rating_components !== undefined) ?? {};
  const operating = optionalRecord(trace.operating);
  const operatingError = text(optionalRecord(operating.error).message);
  const ratingComponents = optionalRecord(trace.rating_components);

  const entityCandidates = [
    preferredEntity || '',
    text(operating.limiting_cable),
    text(operating.hottest_cable),
    ...rawResults
      .filter(
        (r) =>
          r.status === 'available' &&
          (text(r.key).startsWith('thermal_resistance.') || text(r.key).startsWith('losses.')),
      )
      .map((r) => text(r.entity)),
  ].filter(Boolean);
  const focusEntity = entityCandidates[0] || '';

  function lookupAvailable(key: string, entity: string): number | null {
    const matched = rawResults.find(
      (r) =>
        text(r.key) === key &&
        (!entity || text(r.entity) === entity) &&
        text(r.status) === 'available',
    );
    return matched ? numeric(matched.value) : null;
  }

  // 1. Thermal Resistance Breakdown (T1 - T4, unit K*m/W)
  const resT1 = focusEntity ? lookupAvailable('thermal_resistance.insulation', focusEntity) : null;
  const resT2 = focusEntity ? lookupAvailable('x-cablesim.iec60287.thermal_resistance.bedding', focusEntity) : null;
  const resT3 = focusEntity ? lookupAvailable('thermal_resistance.oversheath', focusEntity) : null;
  const resExt = focusEntity ? lookupAvailable('thermal_resistance.external', focusEntity) : null;
  const resDuctAir = focusEntity ? lookupAvailable('x-cablesim.iec60287.thermal_resistance.duct_air', focusEntity) : null;
  const resDuctWall = focusEntity ? lookupAvailable('x-cablesim.iec60287.thermal_resistance.duct_wall', focusEntity) : null;

  let thermal: ThermalBreakdown;
  if (resT1 !== null && resT3 !== null && resExt !== null) {
    const hasDuct = (resDuctAir !== null && resDuctAir > 0) || (resDuctWall !== null && resDuctWall > 0);
    const t4Total = resExt + (resDuctAir ?? 0) + (resDuctWall ?? 0);
    const t2Val = resT2 !== null ? resT2 : numeric(ratingComponents.t2_k_m_w) === 0 ? 0 : null;
    const total = resT1 + (t2Val ?? 0) + resT3 + t4Total;
    const hasOperatingCase = rawResults.some(
      (r) => text(r.entity) === focusEntity && text(r.key) === 'thermal_resistance.insulation' && text(r.case) === 'operating',
    );
    thermal =
      total > 0
        ? {
            available: true,
            entity: focusEntity,
            basis: hasOperatingCase ? '运行工况' : '额定工况',
            total,
            segments: [
              { id: 't1', shortLabel: 'T1', label: 'T1 绝缘', value: resT1 },
              {
                id: 't2',
                shortLabel: 'T2',
                label: 'T2 内衬',
                value: t2Val,
                note: t2Val === null ? '无内衬层' : t2Val === 0 ? '无铠装内衬' : undefined,
              },
              { id: 't3', shortLabel: 'T3', label: 'T3 外护套', value: resT3 },
              {
                id: 't4',
                shortLabel: 'T4',
                label: 'T4 外部',
                value: t4Total,
                note: hasDuct ? '含管内空气、管壁与土壤' : '周围介质自热阻',
              },
            ],
          }
        : { available: false, missing: ['有效非零热阻 T1–T4'] };
  } else if (
    numeric(ratingComponents.t1_k_m_w) !== null &&
    numeric(ratingComponents.t3_k_m_w) !== null &&
    numeric(ratingComponents.t4_k_m_w) !== null
  ) {
    const cT1 = numeric(ratingComponents.t1_k_m_w)!;
    const cT2 = numeric(ratingComponents.t2_k_m_w);
    const cT3 = numeric(ratingComponents.t3_k_m_w)!;
    const cT4 = numeric(ratingComponents.t4_k_m_w)!;
    const total = cT1 + (cT2 ?? 0) + cT3 + cT4;
    thermal =
      total > 0
        ? {
            available: true,
            entity: focusEntity || text(ratingComponents.phase),
            basis: '额定工况',
            total,
            segments: [
              { id: 't1', shortLabel: 'T1', label: 'T1 绝缘', value: cT1 },
              {
                id: 't2',
                shortLabel: 'T2',
                label: 'T2 内衬',
                value: cT2,
                note: cT2 === 0 ? '无铠装内衬' : cT2 === null ? '未输出' : undefined,
              },
              { id: 't3', shortLabel: 'T3', label: 'T3 外护套', value: cT3 },
              { id: 't4', shortLabel: 'T4', label: 'T4 外部', value: cT4 },
            ],
          }
        : { available: false, missing: ['有效非零热阻 T1–T4'] };
  } else {
    const missing: string[] = [];
    if (resT1 === null) missing.push('T1 绝缘热阻');
    if (resT3 === null) missing.push('T3 外护套热阻');
    if (resExt === null) missing.push('T4 外部热阻');
    thermal = {
      available: false,
      missing,
      reason: operatingError || undefined,
    };
  }

  // 2. Losses Breakdown (导体 / 介质 / 护套 / 铠装, unit W/m)
  const wConductor = focusEntity ? lookupAvailable('losses.conductor', focusEntity) : null;
  const wDielectric = focusEntity ? lookupAvailable('losses.dielectric', focusEntity) : null;
  const wSheath = focusEntity ? lookupAvailable('losses.sheath', focusEntity) : null;
  const wArmour =
    (focusEntity ? lookupAvailable('x-cablesim.iec60287.losses.armour', focusEntity) : null) ??
    lookupAvailable('x-cablesim.iec60287.losses.armour', '');
  const wTotal = focusEntity ? lookupAvailable('losses.total', focusEntity) : null;

  let losses: LossBreakdown;
  if (wConductor !== null && wDielectric !== null && wSheath !== null) {
    const armourExplicitZero = wArmour === null && numeric(ratingComponents.lambda2) === 0;
    const armourVal = wArmour !== null ? wArmour : armourExplicitZero ? 0 : null;
    const computedSum = wConductor + wDielectric + wSheath + (armourVal ?? 0);
    const total = wTotal ?? computedSum;
    const maxItem = Math.max(wConductor, wDielectric, wSheath, armourVal ?? 0, 1e-6);
    const hasOperatingLoss = rawResults.some(
      (r) => text(r.entity) === focusEntity && text(r.key) === 'losses.conductor' && text(r.case) === 'operating',
    );
    losses = {
      available: true,
      entity: focusEntity,
      basis: hasOperatingLoss ? '运行工况' : '额定工况',
      total,
      maxItem,
      items: [
        { id: 'conductor', label: '导体', value: wConductor },
        { id: 'dielectric', label: '介质', value: wDielectric },
        { id: 'sheath', label: '护套', value: wSheath },
        {
          id: 'armour',
          label: '铠装',
          value: armourVal,
          note: armourVal === null ? '无铠装输出' : armourExplicitZero ? '无铠装' : undefined,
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
