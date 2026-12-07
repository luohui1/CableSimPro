const record = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const list = value => Array.isArray(value) ? value.map(record) : [];
const numeric = value => typeof value === 'number' && Number.isFinite(value) ? value : undefined;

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
