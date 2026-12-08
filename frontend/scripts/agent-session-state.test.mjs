import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachmentLimitProblem,
  canResendTurn,
  resolveTurnStatus,
  turnStatusLabel,
} from '../../studio/ui/fusion/turn-state.ts';

test('一轮对话的状态各说各的：等待审阅、正在生成、正在停止、已停止与已中断不混用', () => {
  assert.equal(turnStatusLabel('running'), '正在生成回答');
  assert.equal(turnStatusLabel('waiting_review'), '等待你审阅');
  assert.equal(turnStatusLabel('stopping'), '正在停止');
  assert.equal(turnStatusLabel('stopped'), '已停止');
  assert.equal(turnStatusLabel('interrupted'), '已中断');
  assert.equal(turnStatusLabel('error'), '出错');
  assert.equal(turnStatusLabel('done'), '已完成');
  assert.equal(turnStatusLabel('something-else'), '已完成', '未知状态不编造进行中的说法');
});

test('状态的来路：停止优先、待审优先于生成、断掉的一轮不读成完成', () => {
  const flags = { running: false, stopping: false };
  // 停止优先级最高：即使还有待审提案，也不能说“等待你审阅”。
  assert.equal(resolveTurnStatus({ ...flags, running: true, stopping: true, pendingProposals: 3 }), 'stopping');
  // 正在跑且有待审提案 ⇒ 等待人审阅（这时活是人的）。
  assert.equal(resolveTurnStatus({ ...flags, running: true, pendingProposals: 1 }), 'waiting_review');
  // 正在跑但没有人要决定的事 ⇒ 正在生成回答。
  assert.equal(resolveTurnStatus({ ...flags, running: true, pendingProposals: 0 }), 'running');
  // 不在跑时看这一轮自己的最后状态。
  assert.equal(resolveTurnStatus({ ...flags, pendingProposals: 0, lastAssistantStatus: 'error' }), 'error');
  assert.equal(resolveTurnStatus({ ...flags, pendingProposals: 0, lastAssistantStatus: 'stopped' }), 'stopped');
  assert.equal(resolveTurnStatus({ ...flags, pendingProposals: 0, lastAssistantStatus: 'interrupted' }), 'interrupted');
  assert.equal(resolveTurnStatus({ ...flags, pendingProposals: 0, lastAssistantStatus: 'streaming' }), 'running');
  assert.equal(resolveTurnStatus({ ...flags, pendingProposals: 0, lastAssistantStatus: 'complete' }), 'done');
  assert.equal(resolveTurnStatus({ ...flags, pendingProposals: 0 }), 'done');
});

test('重发守卫：只有最后一轮确实断掉的回答才提供“重新发送此问题”', () => {
  assert.equal(canResendTurn({ status: 'error', isLast: true }), true);
  assert.equal(canResendTurn({ status: 'stopped', isLast: true }), true);
  // 不是最后一轮：历史里断掉的回答不再提供重发，避免重放旧请求。
  assert.equal(canResendTurn({ status: 'error', isLast: false }), false);
  assert.equal(canResendTurn({ status: 'stopped', isLast: false }), false);
  // 正常完成的一轮不给第二次机会；已中断的回合由人重新发起，不在这里自动重发。
  assert.equal(canResendTurn({ status: 'complete', isLast: true }), false);
  assert.equal(canResendTurn({ status: 'interrupted', isLast: true }), false);
  assert.equal(canResendTurn({ status: undefined, isLast: true }), false);
  assert.equal(canResendTurn({ status: 'streaming', isLast: true }), false);
});

test('附件上限：条数与合计大小各自判断，正好到上限仍然可以发送', () => {
  assert.equal(attachmentLimitProblem(4, 1024 * 1024), undefined, '正好 4 份、正好 1 MiB 允许');
  assert.equal(attachmentLimitProblem(0, 0), undefined);

  assert.equal(attachmentLimitProblem(5, 10), '每条消息最多附上 4 份结构表。');
  assert.equal(attachmentLimitProblem(9, 1024 * 1024 + 1), '每条消息最多附上 4 份结构表。', '先报条数问题');
  assert.equal(attachmentLimitProblem(1, 1024 * 1024 + 1), '每条消息的附件合计不能超过 1 MiB，请分开发送。');

  // 调用方收紧上限时，文案按实际生效的上限说。
  assert.equal(attachmentLimitProblem(2, 100, { count: 1 }), '每条消息最多附上 1 份结构表。');
  assert.match(attachmentLimitProblem(1, 100, { bytes: 50 }) ?? '', /不能超过 1 KiB/);
});
