import { useMutation } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useState } from 'react';
import type { ChatStep, Proposal } from '@shared/types';
import { isTraceChange } from '@shared/fusion-presentation';
import { Alert, AlertAction, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { ProposalCard } from '@/kit/chat/cards';
import { proposalEffect, proposalPhase, type ProposalPhase } from '@/kit/chat/proposal-state';
import { Disclosure } from '@/kit/disclosure';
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

/** The human decision is sent to the existing platform proposal; the model has no decision tool. */
export function ProposalBlock({ proposal, step }: { proposal: Proposal; step: ChatStep }) {
  const { sessionId } = useParams({ strict: false }) as { sessionId?: string };
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const decide = useMutation({
    mutationFn: (input: { accept: boolean; note?: string }) => api.decide(proposal.id, input.accept, input.note, sessionId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['chat', sessionId] }),
    onSettled: (_data, _error, input) => { if (input.accept) notifyPlatformChanged(proposal.project_id); },
  });
  const [action, ...rest] = proposal.title.split(' · ');
  const subject = rest.join(' · ') || step.target || '';
  const checkStatus = step.card?.kind === 'structure_check' ? step.card.view.status : undefined;
  const phase: ProposalPhase = proposalPhase({ proposal: proposal.status, step: step.status, rejecting, checkStatus });
  // A decision whose receipt was lost only re-reads the saved state; the request is never re-submitted from here.
  const recovery = decide.isError ? proposalEffect('receipt-lost') : undefined;
  const failure = phase === 'incomplete' ? failureSummary(step.reason) : undefined;
  const incompleteReason = failure
    ? failure.startsWith('已接受') ? failure : `已批准，但执行未完成：${failure}`
    : '已批准，但对话已中断，未收到完成回执；请在工作台核对保存记录。';
  const changes = proposal.changes.filter(change => !isTraceChange(change));
  const trace = proposal.changes.filter(isTraceChange);
  const consequence = proposal.checks?.length || proposal.assumptions?.length || trace.length || phase === 'incomplete' ? <>
    {phase === 'incomplete' && <p className="m-0 break-words">{incompleteReason}</p>}
    {proposal.checks?.length ? <ul className="m-0 list-disc space-y-1 pl-4">{proposal.checks.map((check, index) => <li key={index}>{check}</li>)}</ul> : null}
    {proposal.assumptions?.length ? <Disclosure title="方法适用范围与限制" aside={<span className="text-sm text-ink-2">{proposal.assumptions.length} 项</span>} className="-mx-3 mt-2 border-t border-line">
      <ul className="m-0 list-disc space-y-2 pr-4 pb-3 pl-8">{proposal.assumptions.map((limit, index) => <li key={index}>{limit}</li>)}</ul>
    </Disclosure> : null}
    {trace.length > 0 && <ProposalTrace changes={trace} />}
  </> : undefined;
  return <>
    <ProposalCard proposalId={proposal.id} action={action} operation={proposal.operation} subject={subject} phase={phase}
      busy={decide.isPending || !sessionId}
      changes={changes.map((change, index) => ({ id: `${index}/${change.part}/${change.field}`, label: change.label, before: change.before, after: change.after }))}
      consequence={consequence}
      note={proposal.status === 'rejected' ? proposal.note : note} onNoteChange={setNote}
      onAccept={() => decide.mutate({ accept: true })} onReject={() => setRejecting(true)} onCancelReject={() => setRejecting(false)}
      onConfirmReject={() => decide.mutate({ accept: false, note: note.trim() || undefined })} />
    {recovery === 'reread-state' && <Alert variant="destructive">
      <AlertDescription>决定回执未收到，没有重复提交。请重新读取状态，或在工作台核对保存记录。</AlertDescription>
      <AlertAction>
        <Button variant="outline" size="sm" onClick={() => void queryClient.invalidateQueries({ queryKey: ['chat', sessionId] })}>重新读取状态</Button>
      </AlertAction>
    </Alert>}
  </>;
}

/** Identity and digest values are retained in full, separately from the readable engineering changes. */
export function ProposalTrace({ changes }: { changes: Proposal['changes'] }) {
  return <Disclosure title="追溯信息" aside={<span className="text-sm text-ink-2">{changes.length} 项</span>} className="-mx-3 mt-2 border-t border-line">
    <dl data-proposal-trace className="m-0 grid gap-3 px-3 pb-3 text-xs">
      {changes.map((change, index) => <div key={`${index}/${change.field}`}>
        <dt className="text-ink-2">{change.label}</dt>
        <dd className="m-0 whitespace-pre-wrap break-all text-ink">{change.before !== '—' && <>原值：{change.before}<br /></>}保存值：{change.after}</dd>
      </div>)}
    </dl>
  </Disclosure>;
}
