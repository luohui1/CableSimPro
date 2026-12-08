// What one turn of a conversation is doing, and what the page may still offer on it, read only from what the sidecar reported. Nothing
// here imports React or the host: the conversation page, the runtime that drives it and frontend/scripts/agent-session-state.test.mjs
// read the same rules, so the words on the page and the guards behind its buttons cannot drift apart.

export type TurnStatus = 'running' | 'waiting_review' | 'stopping' | 'stopped' | 'interrupted' | 'error' | 'done';

/** The state of one turn in the engineer's words. A state that is not one of the seven reads as a finished turn. */
export function turnStatusLabel(status: TurnStatus): string {
  switch (status) {
    case 'running': return '正在生成回答';
    case 'waiting_review': return '等待你审阅';
    case 'stopping': return '正在停止';
    case 'stopped': return '已停止';
    case 'interrupted': return '已中断';
    case 'error': return '出错';
    default: return '已完成';
  }
}

/**
 * Where the turn in hand stands. A stop the person asked for wins over everything, because that is what they are waiting on; a
 * proposal waiting for a person outranks the agent still writing; a turn the sidecar no longer runs keeps its own last state.
 */
export function resolveTurnStatus(input: {
  running: boolean;
  stopping: boolean;
  /** Steps of this turn whose proposal is still `pending`, as the sidecar reported them. */
  pendingProposals: number;
  /** The turn's own last state: `streaming` / `error` / `stopped`, or what the sidecar last recorded for it. */
  lastAssistantStatus?: string;
}): TurnStatus {
  if (input.stopping) return 'stopping';
  if (input.running) return input.pendingProposals > 0 ? 'waiting_review' : 'running';
  if (input.lastAssistantStatus === 'error') return 'error';
  if (input.lastAssistantStatus === 'stopped') return 'stopped';
  // A turn the sidecar recorded as interrupted is not a finished one, and must not read as 已完成.
  if (input.lastAssistantStatus === 'interrupted') return 'interrupted';
  if (input.lastAssistantStatus === 'streaming') return 'running';
  return 'done';
}

/**
 * Whether a turn may offer 重新发送此问题. Only the conversation's last turn that broke off can: the resend repeats its last request,
 * and a later message — an answer, a new ask, or one the sidecar is holding — is what that request now is.
 */
export function canResendTurn(input: { status?: string; isLast: boolean }): boolean {
  return input.isLast === true && (input.status === 'error' || input.status === 'stopped');
}

/** A size in the unit it reads best in (1 MiB, 218 KiB). */
function sizeText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KiB';
  return bytes >= 1024 * 1024 ? `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MiB` : `${Math.max(1, Math.round(bytes / 1024))} KiB`;
}

/**
 * What breaks the attachment rule of one message, or undefined while it holds (exactly at a limit is allowed). The default is the
 * page's own rule: at most 4 structure tables, together no more than 1 MiB.
 */
export function attachmentLimitProblem(count: number, bytes: number, limits?: { count?: number; bytes?: number }): string | undefined {
  const maxCount = limits?.count ?? 4;
  const maxBytes = limits?.bytes ?? 1024 * 1024;
  if (count > maxCount) return `每条消息最多附上 ${maxCount} 份结构表。`;
  if (bytes > maxBytes) return `每条消息的附件合计不能超过 ${sizeText(maxBytes)}，请分开发送。`;
  return undefined;
}
