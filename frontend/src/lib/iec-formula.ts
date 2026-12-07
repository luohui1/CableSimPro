function optionalRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function numeric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export const SYMBOLIC_IEC_60287_LATEX = String.raw`I = \sqrt{\frac{\Delta\theta - W_{\mathrm{d}}\left[0.5\,T_1 + n\left(T_2 + T_3 + T_4\right)\right]}{R\left[T_1 + n\left(1 + \lambda_1\right)T_2 + n\left(1 + \lambda_1 + \lambda_2\right)\left(T_3 + T_4\right)\right]}}`;

export type FormulaPresentation = {
  symbolicLatex: string;
  substitutionLatex: string | null;
  missingTerms: string[];
  note?: string;
};

export function texNumber(value: number, precision = 3): string {
  if (!Number.isFinite(value)) return '0';
  if (value === 0) return '0';
  const abs = Math.abs(value);
  if (abs < 1e-3 || abs >= 1e5) {
    const [mantissa, exp] = value.toExponential(precision).split('e');
    const cleanExp = Number(exp);
    const cleanMantissa = Number(mantissa).toString();
    return `${cleanMantissa} \\times 10^{${cleanExp}}`;
  }
  const rounded = Number(value.toPrecision(Math.max(precision, 3)));
  return rounded.toString();
}

const REQUIRED_COMPONENT_FIELDS: [string, string][] = [
  ['ampacity_a', 'I（允许电流）'],
  ['temperature_headroom_k', 'Δθ（允许温升）'],
  ['dielectric_loss_w_m', 'Wd（介质损耗）'],
  ['ac_resistance_ohm_m', 'R（导体交流电阻）'],
  ['lambda1', 'λ1（护套损耗因子）'],
  ['lambda2', 'λ2（铠装损耗因子）'],
  ['t1_k_m_w', 'T1（绝缘热阻）'],
  ['t2_k_m_w', 'T2（内衬热阻）'],
  ['t3_k_m_w', 'T3（外护套热阻）'],
  ['t4_k_m_w', 'T4（外部热阻）'],
];

/**
 * Build IEC 60287-1-1 Clause 4.2.1 Eq.(1) symbolic & substituted LaTeX.
 * Strictly uses only quantities already present in saved run output; if any
 * required scalar term is absent or non-applicable, substitutionLatex is null.
 */
export function buildIec60287Formula(caseRow: Record<string, unknown>): FormulaPresentation {
  const artifacts = optionalRecord(caseRow.artifacts);
  const trace = optionalRecord(artifacts['x-cablesim.iec60287-trace']);
  const rc = optionalRecord(trace.rating_components);

  if (!Object.keys(rc).length) {
    const missing: string[] = [];
    const results = (Array.isArray(caseRow.results) ? caseRow.results : []).map(optionalRecord);
    const hasKey = (k: string) =>
      results.some((r) => r.key === k && r.status === 'available' && numeric(r.value) !== null);
    if (!hasKey('ampacity')) missing.push('I（允许电流）');
    missing.push('Δθ（允许温升）');
    if (!hasKey('losses.dielectric')) missing.push('Wd（介质损耗）');
    if (!hasKey('ac_resistance')) missing.push('R（导体交流电阻）');
    if (!hasKey('loss_factor.sheath')) missing.push('λ1（护套损耗因子）');
    if (!hasKey('x-cablesim.iec60287.loss_factor.armour')) missing.push('λ2（铠装损耗因子）');
    if (!hasKey('thermal_resistance.insulation')) missing.push('T1（绝缘热阻）');
    if (!hasKey('x-cablesim.iec60287.thermal_resistance.bedding')) missing.push('T2（内衬热阻）');
    if (!hasKey('thermal_resistance.oversheath')) missing.push('T3（外护套热阻）');
    if (!hasKey('thermal_resistance.external')) missing.push('T4（等效外部热阻）');
    return {
      symbolicLatex: SYMBOLIC_IEC_60287_LATEX,
      substitutionLatex: null,
      missingTerms: missing,
      note: '当前工况未输出单回路等效分项（如含多电缆不等互热矩阵或仅求运行温度），仅显示标准符号式。',
    };
  }

  const corrugated = Array.isArray(trace.corrugated_sheaths) && trace.corrugated_sheaths.length > 0;
  const metalResistance = numeric(rc.metal_k_m_w);
  if (metalResistance !== null && metalResistance > 0) {
    return {
      symbolicLatex: SYMBOLIC_IEC_60287_LATEX,
      substitutionLatex: null,
      missingTerms: ['金属层附加热阻项'],
      note: '当前结构含金属层附加热阻项，不强套基础标量式代入。',
    };
  }

  const missing: string[] = [];
  for (const [field, label] of REQUIRED_COMPONENT_FIELDS) {
    if (corrugated && field === 'dielectric_loss_w_m') continue;
    if (numeric(rc[field]) === null) missing.push(label);
  }
  const dielectricRiseK = numeric(rc.dielectric_rise_k);
  if (corrugated && dielectricRiseK === null) {
    missing.push('Δθd（含缓冲层的介质损耗温升）');
  }
  if (missing.length > 0) {
    return {
      symbolicLatex: SYMBOLIC_IEC_60287_LATEX,
      substitutionLatex: null,
      missingTerms: missing,
    };
  }

  const I = numeric(rc.ampacity_a)!;
  const dTheta = numeric(rc.temperature_headroom_k)!;
  const Wd = numeric(rc.dielectric_loss_w_m);
  const R = numeric(rc.ac_resistance_ohm_m)!;
  const l1 = numeric(rc.lambda1)!;
  const l2 = numeric(rc.lambda2)!;
  const t1 = numeric(rc.t1_k_m_w)!;
  const t2 = numeric(rc.t2_k_m_w)!;
  const t3 = numeric(rc.t3_k_m_w)!;
  const t4 = numeric(rc.t4_k_m_w)!;

  const sR = texNumber(R, 3);
  const sT1 = texNumber(t1, 3);
  const sT2 = texNumber(t2, 3);
  const sT3 = texNumber(t3, 3);
  const sT4 = texNumber(t4, 3);
  const sL1 = texNumber(l1, 3);
  const sL2 = texNumber(l2, 3);
  const sDTheta = dTheta.toFixed(1);
  const sI = I.toFixed(1);

  const numerator = corrugated
    ? `${sDTheta} - ${texNumber(dielectricRiseK!, 3)}`
    : `${sDTheta} - ${texNumber(Wd!, 3)} \\times \\left[0.5 \\times ${sT1} + 1 \\times \\left(${sT2} + ${sT3} + ${sT4}\\right)\\right]`;
  const denominator = `${sR} \\times \\left[${sT1} + 1 \\times \\left(1 + ${sL1}\\right) \\times ${sT2} + 1 \\times \\left(1 + ${sL1} + ${sL2}\\right) \\times \\left(${sT3} + ${sT4}\\right)\\right]`;

  return {
    symbolicLatex: SYMBOLIC_IEC_60287_LATEX,
    substitutionLatex: String.raw`I = \sqrt{\frac{${numerator}}{${denominator}}} = ${sI}\;\mathrm{A}`,
    missingTerms: [],
    note: corrugated
      ? '皱纹护套含阻水缓冲层介质热阻路径，分子介质损耗温升项 Δθd 直接取自保存输出分项。'
      : undefined,
  };
}
