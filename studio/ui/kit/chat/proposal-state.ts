// The proposal card's decision and execution vocabulary. Kept out of React so the review surface, the Fusion page and the pure
// tests read one implementation: a decision is a human act on the exact proposal, and recovery only ever re-reads the saved state.
export type ProposalPhase =
  | 'pending'
  | 'rejecting'
  /** Kept for callers that only know a proposal was accepted; it reads as 执行完成. */
  | 'accepted'
  | 'running'
  | 'completed'
  | 'rejected'
  | 'incomplete'
  | 'unverified';
export type ProposalExecutionState = 'pending' | 'running' | 'completed' | 'rejected' | 'incomplete' | 'unverified';
export type ProposalStatus = 'pending' | 'accepted' | 'rejected';
export type ProposalStepStatus = 'running' | 'waiting_review' | 'done' | 'failed' | 'rejected' | 'interrupted';

/** The six states a proposal is actually in; a decision pending is the first, an unfinished execution is not a success. */
export const EXECUTION_LABELS: Record<ProposalExecutionState, string> = {
  pending: '待审',
  running: '已批准·执行中',
  completed: '执行完成',
  rejected: '已拒绝',
  incomplete: '已批准·执行未完成',
  unverified: '结果待核对',
};

export function executionState(phase: ProposalPhase): ProposalExecutionState {
  if (phase === 'rejecting') return 'pending';
  if (phase === 'accepted') return 'completed';
  return phase;
}

/** Where the card stands, from the saved proposal status and the step's own platform state. */
export function proposalPhase(input: { proposal: ProposalStatus; step: ProposalStepStatus; rejecting?: boolean; checkStatus?: string }): ProposalPhase {
  if (input.proposal === 'pending') return input.rejecting ? 'rejecting' : 'pending';
  if (input.proposal === 'rejected') return 'rejected';
  if (input.step === 'running') return 'running';
  if (input.step === 'waiting_review') return 'unverified';
  if (input.step === 'failed' || input.step === 'rejected' || input.step === 'interrupted') return 'incomplete';
  // A saved batch check can still be running or interrupted after the proposal settled: its result is not finished, only to be checked.
  if (input.checkStatus && ['running', 'interrupted'].includes(input.checkStatus)) return 'unverified';
  return 'completed';
}

/** The decision names the operation the human is authorizing. Only mappings the service actually exposes are listed. */
const APPROVAL_TITLES: Record<string, string> = {
  propose_type_changes: '批准修改结构',
  propose_type_create: '批准新建型号',
  propose_rating_project: '批准新建工程',
  propose_rating_model: '批准绑定型号',
  propose_section_layout: '批准保存敷设',
  propose_study_preview: '批准试算（不保存）',
  propose_fem_verification: '批准建立有限元研究',
  propose_hpc_refinement: '批准提交超算复核',
  propose_study: '批准新建研究',
  propose_study_run: '批准运行校核',
  propose_delivery: '批准导出计算书',
  propose_type_specification: '批准导出规格书',
  propose_rating_table: '批准保存载流量表',
  propose_domain_changes: '批准修改工况',
  propose_method_parameters: '批准修改方法参数',
  propose_type_basis: '批准保存标准依据',
  propose_structure_upload: '批准上传结构表',
  propose_structure_preview: '批准保存结构预览',
  propose_structure_import: '批准导入结构草稿',
  propose_structure_check: '批准批量核对',
};

/** An operation with no mapping keeps the service's own name beside the fallback, so the engineer still knows what is asked. */
export function approvalLabel(operation?: string): string {
  const name = operation?.trim();
  if (name && APPROVAL_TITLES[name]) return APPROVAL_TITLES[name];
  return name ? `批准此提案（${name}）` : '批准此提案';
}

export const REJECT_LABEL = '拒绝提案';
export const CONFIRM_REJECT_LABEL = '确认拒绝';
export const CANCEL_REJECT_LABEL = '取消';

export interface DecisionControl {
  kind: 'approve' | 'reject' | 'confirm' | 'cancel';
  label: string;
  disabled: boolean;
}

/** The controls of one review surface. While a request is in flight both sides of the decision are disabled. */
export function decisionControls(phase: ProposalPhase, operation: string | undefined, busy: boolean): DecisionControl[] {
  if (phase === 'rejecting') return [
    { kind: 'confirm', label: CONFIRM_REJECT_LABEL, disabled: busy },
    { kind: 'cancel', label: CANCEL_REJECT_LABEL, disabled: busy },
  ];
  if (phase !== 'pending') return [];
  return [
    { kind: 'approve', label: approvalLabel(operation), disabled: busy },
    { kind: 'reject', label: REJECT_LABEL, disabled: busy },
  ];
}

/** 超过八项时“完整改动”收起；八项及以内留在同一审阅面上（方案 §4）。 */
export const DIFF_LIMIT = 8;

/** A long diff is entered through one disclosure; a short one stays fully visible in the same review surface. */
export function diffDisclosureLabel(count: number, limit = DIFF_LIMIT): string | undefined {
  return count > limit ? `查看全部 ${count} 项` : undefined;
}

export type ProposalTrigger =
  | 'human-approve'
  | 'human-reject'
  | 'reconnect'
  | 'resend'
  | 'navigate'
  | 'history'
  | 'stop'
  | 'stream-interrupt'
  | 'receipt-lost';
export type ProposalEffect = 'submit-approval' | 'submit-rejection' | 'reread-state' | 'none';

/**
 * What a trigger may do to a proposal. Only an explicit human decision submits a write; stopping, reconnecting, resending,
 * navigating or loading history never approves or replays one, and a lost receipt only re-reads the saved state.
 */
export function proposalEffect(trigger: ProposalTrigger): ProposalEffect {
  switch (trigger) {
    case 'human-approve': return 'submit-approval';
    case 'human-reject': return 'submit-rejection';
    case 'stream-interrupt':
    case 'receipt-lost': return 'reread-state';
    default: return 'none';
  }
}
