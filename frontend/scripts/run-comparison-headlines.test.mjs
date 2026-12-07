import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanComparisonInputName,
  comparisonCellText,
  comparisonCellTitle,
  comparisonDeltaText,
  comparisonHeadlineRows,
  orderedComparisonSources,
} from '../src/lib/run-comparison-headlines.mjs';

test('maps scalar IEC rating quantities into comparison headline rows', () => {
  const rows = comparisonHeadlineRows([
    { run_id: 'run-a', limiting_objects: [{ ampacity_a: 944.8 }], snapshot: { cases: [{ input: { criteria: { max_conductor_temperature: 363.15 } } }] } },
    { run_id: 'run-b', limiting_objects: [{ ampacity_a: 801.1 }], snapshot: { cases: [{ input: { criteria: { max_conductor_temperature: 363.15 } } }] } },
  ], [{
    run_id: 'run-b',
    baseline_run_id: 'run-a',
    quantities: [
      { case_id: 'case-0', condition: 'rating', key: 'x-cablesim.iec60287.current', entity: 'cable/c1-A', unit: 'A', baseline: 944.8, value: 801.1 },
      { case_id: 'case-0', condition: 'operating', key: 'conductor_temperature', entity: 'cable/c1-A', unit: 'K', baseline: 306.7, value: 310.1 },
      { case_id: 'case-0', condition: 'operating', key: 'conductor_temperature', entity: 'cable/c1-B', unit: 'K', baseline: 305.1, value: 309.1 },
      { case_id: 'case-0', condition: 'operating', key: 'losses.total', entity: 'cable/c1-A', unit: 'W/m', baseline: 4.67, value: 4.69 },
      { case_id: 'case-0', condition: 'operating', key: 'losses.total', entity: 'cable/c1-B', unit: 'W/m', baseline: 4.67, value: 4.69 },
      { case_id: 'case-0', key: 'ac_resistance', entity: 'cable/c1-A', unit: 'Ω/m', baseline: 1, value: 2 },
    ],
  }]);

  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map(row => row.name), ['允许电流', '导体最高温度', '距温限', '总损耗']);
  assert.deepEqual(rows.map(row => Number(row.a.value.toFixed(2))), [944.8, 33.55, 56.45, 9.34]);
  assert.deepEqual(rows.map(row => Number(row.b.value.toFixed(2))), [801.1, 36.95, 53.05, 9.38]);
});

test('maps comparison headlines by run identity when API baseline order differs from chronological A/B', () => {
  const sources = [
    {
      run_id: 'run-newer',
      sequence: 131,
      created: '2026-12-07T16:29:30Z',
      limiting_objects: [{ ampacity_a: 801.1 }],
      snapshot: {
        cases: [
          { input: { criteria: { max_conductor_temperature: { normal: 363.15 } } } },
        ],
      },
    },
    {
      run_id: 'run-older',
      sequence: 130,
      created: '2026-12-07T16:28:45Z',
      limiting_objects: [{ ampacity_a: 944.8 }],
      snapshot: {
        cases: [
          { input: { criteria: { max_conductor_temperature: { normal: 363.15 } } } },
        ],
      },
    },
  ];
  const ordered = orderedComparisonSources(sources, { 'run-older': 1, 'run-newer': 2 });
  const rows = comparisonHeadlineRows(ordered, [{
    run_id: 'run-older',
    baseline_run_id: 'run-newer',
    quantities: [
      { key: 'conductor_temperature', condition: 'operating', entity: 'cable/c1-A', unit: 'K', baseline: 310.1, value: 306.7 },
      { key: 'losses.total', condition: 'operating', entity: 'cable/c1-A', unit: 'W/m', baseline: 4.6958, value: 4.6756 },
      { key: 'losses.total', condition: 'operating', entity: 'cable/c1-B', unit: 'W/m', baseline: 4.6958, value: 4.6756 },
      { key: 'losses.total', condition: 'operating', entity: 'cable/c1-C', unit: 'W/m', baseline: 4.6958, value: 4.6756 },
    ],
  }]);

  assert.deepEqual(ordered.map(source => source.run_id), ['run-older', 'run-newer']);
  assert.deepEqual(rows.map(row => row.name), ['允许电流', '导体最高温度', '距温限', '总损耗']);
  assert.deepEqual(rows.map(row => [Number(row.a.value.toFixed(2)), Number(row.b.value.toFixed(2))]), [
    [944.8, 801.1],
    [33.55, 36.95],
    [56.45, 53.05],
    [14.03, 14.09],
  ]);
});

test('orders comparison sources by study ordinal before formatting B minus A', () => {
  const sources = [
    { run_id: 'later', created: '2026-12-07T15:03:34Z' },
    { run_id: 'earlier', created: '2026-12-07T15:02:02Z' },
  ];
  const ordered = orderedComparisonSources(sources, { earlier: 1, later: 2 });

  assert.deepEqual(ordered.map(source => source.run_id), ['earlier', 'later']);
  assert.deepEqual(orderedComparisonSources(sources).map(source => source.run_id), ['earlier', 'later']);
  assert.equal(comparisonDeltaText(
    { value: 801.054, unit: 'A' },
    { value: 944.842, unit: 'A' },
    'ampacity',
  ), '+143.8 A');
});

test('formats comparison values and deltas at engineering display precision with full-precision tooltips', () => {
  assert.equal(comparisonCellText({ value: 801.054, unit: 'A' }, 'current'), '801.1 A');
  assert.equal(comparisonCellText({ value: 36.947, unit: '°C' }, 'conductor_temperature'), '36.9 °C');
  assert.equal(comparisonCellText({ value: 3.41967, unit: 'K' }, 'temperature-margin'), '3.4 K');
  assert.equal(comparisonCellText({ value: -0.0606314, unit: 'W/m' }, 'losses.total'), '−0.06 W/m');
  assert.equal(comparisonCellText({ value: 1.5, unit: 'K·m/W' }, 'thermal_resistivity'), '1.50 K·m/W');
  assert.equal(comparisonCellText({ value: 801.054, unit: 'A' }, 'current'), '801.1 A');
  assert.equal(comparisonCellTitle({ value: 801.054, unit: 'A' }), '801.054 A');
  assert.equal(cleanComparisonInputName(
    '工况 · 工况 1 · 输入 · 材料 · 旧版土壤材料 · 热阻率',
    '/cases/case-0/input/materials/v0-soil/thermal_resistivity',
  ), '工况 1 · 土壤热阻率');
});
