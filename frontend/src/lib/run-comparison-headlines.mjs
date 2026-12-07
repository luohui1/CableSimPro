import { engineeringQuantity, formatNumber, significantNumber } from './format.ts';

const record = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const list = value => Array.isArray(value) ? value.map(record) : [];
const numeric = value => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const precisionByUnit = new Map([['A', 1], ['°C', 1], ['K', 1], ['W/m', 2], ['K·m/W', 2]]);

function presentedValue(value, unit) {
  const precision = precisionByUnit.get(unit);
  return precision === undefined ? significantNumber(value, 6) : formatNumber(value, precision);
}

export function comparisonCellText(cell, key = '') {
  if (!cell) return '—';
  if (typeof cell.value === 'number') {
    const shown = engineeringQuantity(key, cell.value, typeof cell.unit === 'string' ? cell.unit : '');
    const unit = shown.unit === '—' ? '' : shown.unit;
    return `${presentedValue(shown.value, unit)}${unit ? ` ${unit}` : ''}`;
  }
  return `${cell.display ?? String(cell.value ?? '—')}${cell.unit ? ` ${cell.unit}` : ''}`;
}

export function comparisonCellTitle(cell) {
  if (!cell) return undefined;
  return typeof cell.value === 'number'
    ? `${String(cell.value)}${cell.unit ? ` ${cell.unit}` : ''}`
    : cell.display ?? String(cell.value ?? '—');
}

export function comparisonDeltaText(a, b, key = '') {
  if (typeof a?.value !== 'number' || typeof b?.value !== 'number') return '—';
  const before = engineeringQuantity(key, a.value, typeof a.unit === 'string' ? a.unit : '');
  const after = engineeringQuantity(key, b.value, typeof b.unit === 'string' ? b.unit : '');
  if (before.value == null || after.value == null || before.unit !== after.unit) return '—';
  const delta = after.value - before.value;
  const unit = before.unit === '—' ? '' : before.unit;
  return `${delta < 0 ? '−' : '+'}${presentedValue(Math.abs(delta), unit)}${unit ? ` ${unit}` : ''}`;
}

export function comparisonDeltaTitle(a, b) {
  if (typeof a?.value !== 'number' || typeof b?.value !== 'number') return undefined;
  const unit = a.unit === b.unit ? a.unit : '';
  return `B − A = ${String(b.value - a.value)}${unit ? ` ${unit}` : ''}`;
}

export function orderedComparisonSources(sources, ordinals = {}) {
  const runs = Array.isArray(sources) ? sources.map(record) : [];
  const ordinal = source => {
    const value = Number(ordinals[String(source.run_id ?? source.id ?? '')] ?? source.study_ordinal ?? source.sequence);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  };
  const created = source => {
    const value = Date.parse(String(source.created ?? source.created_at ?? ''));
    return Number.isFinite(value) ? value : undefined;
  };
  return runs.sort((left, right) => {
    const a = ordinal(left), b = ordinal(right);
    if (a !== undefined && b !== undefined && a !== b) return a - b;
    const ta = created(left), tb = created(right);
    return ta !== undefined && tb !== undefined ? ta - tb : 0;
  });
}

export function cleanComparisonInputName(name, path) {
  if (!path.startsWith('/cases/')) return name;
  const segments = name.split(' · ');
  const caseLabel = segments.find(segment => /^工况\s*\d+/.test(segment));
  const field = segments.at(-1) || name;
  const label = path.includes('/materials/') && segments.some(segment => segment.includes('土壤')) && field.includes('热阻率')
    ? '土壤热阻率'
    : field;
  return [caseLabel, label].filter(Boolean).join(' · ');
}

export function comparisonHeadlineRows(sources, comparisons) {
  const runs = Array.isArray(sources) ? sources.map(record) : [];
  const quantities = list(record(Array.isArray(comparisons) ? comparisons[0] : null).quantities);
  const rows = [];
  const rating = runs.map(source => numeric(list(source.limiting_objects)[0]?.ampacity_a));
  if (rating.every(value => value != null)) rows.push({
    id: 'headline/ampacity', name: '允许电流',
    a: { value: rating[0], unit: 'A' }, b: { value: rating[1], unit: 'A' },
  });
  const temperatures = runs.map((_, index) => {
    const valueKey = index ? 'value' : 'baseline';
    const values = quantities.filter(item => item.key === 'conductor_temperature' && item.condition === 'operating')
      .map(item => numeric(item[valueKey])).filter(value => value != null);
    return values.length ? Math.max(...values) : undefined;
  });
  const units = quantities.find(item => item.key === 'conductor_temperature')?.unit || 'K';
  if (temperatures.every(value => value != null)) {
    const displayTemps = units === 'K' ? temperatures.map(value => value - 273.15) : temperatures;
    const displayUnit = units === 'K' ? '°C' : units;
    rows.push({ id: 'headline/conductor-temperature', name: '导体最高温度',
      a: { value: displayTemps[0], unit: displayUnit }, b: { value: displayTemps[1], unit: displayUnit } });
    const margins = runs.map((source, index) => {
      const temp = temperatures[index];
      const cases = list(record(source.snapshot).cases);
      const input = record(cases[0]?.input);
      const target = numeric(record(record(input.criteria).max_conductor_temperature).normal)
        ?? numeric(record(record(list(input.cable_types)[0]?.rating).max_conductor_temperature).normal)
        ?? numeric(input.criteria?.max_conductor_temperature);
      return target == null ? undefined : target - temp;
    });
    if (margins.every(value => value != null)) rows.push({ id: 'headline/temperature-margin', name: '距温限',
      a: { value: margins[0], unit: 'K' }, b: { value: margins[1], unit: 'K' } });
  }
  const lossTotals = runs.map((_, index) => {
    const valueKey = index ? 'value' : 'baseline';
    const phaseValues = quantities.filter(item => item.key === 'losses.total' && item.condition === 'operating')
      .map(item => numeric(item[valueKey])).filter(value => value != null);
    return phaseValues.length ? phaseValues.reduce((sum, value) => sum + value, 0) : undefined;
  });
  const lossUnit = quantities.find(item => item.key === 'losses.total')?.unit || 'W/m';
  if (lossTotals.every(value => value != null)) rows.push({ id: 'headline/total-losses', name: '总损耗',
    a: { value: lossTotals[0], unit: lossUnit }, b: { value: lossTotals[1], unit: lossUnit } });
  return rows;
}
