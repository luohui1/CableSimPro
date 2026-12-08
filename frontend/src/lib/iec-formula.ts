function optionalRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function numeric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export type Iec60287CalculationSteps = {
  maxTemperatureC: number | null;
  ambientTemperatureC: number | null;
  ambientTemperatureSource: string | null;
  temperatureHeadroomK: number | null;
  resistanceOhmM: number | null;
  dielectricLossWm: number | null;
  lambda1: number | null;
  lambda2: number | null;
  t1: number | null;
  t2: number | null;
  t3: number | null;
  t4: number | null;
  ampacityA: number | null;
};

export function extractIec60287CalculationSteps(
  caseRow: Record<string, unknown>,
  snapshot: Record<string, unknown> = {},
): Iec60287CalculationSteps | null {
  const artifacts = optionalRecord(caseRow.artifacts);
  if (!Object.hasOwn(artifacts, 'x-cablesim.iec60287-trace')) return null;
  const trace = optionalRecord(artifacts['x-cablesim.iec60287-trace']);
  const components = optionalRecord(trace.rating_components);
  const caseId = typeof caseRow.case_id === 'string' ? caseRow.case_id : '';
  const savedCase = (Array.isArray(snapshot.cases) ? snapshot.cases : [])
    .map(optionalRecord)
    .find((row) => row.case_id === caseId);
  const savedInput = optionalRecord(savedCase?.input);
  const workspaceState = optionalRecord(snapshot.workspace_state);
  const fallbackDomain = optionalRecord(workspaceState.domain);
  const domain = Array.isArray(savedInput.sections) ? savedInput : fallbackDomain;
  const firstSection = Array.isArray(domain.sections) ? optionalRecord(domain.sections[0]) : {};
  const ambientTemperatureK = numeric(optionalRecord(firstSection.medium).surface_temperature);
  return {
    maxTemperatureC: numeric(components.temperature_c),
    ambientTemperatureC: ambientTemperatureK === null ? null : ambientTemperatureK - 273.15,
    ambientTemperatureSource: ambientTemperatureK === null
      ? null
      : '保存工况输入快照：地表温度',
    temperatureHeadroomK: numeric(components.temperature_headroom_k),
    resistanceOhmM: numeric(components.ac_resistance_ohm_m),
    dielectricLossWm: numeric(components.dielectric_loss_w_m),
    lambda1: numeric(components.lambda1),
    lambda2: numeric(components.lambda2),
    t1: numeric(components.t1_k_m_w),
    t2: numeric(components.t2_k_m_w),
    t3: numeric(components.t3_k_m_w),
    t4: numeric(components.t4_k_m_w),
    ampacityA: numeric(components.ampacity_a),
  };
}

export const SYMBOLIC_IEC_60287_LATEX = String.raw`\begin{aligned}
I &= \sqrt{\frac{\Delta\theta - W_{\mathrm{d}}\left[\begin{aligned}
0.5\,T_1\\
+ n\left(T_2 + T_3 + T_4\right)
\end{aligned}\right]}{R\left[\begin{aligned}
T_1\\
+ n\left(1 + \lambda_1\right)T_2\\
+ n\left(1 + \lambda_1 + \lambda_2\right)\left(T_3 + T_4\right)
\end{aligned}\right]}}
\end{aligned}`;

export const SYMBOLIC_IEC_60287_TEXT =
  'I = √((Δθ − Wd × [0.5 × T1 + n × (T2 + T3 + T4)]) / (R × [T1 + n × (1 + λ1) × T2 + n × (1 + λ1 + λ2) × (T3 + T4)]))';

export type FormulaPresentation = {
  symbolicLatex: string;
  symbolicAccessibleText: string;
  substitutionLatex: string | null;
  substitutionAccessibleText: string | null;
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

function plainNumber(value: number, precision = 3): string {
  if (!Number.isFinite(value) || value === 0) return '0';
  const abs = Math.abs(value);
  if (abs < 1e-3 || abs >= 1e5) {
    const [mantissa, exp] = value.toExponential(precision).split('e');
    return `${Number(mantissa)}×10^${Number(exp)}`;
  }
  return Number(value.toPrecision(Math.max(precision, 3))).toString();
}

const CORE_COMPONENT_FIELDS: [string, string][] = [
  ['ampacity_a', 'I（允许电流）'],
  ['temperature_headroom_k', 'Δθ（允许温升）'],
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
 * Directly substitutes saved `dielectric_rise_k` whenever present unless the
 * saved thermal circuit is confirmed to conform to the basic `0.5 * T1` path.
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
      symbolicAccessibleText: SYMBOLIC_IEC_60287_TEXT,
      substitutionLatex: null,
      substitutionAccessibleText: null,
      missingTerms: missing,
      note: '当前工况未输出单回路等效分项（如含多电缆不等互热矩阵或仅求运行温度），仅显示标准符号式。',
    };
  }

  const metalResistance = numeric(rc.metal_k_m_w);
  if (metalResistance !== null && metalResistance > 0) {
    return {
      symbolicLatex: SYMBOLIC_IEC_60287_LATEX,
      symbolicAccessibleText: SYMBOLIC_IEC_60287_TEXT,
      substitutionLatex: null,
      substitutionAccessibleText: null,
      missingTerms: ['金属层附加热阻项'],
      note: '当前结构含金属层附加热阻项，不强套基础标量式代入。',
    };
  }

  const hasCorrugatedArray =
    Array.isArray(trace.corrugated_sheaths) && trace.corrugated_sheaths.length > 0;
  const geom = optionalRecord(trace.geometry);
  const d3 = numeric(geom.over_outer_screen_m);
  const meanSheath = numeric(geom.sheath_mean_m);
  const overSheath = numeric(geom.over_sheath_m);
  const hasCorrugatedGeometry =
    d3 !== null &&
    meanSheath !== null &&
    overSheath !== null &&
    2 * meanSheath - overSheath - d3 > 1e-9;
  const hasCorrugatedStructure = hasCorrugatedArray || hasCorrugatedGeometry;

  const missing: string[] = [];
  for (const [field, label] of CORE_COMPONENT_FIELDS) {
    if (numeric(rc[field]) === null) missing.push(label);
  }
  const dielectricRiseK = numeric(rc.dielectric_rise_k);
  const Wd = numeric(rc.dielectric_loss_w_m);
  if (hasCorrugatedStructure && dielectricRiseK === null) {
    missing.push('Δθd（含缓冲层的介质损耗温升）');
  } else if (dielectricRiseK === null && Wd === null) {
    missing.push('Wd（介质损耗）');
  }
  if (missing.length > 0) {
    return {
      symbolicLatex: SYMBOLIC_IEC_60287_LATEX,
      symbolicAccessibleText: SYMBOLIC_IEC_60287_TEXT,
      substitutionLatex: null,
      substitutionAccessibleText: null,
      missingTerms: missing,
    };
  }

  const I = numeric(rc.ampacity_a)!;
  const dTheta = numeric(rc.temperature_headroom_k)!;
  const R = numeric(rc.ac_resistance_ohm_m)!;
  const l1 = numeric(rc.lambda1)!;
  const l2 = numeric(rc.lambda2)!;
  const t1 = numeric(rc.t1_k_m_w)!;
  const t2 = numeric(rc.t2_k_m_w)!;
  const t3 = numeric(rc.t3_k_m_w)!;
  const t4 = numeric(rc.t4_k_m_w)!;

  const denVal = R * (t1 + (1 + l1) * t2 + (1 + l1 + l2) * (t3 + t4));
  const basicRise = Wd !== null ? Wd * (0.5 * t1 + t2 + t3 + t4) : null;
  const currentTolerance = Math.max(0.15, 1e-3 * Math.abs(I));

  let useExpandedBasicFormula = false;
  if (dielectricRiseK !== null) {
    const solvedNum = dTheta - dielectricRiseK;
    if (
      solvedNum <= 0 ||
      denVal <= 0 ||
      Math.abs(Math.sqrt(solvedNum / denVal) - I) > currentTolerance
    ) {
      return {
        symbolicLatex: SYMBOLIC_IEC_60287_LATEX,
        symbolicAccessibleText: SYMBOLIC_IEC_60287_TEXT,
        substitutionLatex: null,
        substitutionAccessibleText: null,
        missingTerms: ['与允许电流一致的温升分项'],
        note: '保存分项与允许电流标量式不一致，未展示数值代入等式。',
      };
    }
    const riseTolerance =
      basicRise !== null
        ? Math.max(1e-6, 1e-5 * Math.max(Math.abs(dielectricRiseK), Math.abs(basicRise)))
        : 0;
    useExpandedBasicFormula =
      !hasCorrugatedStructure &&
      basicRise !== null &&
      Math.abs(dielectricRiseK - basicRise) <= riseTolerance;
  } else {
    const basicNum = basicRise !== null ? dTheta - basicRise : -1;
    if (
      hasCorrugatedStructure ||
      basicRise === null ||
      basicNum <= 0 ||
      denVal <= 0 ||
      Math.abs(Math.sqrt(basicNum / denVal) - I) > currentTolerance
    ) {
      return {
        symbolicLatex: SYMBOLIC_IEC_60287_LATEX,
        symbolicAccessibleText: SYMBOLIC_IEC_60287_TEXT,
        substitutionLatex: null,
        substitutionAccessibleText: null,
        missingTerms: ['Δθd（介质损耗温升）'],
        note: '当前工况未保存实际介质温升 Δθd，且热路不符合基础 0.5·T1 展开式，仅显示标准符号式。',
      };
    }
    useExpandedBasicFormula = true;
  }

  const sR = texNumber(R, 3);
  const sT1 = texNumber(t1, 3);
  const sT2 = texNumber(t2, 3);
  const sT3 = texNumber(t3, 3);
  const sT4 = texNumber(t4, 3);
  const sL1 = texNumber(l1, 3);
  const sL2 = texNumber(l2, 3);
  const sDTheta = dTheta.toFixed(1);
  const sI = I.toFixed(1);

  const numerator = useExpandedBasicFormula
    ? String.raw`\begin{aligned}
&${sDTheta}\\
&- ${texNumber(Wd!, 3)} \times \left[\begin{aligned}
&0.5 \times ${sT1}\\
&+ 1 \times (${sT2} + ${sT3} + ${sT4})
\end{aligned}\right]
\end{aligned}`
    : `${sDTheta} - ${texNumber(dielectricRiseK!, 3)}`;
  const denominator = String.raw`${sR} \times \left[\begin{aligned}
&${sT1}\\
&+ 1 \times (1 + ${sL1}) \times ${sT2}\\
&+ 1 \times (1 + ${sL1} + ${sL2})\\
&\quad \times (${sT3} + ${sT4})
\end{aligned}\right]`;

  const plainNumerator = useExpandedBasicFormula
    ? `${sDTheta} − ${plainNumber(Wd!, 3)} × [0.5 × ${plainNumber(t1, 3)} + 1 × (${plainNumber(t2, 3)} + ${plainNumber(t3, 3)} + ${plainNumber(t4, 3)})]`
    : `${sDTheta} − ${plainNumber(dielectricRiseK!, 3)}`;
  const plainDenominator = `${plainNumber(R, 3)} × [${plainNumber(t1, 3)} + 1 × (1 + ${plainNumber(l1, 3)}) × ${plainNumber(t2, 3)} + 1 × (1 + ${plainNumber(l1, 3)} + ${plainNumber(l2, 3)}) × (${plainNumber(t3, 3)} + ${plainNumber(t4, 3)})]`;

  const symbolicNumerator = useExpandedBasicFormula
    ? String.raw`\begin{aligned}
\Delta\theta - W_{\mathrm{d}}\left[\begin{aligned}
0.5\,T_1\\
+ n\left(T_2 + T_3 + T_4\right)
\end{aligned}\right]
\end{aligned}`
    : String.raw`\Delta\theta - \Delta\theta_{\mathrm{d}}`;
  const plainSymbolicNumerator = useExpandedBasicFormula
    ? 'Δθ − Wd × [0.5 × T1 + n × (T2 + T3 + T4)]'
    : 'Δθ − Δθd';
  const symbolicDenominator = String.raw`R\left[\begin{aligned}
T_1\\
+ n\left(1 + \lambda_1\right)T_2\\
+ n\left(1 + \lambda_1 + \lambda_2\right)\left(T_3 + T_4\right)
\end{aligned}\right]`;

  return {
    symbolicLatex: SYMBOLIC_IEC_60287_LATEX,
    symbolicAccessibleText: SYMBOLIC_IEC_60287_TEXT,
    substitutionLatex: String.raw`\begin{aligned}
I &= \sqrt{\frac{${symbolicNumerator}}{${symbolicDenominator}}}\\
&= \sqrt{\frac{${numerator}}{${denominator}}}\\
&= ${sI}\;\mathrm{A}
\end{aligned}`,
    substitutionAccessibleText: `I = √((${plainSymbolicNumerator}) / (R × [T1 + n × (1 + λ1) × T2 + n × (1 + λ1 + λ2) × (T3 + T4)])) = √((${plainNumerator}) / (${plainDenominator})) = ${sI} A`,
    missingTerms: [],
    note: !useExpandedBasicFormula
      ? '分子介质损耗温升项 Δθd 直接代入保存输出值（含缓冲层或实际介质热阻路径）。'
      : undefined,
  };
}
