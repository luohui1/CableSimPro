import test from 'node:test';
import assert from 'node:assert/strict';
import { comparisonHeadlineRows } from '../src/lib/run-comparison-headlines.mjs';

test('maps scalar IEC rating quantities into comparison headline rows', () => {
  const rows = comparisonHeadlineRows([
    { run_id: 'run-a', limiting_objects: [{ ampacity_a: 944.8 }], snapshot: { cases: [{ input: { criteria: { max_conductor_temperature: 363.15 } } }] } },
    { run_id: 'run-b', limiting_objects: [{ ampacity_a: 801.1 }], snapshot: { cases: [{ input: { criteria: { max_conductor_temperature: 363.15 } } }] } },
  ], [{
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
