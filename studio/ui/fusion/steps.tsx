// The tool calls of one stretch of the agent's work, between its sentences: one line that opens into the timeline, then the card of what
// they read. The sidecar sends each step whole as the tool call's result, so one component draws them all.
import { useState } from 'react';
import { RunActivity } from '@/components/ui/assistant-ui/elements/run-activity';
import { ToolCall } from '@/components/ui/assistant-ui/elements/tool-call';
import { ToolTimeline } from '@/components/ui/assistant-ui/elements/tool-timeline';
import { ReasoningRoot, ReasoningTrigger, ReasoningContent } from '@/components/ui/assistant-ui/elements/reasoning';
import { ItemDescription } from '@/components/ui/item';
import { Wrench } from 'lucide-react';
import { useAuiState } from '@assistant-ui/react';
import type { ChatStep, StepStatus } from '@shared/types';
import { isTraceChange } from '@shared/fusion-presentation';
import type { Step, StepParameter, StepState } from '@/kit/chat/steps';
import { StepCards } from './cards';
import { repeatedOpens } from './repeated-opens';

const STEP_STATUS: Record<StepStatus,string> = { running:'运行中', waiting_review:'待审', done:'已完成', failed:'失败', rejected:'已拒绝', interrupted:'已中断' };
const STATE: Record<StepStatus, StepState> = { running: 'running', waiting_review: 'waiting', done: 'done', failed: 'failed', rejected: 'rejected', interrupted: 'interrupted' };

/**
 * The saved facts the conversation carries for one step. Raw tool arguments are not projected, so an empty list is said plainly
 * rather than filled in. The fixed proposal diff, the target and a saved structure source are the parameters the contract does carry.
 */
export function stepParameters(step: ChatStep): StepParameter[] | undefined {
  const facts: StepParameter[] = [];
  if (step.target) facts.push({ label: '目标', value: step.target });
  const changes = step.proposal?.changes ?? [];
  for (const change of changes.filter(change => !isTraceChange(change))) facts.push({ label: change.label, value: change.after });
  const trace = changes.filter(isTraceChange);
  if (trace.length) facts.push({ label: '追溯信息', value: trace.map(change => `${change.label}：${change.after}`).join('；') });
  if (step.card?.kind === 'structure_preview') {
    const view = step.card.view;
    if (view.file) facts.push({ label: '来源文件', value: view.file });
    if (view.sheet) facts.push({ label: '工作表', value: view.sheet });
  }
  return facts.length ? facts : undefined;
}

export function toStep(step: ChatStep): Step {
  // StepCards/ProposalBlock already keep the full diagnostic in their refusal card. Passing it to StepTrace would repeat it in
  // both the task summary and its expanded line. Preserve the original step for the card and keep the timeline's state and label.
  const hasFailureCard = step.proposal
    ? step.proposal.status === 'accepted' && ['failed', 'rejected', 'interrupted'].includes(step.status)
    : step.status === 'failed' && Boolean(step.reason);
  return {
    id: step.id, label: step.label, target: step.target, state: STATE[step.status], notes: step.notes,
    reason: hasFailureCard ? undefined : step.reason,
    seconds: step.duration_ms === undefined ? undefined : step.duration_ms / 1000,
    parameters: stepParameters(step),
  };
}

function Call({ step }: { step: ChatStep }) {
  const [open, setOpen] = useState(false);
  return <><ToolCall label={step.label} activeLabel={step.label} query={step.target ?? step.tool}
    request={(stepParameters(step) ?? []).map(p => p.label + ' · ' + p.value).join('\n') || '未记录参数'}
    result={toStep(step).reason || STEP_STATUS[step.status]} running={step.status === 'running'}
    failed={step.status === 'failed'} open={open} onOpenChange={setOpen} />
    {step.notes?.length ? <ReasoningRoot variant="ghost"><ReasoningTrigger label="结果判读依据" />
      <ReasoningContent>{step.notes.map((note,i)=><ItemDescription key={i}>{note}</ItemDescription>)}</ReasoningContent></ReasoningRoot> : null}</>;
}
export function StepGroup({ indices }: { indices: readonly number[] }) {
  const [open, setOpen] = useState(false);
  const [timeline, setTimeline] = useState(false);
  const parts = useAuiState(state => state.message.parts);
  const steps = indices.flatMap(index => {
    const result = (parts[index] as { result?: ChatStep } | undefined)?.result;
    return result?.type === 'step' ? [result] : [];
  });
  if (!steps.length) return null;
  const repeated = repeatedOpens(parts);
  return <>
    <RunActivity open={open} onOpenChange={setOpen} status={steps.some(s=>s.status==='failed') ? 'error' : steps.some(s=>s.status==='waiting_review') ? 'requires-action' : steps.some(s=>s.status==='running') ? 'running' : 'complete'}
      statusLabel={'工具活动 · ' + steps.length + ' 步'} entries={steps.map(step=>({ id:step.id, kind:'tool', label:step.label, content:<Call step={step} /> }))} />
    {steps.length > 1 && <ToolTimeline open={timeline} onOpenChange={setTimeline} steps={steps.map(step=>({ id:step.id, verb:step.label, chip:STEP_STATUS[step.status], icon:Wrench }))}
      visibleSteps={steps.length} streaming={steps.some(s=>s.status==='running')} stats={[]} restingLabel="工具时间线" activeLabel="运行中的工具" />}
    {steps.map(step => <StepCards key={step.id} step={repeated.has(step.id) ? { ...step, card: undefined } : step} />)}
  </>;
}
