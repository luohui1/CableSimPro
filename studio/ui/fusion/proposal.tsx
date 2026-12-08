import { useMutation } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import type { ChatStep, Proposal } from '@shared/types';
import { ApprovalCard } from '@/components/ui/assistant-ui/elements/approval-card';
import { DataTable } from '@/components/ui/assistant-ui/elements/data-table';
import { Textarea } from '@/components/ui/textarea';
import { Alert, AlertAction, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

import { approvalLabel, DIFF_LIMIT, executionState, EXECUTION_LABELS, proposalPhase } from '@/kit/chat/proposal-state';

import { api } from '@/state/api';
import { queryClient } from '@/state/queries';
import { notifyPlatformChanged } from './open';

/** Interrupted batch tools retain their full saved receipt for the model and result card; the warning itself stays readable. */
function failureSummary(reason: string | undefined): string | undefined {
  if (!reason) return reason;
  try {
    const result = JSON.parse(reason);
    if (result?.status === 'error' && result?.data?.receipt?.kind === 'structure_check' && typeof result.summary === 'string') return result.summary;
  } catch { /* Ordinary platform refusals are already plain text. */ }
  return reason;
}


export function ProposalChanges({ changes }: { changes: Proposal['changes'] }) {
  return <DataTable locale="zh-CN" columns={[{ key: 'label', label: '字段' }, { key: 'before', label: '原值' }, { key: 'after', label: '拟保存值' }]}
    rows={changes.map(change => ({ label: change.label, before: change.before, after: change.after }))} />;
}

export function ProposalBlock({ proposal, step }: { proposal: Proposal; step: ChatStep }) {
  const { sessionId } = useParams({ strict: false }) as { sessionId?: string };
  const key = 'fusion-decision/' + sessionId + '/' + proposal.id;
  const [sentHere, setSubmitted] = useState(() => sessionStorage.getItem(key) !== null);
  const submitted = sentHere || Boolean((proposal as Proposal & { decisionSent?: boolean }).decisionSent);
  const lock = useRef(submitted);
  const [expanded, setExpanded] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const decide = useMutation({
    retry: false,
    mutationFn: (accept: boolean) => api.decide(proposal.id, accept, accept ? undefined : note.trim() || undefined, sessionId),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['chat', sessionId] });
      notifyPlatformChanged(proposal.project_id);
    },
  });
  const long = proposal.changes.length > DIFF_LIMIT;
  const pending = proposal.status === 'pending';
  const enabled = Boolean(sessionId) && pending && !submitted && (!long || expanded);
  function submit(accept: boolean) {
    if (!enabled || lock.current) return;
    lock.current = true;
    sessionStorage.setItem(key, 'submitted');
    setSubmitted(true);
    decide.mutate(accept);
  }
  const phase = proposalPhase({ proposal: proposal.status, step: step.status,
    checkStatus: step.card?.kind === 'structure_check' ? step.card.view.status : undefined });
  const label = pending && submitted ? decide.isPending ? '正在提交决定' : '待核对' : EXECUTION_LABELS[executionState(phase)];
  return <ApprovalCard data-proposal-id={proposal.id} className="max-w-full" state={pending ? 'request' : phase === 'rejected' ? 'denied' : phase === 'running' ? 'running' : 'done'}
    title={proposal.title} subtitle={pending ? label : ''} statusLabel={label} disabled={!enabled}
    allowOnceLabel={rejecting ? '取消' : approvalLabel(proposal.operation)} denyLabel={rejecting ? '确认拒绝' : '拒绝提案'}
    onAllowOnce={pending && !submitted ? () => rejecting ? setRejecting(false) : submit(true) : undefined}
    onDeny={pending && !submitted ? () => { if (enabled) rejecting ? submit(false) : setRejecting(true); } : undefined}>
    {long && <Button variant="outline" size="sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? '收起完整差异' : '查看全部 ' + proposal.changes.length + ' 项'}
    </Button>}
    {(!long || expanded) && <ProposalChanges changes={proposal.changes} />}
    {[...(proposal.checks ?? []), ...(proposal.assumptions ?? [])].map((line, index) => <AlertDescription key={index}>{line}</AlertDescription>)}
    {phase === 'incomplete' && <Alert variant="destructive"><AlertDescription>{failureSummary(step.reason) || '执行中断，请核对已保存记录。'}</AlertDescription></Alert>}
    {rejecting && enabled && <Textarea aria-label="拒绝原因" placeholder="拒绝原因（可选）" value={note} onChange={e => setNote(e.target.value)} />}
    {pending && submitted && !decide.isPending && <Alert><AlertDescription>决定回执待核对。</AlertDescription><AlertAction>
      <Button variant="outline" size="sm" onClick={() => void queryClient.invalidateQueries({ queryKey: ['chat', sessionId] })}>重新读取状态</Button>
    </AlertAction></Alert>}
  </ApprovalCard>;
}
