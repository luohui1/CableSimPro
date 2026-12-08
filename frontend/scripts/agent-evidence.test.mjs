import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RATING_TABLE_ACTION,
  SAVED_RUN_ACTION,
  TRUST_UNDECLARED,
  freshnessLabel,
  isLongTrace,
  trustNote,
  visibleRatingRows,
} from '../../studio/ui/fusion/evidence.ts';

test('保存记录的时效与可信分档：只照记录说，不推断', () => {
  assert.equal(freshnessLabel('current'), '读取时与输入一致');
  assert.equal(freshnessLabel('historical'), '历史输入');
  assert.equal(freshnessLabel('unknown'), '时效未确认');
  // 记录没声明分档时明确写出来；平台自己的说明跟在后面，不被分档替换。
  assert.equal(trustNote(), TRUST_UNDECLARED);
  assert.equal(trustNote('   '), TRUST_UNDECLARED);
  assert.equal(trustNote('方法自带手算核对'), `${TRUST_UNDECLARED}：方法自带手算核对`);

  // 跳转动作按记录类型命名，不是一个通用的“在工作台打开”。
  assert.equal(SAVED_RUN_ACTION, '查看保存运行');
  assert.notEqual(RATING_TABLE_ACTION, SAVED_RUN_ACTION);
});

test('载流量表只显示保存的行，并如实写出剩余项', () => {
  const rows = Array.from({ length: 12 }, (_, index) => ({ id: `case-${index}` }));
  const limited = visibleRatingRows(rows, 12);
  assert.equal(limited.shown.length, 8);
  assert.equal(limited.more, 4);

  // 记录声明的总数多于已读到的行：按声明说话，不把部分页当成整表。
  const partial = visibleRatingRows(rows.slice(0, 3), 40);
  assert.deepEqual(partial.shown.map(row => row.id), ['case-0', 'case-1', 'case-2']);
  assert.equal(partial.more, 37);

  // 记录没给总数（或给了非法值）时按实际读到的行数说，不编造更大或更小的数。
  assert.equal(visibleRatingRows(rows.slice(0, 5), Number.NaN).more, 0);
  assert.equal(visibleRatingRows(rows.slice(0, 5), -1).more, 0);
  assert.equal(visibleRatingRows([], 0).shown.length, 0);
  // 空表不因为“声明有 3 行”就宣称有 3 行可看。
  assert.deepEqual(visibleRatingRows([], 3), { shown: [], more: 3 });
});

test('长追溯单独折叠，短追溯不占位', () => {
  assert.equal(isLongTrace('x'.repeat(160)), false);
  assert.equal(isLongTrace('x'.repeat(161)), true);
  assert.equal(isLongTrace('  短  '), false);
  assert.equal(isLongTrace(''), false);
});
