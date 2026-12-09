// The tool calls of one stretch of the agent's work, between its sentences: one line that opens into the timeline, then the card of what
// they read. The sidecar sends each step whole as the tool call's result, so one component draws them all.
import { useState } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Disclosure } from '@/kit/disclosure';
import { makeAssistantToolUI, MessagePrimitive, type ToolCallMessagePartProps } from '@assistant-ui/react';
import { ReasoningRoot, ReasoningTrigger, ReasoningContent } from '@/components/ui/assistant-ui/elements/reasoning';
import { ItemDescription } from '@/components/ui/item';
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

interface RecordedStep extends ChatStep { input?: Record<string,unknown>; output?: string }

function Call({result}: ToolCallMessagePartProps) {
  const step = result as RecordedStep | undefined;
  const parts = useAuiState(state => state.message.parts);
  if (!step || step.type !== 'step') return null;
  const repeated = repeatedOpens(parts).has(step.id);
  const seconds = step.duration_ms == null ? '' : step.duration_ms < 1000 ? step.duration_ms + ' ms' : (step.duration_ms / 1000).toFixed(1) + ' s';
  const input = step.input ?? {};
  const target = step.target || stepParameters(step)?.[0]?.value || (typeof input.path === 'string' ? input.path : typeof input.case_id === 'string' ? input.case_id : Object.keys(input).join(', '));
  const summary = <ItemDescription className="block truncate text-left" title={target}>{target}</ItemDescription>;
  return <Disclosure key={step.proposal?.status === 'pending' ? 'review' : 'call'} title={<>{step.label}{target && summary}</>} aside={<Badge variant="secondary">{STEP_STATUS[step.status]} {seconds}</Badge>}
    defaultOpen={Boolean(step.proposal?.status === 'pending')} className="[&>button]:h-auto [&>button]:min-h-10 [&>button]:py-2" >
    <CardContent className="min-w-0 space-y-3 px-3 pb-3">
      <StepCards step={repeated && step.card?.kind === 'open' && !new URL(step.card.href).searchParams.has('run') ? {...step,card:undefined} : step} />
      {step.notes?.length ? <ReasoningRoot variant="ghost"><ReasoningTrigger label="判读依据" />
        <ReasoningContent>{step.notes.map((note,i) => <ItemDescription key={i}>{note}</ItemDescription>)}</ReasoningContent></ReasoningRoot> : null}
      <Disclosure title="输入与输出"><CardContent className="max-h-72 overflow-auto px-3 pb-3">
        <ItemDescription>输入 · {step.tool}</ItemDescription>
        <pre className="whitespace-pre-wrap break-all text-xs">{step.input ? JSON.stringify(step.input,null,2) : '此记录未提供参数'}</pre>
        <ItemDescription>输出</ItemDescription>
        <pre className="whitespace-pre-wrap break-all text-xs">{step.output || step.reason || (step.status === 'running' ? '等待工具返回' : step.notes?.join('\n') || STEP_STATUS[step.status])}</pre>
      </CardContent></Disclosure>
    </CardContent>
  </Disclosure>;
}

function RegisterTool({ name }: { name: string }) {
  const [Registration] = useState(() => makeAssistantToolUI({toolName:name, render:Call}));
  return <Registration />;
}

export function ToolRegistry({names}: {names: string[]}) {
  return <>{names.map(name => <RegisterTool key={name} name={name} />)}</>;
}

const components = {tools:{Fallback:Call}};

export function StepGroup({ indices }: { indices: readonly number[] }) {
  const parts = useAuiState(state => state.message.parts);
  const pending = indices.some(i => (parts[i] as {result?: ChatStep})?.result?.proposal?.status === 'pending');
  const calls = indices.map(i => <MessagePrimitive.PartByIndex key={i} index={i} components={components} />);
  return <Card data-slot="tool-group" className="min-w-0 gap-0 overflow-hidden rounded-lg py-0">
    {indices.length > 1 ? <Disclosure key={String(pending)} title={'工具调用 · ' + indices.length + ' 步'} defaultOpen={pending}>
      {calls}</Disclosure> : calls}
  </Card>;
}
