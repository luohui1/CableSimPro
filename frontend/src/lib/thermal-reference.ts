import { formatNumber } from './format.ts';

export type ThermalConductorSample = {
  id: string;
  coreId?: string;
  value: number;
  label?: string;
};

export type ThermalReferenceInput = {
  minimum: number;
  maximum: number;
  triangles: readonly unknown[];
  values?: readonly number[];
  conductors: readonly ThermalConductorSample[];
};

export type ThermalCableShapeInfo = {
  id: string;
  label?: string;
  phase?: string;
  shape?: {
    rings?: readonly {
      target: {
        role: string;
        scope?: string;
        coreId?: string;
      };
    }[];
  };
};

export type ThermalReferenceDescription =
  | {
      mode: 'uniform';
      uniformText: string;
    }
  | {
      mode: 'ramp';
      caption: string;
      compactCaption: string;
      minText: string;
      maxText: string;
      fieldRangeText?: string;
      fieldMinText?: string;
      fieldMaxText?: string;
      scaleExtended?: boolean;
    };

function computeFieldNodeRange(thermal: ThermalReferenceInput): {
  fieldMin: number;
  fieldMax: number;
} {
  let fieldMin = Infinity;
  let fieldMax = -Infinity;
  if (Array.isArray(thermal.values)) {
    for (let i = 0; i < thermal.values.length; i++) {
      const v = thermal.values[i];
      if (typeof v === 'number' && Number.isFinite(v)) {
        if (v < fieldMin) fieldMin = v;
        if (v > fieldMax) fieldMax = v;
      }
    }
  }
  if (!Number.isFinite(fieldMin) || !Number.isFinite(fieldMax)) {
    return { fieldMin: thermal.minimum, fieldMax: thermal.maximum };
  }
  return { fieldMin, fieldMax };
}

function pickRangePrecision(low: number, high: number): number {
  const span = Math.abs(high - low);
  if (span <= 1e-9) return 1;
  if (formatNumber(low, 1) !== formatNumber(high, 1)) return 1;
  if (formatNumber(low, 2) !== formatNumber(high, 2)) return 2;
  return 3;
}

function isMultiCoreCable(
  cable: ThermalCableShapeInfo | undefined,
  entry: ThermalConductorSample,
): boolean {
  if (cable) {
    const rings = cable.shape?.rings ?? [];
    const coreRings = rings.filter(
      (r) => r.target.role === 'conductor' && r.target.scope === 'core',
    );
    if (coreRings.length > 1) return true;
    const conductorRings = rings.filter((r) => r.target.role === 'conductor');
    if (conductorRings.length > 1) return true;
    if (cable.label === '三芯' || /^(?:L1L2L3|三芯|多芯)$/.test(cable.phase || '')) {
      return true;
    }
    return false;
  }
  return /三芯|多芯/.test(entry.label || '');
}

/**
 * Describe the cross-section thermal legend strictly from saved data:
 * - Only temperature field values (no conductor entries): label "温度场范围"
 * - Multi-core cable(s) with only cable-level aggregate values (no coreId): label "电缆导体温度"
 * - Actual per-core / single-core conductor values: judge isothermality strictly from
 *   numerical values in `thermal.conductors` (never from formatted colorbar bounds or
 *   from a single cable's "三芯" label).
 */
export function describeThermalReference(
  thermal: ThermalReferenceInput,
  cables: readonly ThermalCableShapeInfo[] = [],
): ThermalReferenceDescription {
  const hasField =
    thermal.triangles.length > 0 || (Array.isArray(thermal.values) && thermal.values.length > 0);
  const conductors = thermal.conductors;

  // 1. Only temperature field exists (no saved conductor temperatures).
  // Derive actual field range strictly from saved field node values (`thermal.values`),
  // while extended `[thermal.minimum, thermal.maximum]` (e.g. FEM conductor limit) only labels the colorbar.
  if (conductors.length === 0) {
    const { fieldMin, fieldMax } = computeFieldNodeRange(thermal);
    const fieldSpan = Math.abs(fieldMax - fieldMin);
    const fieldPrecision = pickRangePrecision(fieldMin, fieldMax);
    const fieldMinText = formatNumber(fieldMin, fieldPrecision);
    const fieldMaxText = formatNumber(fieldMax, fieldPrecision);
    const fieldRangeText =
      fieldSpan <= 1e-6
        ? `温度场范围 ${fieldMaxText} °C`
        : `温度场范围 ${fieldMinText}–${fieldMaxText} °C`;

    const scaleSpan = Math.abs(thermal.maximum - thermal.minimum);
    const scaleExtended =
      Math.abs(thermal.minimum - fieldMin) > 1e-6 ||
      Math.abs(thermal.maximum - fieldMax) > 1e-6;

    if (fieldSpan <= 1e-6 && scaleSpan <= 1e-6) {
      return {
        mode: 'uniform',
        uniformText: fieldRangeText,
      };
    }

    if (scaleExtended) {
      const scalePrecision = pickRangePrecision(thermal.minimum, thermal.maximum);
      const scaleMinText = formatNumber(thermal.minimum, scalePrecision);
      const scaleMaxText = formatNumber(thermal.maximum, scalePrecision);
      return {
        mode: 'ramp',
        caption: '色标 / °C',
        compactCaption: `色标 °C ${scaleMinText}`,
        minText: scaleMinText,
        maxText: scaleMaxText,
        fieldRangeText,
        fieldMinText,
        fieldMaxText,
        scaleExtended: true,
      };
    }

    return {
      mode: 'ramp',
      caption: '温度场范围 / °C',
      compactCaption: `温度场范围 °C ${fieldMinText}`,
      minText: fieldMinText,
      maxText: fieldMaxText,
      fieldRangeText,
      fieldMinText,
      fieldMaxText,
      scaleExtended: false,
    };
  }

  const cableById = new Map(cables.map((c) => [c.id, c]));
  const kinds = conductors.map((entry) => {
    if (entry.coreId !== undefined && entry.coreId !== '') return 'per_core' as const;
    if (isMultiCoreCable(cableById.get(entry.id), entry)) return 'cable_aggregate' as const;
    return 'single_core' as const;
  });

  const hasCableAggregate = kinds.includes('cable_aggregate');

  // If a non-uniform temperature field is overlaid, the color ramp represents the field scale.
  if (hasField) {
    const fieldSpan = Math.abs(thermal.maximum - thermal.minimum);
    if (fieldSpan > 1e-6) {
      const precision = pickRangePrecision(thermal.minimum, thermal.maximum);
      const minText = formatNumber(thermal.minimum, precision);
      const maxText = formatNumber(thermal.maximum, precision);
      return {
        mode: 'ramp',
        caption: '温度 / °C',
        compactCaption: `°C ${minText}`,
        minText,
        maxText,
      };
    }
  }

  const condValues = conductors.map((c) => c.value);
  const condMin = Math.min(...condValues);
  const condMax = Math.max(...condValues);
  const condUniform = condValues.every((v) => Math.abs(v - condValues[0]) <= 1e-6);

  // 2. Multi-core cable(s) with only cable-level aggregate temperature(s): never invent per-phase equality.
  if (hasCableAggregate) {
    if (condUniform) {
      return {
        mode: 'uniform',
        uniformText: `电缆导体温度 ${formatNumber(condValues[0], 1)} °C`,
      };
    }
    const precision = pickRangePrecision(condMin, condMax);
    const minText = formatNumber(condMin, precision);
    const maxText = formatNumber(condMax, precision);
    return {
      mode: 'ramp',
      caption: '电缆导体温度 / °C',
      compactCaption: `电缆导体温度 °C ${minText}`,
      minText,
      maxText,
    };
  }

  // 3. Actual per-core / single-core conductor values exist for every conductor entry.
  if (condUniform) {
    const valText = formatNumber(condValues[0], 1);
    if (conductors.length === 1) {
      return {
        mode: 'uniform',
        uniformText: `导体温度 ${valText} °C`,
      };
    }
    if (conductors.length === 3) {
      return {
        mode: 'uniform',
        uniformText: `三相导体均为 ${valText} °C`,
      };
    }
    const hasExplicitCores = kinds.includes('per_core');
    return {
      mode: 'uniform',
      uniformText: hasExplicitCores
        ? `各芯导体均为 ${valText} °C`
        : `各相导体均为 ${valText} °C`,
    };
  }

  const precision = pickRangePrecision(condMin, condMax);
  const minText = formatNumber(condMin, precision);
  const maxText = formatNumber(condMax, precision);
  return {
    mode: 'ramp',
    caption: '温度 / °C',
    compactCaption: `°C ${minText}`,
    minText,
    maxText,
  };
}
