import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIFF_LIMIT,
  EXECUTION_LABELS,
  approvalLabel,
  decisionControls,
  diffDisclosureLabel,
  executionState,
  proposalEffect,
  proposalPhase,
} from '../../studio/ui/kit/chat/proposal-state.ts';

test('提案状态与执行状态分开：六种状态各说各的，已批准不等于已完成', () => {
  assert.deepEqual(Object.values(EXECUTION_LABELS), [
    '待审', '已批准·执行中', '执行完成', '已拒绝', '已批准·执行未完成', '结果待核对',
  ]);
  // 只写“已接受”的旧调用读作执行完成；正在写拒绝理由时仍是待审。
  assert.equal(executionState('accepted'), 'completed');
  assert.equal(executionState('rejecting'), 'pending');
  for (const phase of ['pending', 'running', 'completed', 'rejected', 'incomplete', 'unverified']) {
    assert.equal(executionState(phase), phase);
  }

  assert.equal(proposalPhase({ proposal: 'pending', step: 'running' }), 'pending');
  assert.equal(proposalPhase({ proposal: 'pending', step: 'running', rejecting: true }), 'rejecting');
  assert.equal(proposalPhase({ proposal: 'rejected', step: 'done' }), 'rejected');
  assert.equal(proposalPhase({ proposal: 'accepted', step: 'running' }), 'running');
  // 已批准但还在等人（例如批量核对的结果尚未回来）：只能算“结果待核对”。
  assert.equal(proposalPhase({ proposal: 'accepted', step: 'waiting_review' }), 'unverified');
  assert.equal(proposalPhase({ proposal: 'accepted', step: 'done', checkStatus: 'running' }), 'unverified');
  assert.equal(proposalPhase({ proposal: 'accepted', step: 'done', checkStatus: 'interrupted' }), 'unverified');
  // 已批准但执行断了：不能显示成完成。
  assert.equal(proposalPhase({ proposal: 'accepted', step: 'failed' }), 'incomplete');
  assert.equal(proposalPhase({ proposal: 'accepted', step: 'rejected' }), 'incomplete');
  assert.equal(proposalPhase({ proposal: 'accepted', step: 'interrupted' }), 'incomplete');
  assert.equal(proposalPhase({ proposal: 'accepted', step: 'done', checkStatus: 'done' }), 'completed');
  assert.equal(proposalPhase({ proposal: 'accepted', step: 'done' }), 'completed');
});

test('人工决定的按钮按操作命名，未映射时带上服务自己的操作名', () => {
  assert.equal(approvalLabel('propose_study_run'), '批准运行校核');
  assert.equal(approvalLabel('propose_type_changes'), '批准修改结构');
  assert.equal(approvalLabel('propose_delivery'), '批准导出计算书');
  assert.equal(approvalLabel('some_new_operation'), '批准此提案（some_new_operation）');
  assert.equal(approvalLabel('  '), '批准此提案');
  assert.equal(approvalLabel(undefined), '批准此提案');
});

test('审阅面只有一套决定控件：请求在途时两侧都禁用，已决定后不再出现', () => {
  assert.deepEqual(decisionControls('pending', 'propose_study_run', false), [
    { kind: 'approve', label: '批准运行校核', disabled: false },
    { kind: 'reject', label: '拒绝提案', disabled: false },
  ]);
  // 在途：批准与拒绝都不能再点。
  assert.deepEqual(decisionControls('pending', 'propose_study_run', true), [
    { kind: 'approve', label: '批准运行校核', disabled: true },
    { kind: 'reject', label: '拒绝提案', disabled: true },
  ]);
  assert.deepEqual(decisionControls('pending', undefined, false).map(control => control.label), ['批准此提案', '拒绝提案']);

  // 正在写拒绝理由：确认与取消在同一个审阅面上，同样在途禁用。
  assert.deepEqual(decisionControls('rejecting', undefined, false), [
    { kind: 'confirm', label: '确认拒绝', disabled: false },
    { kind: 'cancel', label: '取消', disabled: false },
  ]);
  assert.deepEqual(decisionControls('rejecting', undefined, true).map(control => control.disabled), [true, true]);

  // 已经决定过的提案不再提供决定按钮。
  for (const phase of ['accepted', 'running', 'completed', 'rejected', 'incomplete', 'unverified']) {
    assert.deepEqual(decisionControls(phase, 'propose_study_run', false), [], phase);
  }
});

test('长差异经一次展开进入完整审阅面，短差异留在同一面上', () => {
  assert.equal(diffDisclosureLabel(DIFF_LIMIT), undefined);
  assert.equal(diffDisclosureLabel(DIFF_LIMIT + 1), `查看全部 ${DIFF_LIMIT + 1} 项`);
  assert.equal(diffDisclosureLabel(0), undefined);
  assert.equal(diffDisclosureLabel(12, 12), undefined);
  assert.equal(diffDisclosureLabel(13, 12), '查看全部 13 项');
});

test('只有人的明确决定才提交写入；停止、重连、重发、跳转与丢回执都不批准', () => {
  assert.equal(proposalEffect('human-approve'), 'submit-approval');
  assert.equal(proposalEffect('human-reject'), 'submit-rejection');
  // 丢回执只重新读取保存状态，绝不重新提交。
  assert.equal(proposalEffect('receipt-lost'), 'reread-state');
  assert.equal(proposalEffect('stream-interrupt'), 'reread-state');
  for (const trigger of ['reconnect', 'resend', 'navigate', 'history', 'stop']) {
    assert.equal(proposalEffect(trigger), 'none', trigger);
  }
});
