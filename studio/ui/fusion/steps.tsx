// The tool calls of one stretch of the agent's work, between its sentences: one line that opens into the timeline, then the card of what
// they read. The sidecar sends each step whole as the tool call's result, so one component draws them all.
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { makeAssistantToolUI, MessagePrimitive, type ToolCallMessagePartProps } from '@assistant-ui/react';
import { ReasoningRoot, ReasoningTrigger, ReasoningContent } from '@/components/ui/assistant-ui/elements/reasoning.aui';
import { ToolCall } from '@/components/ui/assistant-ui/elements/tool-call';
import { ToolGroup } from '@/components/ui/assistant-ui/elements/tool-group.aui';
import { MessageTiming } from '@/components/ui/assistant-ui/elements/message-timing';
import { ItemDescription } from '@/components/ui/item';
import { CheckCircle2, CircleAlert, ClipboardList, Clock3, FileCheck2, FileOutput, FlaskConical, Gauge, Layers3, LoaderCircle, Terminal } from 'lucide-react';
import { useAuiState } from '@assistant-ui/react';
import type { ChatStep, StepStatus } from '@shared/types';
import { caseName, conditionName, entityName, isTraceChange, parameterField, parameterSummary, quantityName, runStatusNames } from '@shared/fusion-presentation';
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

function elapsed(ms: number) {
  return ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s';
}

interface RecordedStep extends ChatStep { input?: Record<string,unknown>; output?: string }

const statusBadge = {
  running: 'current', waiting_review: 'review', done: 'passed', failed: 'failed', rejected: 'failed', interrupted: 'stale',
} as const;

function toolIcon(step: ChatStep) {
  if (step.proposal) return FileCheck2;
  if (step.tool === 'task_plan') return ClipboardList;
  if (step.card?.kind === 'saved_file') return FileOutput;
  if (/preview|compare|baseline/.test(step.tool)) return FlaskConical;
  if (/run|rating/.test(step.tool)) return Gauge;
  return Terminal;
}

const traceLabels: Record<string,string> = {
  workspace_id: '工程标识', study_id: '研究标识', run_id: '运行标识', run_ids: '保存运行',
  case_id: '工况', entity_id: '对象', goals: '任务目标', condition: '分析口径', status: '状态',
  path: '参数', value: '值', changes: '参数改动', preview: '试算', persisted: '已保存',
};

function displayTrace(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value.startsWith('/input/')) return parameterField(value).label;
    if (/^case-\d+$/.test(value)) return caseName(value);
    if (/^(?:cable|circuit)\//.test(value)) return entityName(value);
    return runStatusNames[value] ?? conditionName(value);
  }
  if (Array.isArray(value)) return value.map(displayTrace);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).map(([key, item]) => key.startsWith('/input/')
      ? [parameterField(key).label, parameterSummary(key, item)]
      : [traceLabels[key] ?? quantityName(key,key), displayTrace(item)]);
    return new Set(entries.map(([key]) => key)).size === entries.length
      ? Object.fromEntries(entries) : entries.map(([label, item]) => ({字段:label, 内容:item}));
  }
  return value;
}

function traceOutput(output: string) {
  try { return JSON.stringify(displayTrace(JSON.parse(output)), null, 2); }
  catch { return output; }
}

function callSummary(step: RecordedStep) {
  const input = step.input ?? {};
  if (step.tool === 'read' && input.path === 'ampacity-rating') return '载流量计算';
  if (step.tool === 'task_plan') return Array.isArray(input.goals) ? `${input.goals.length} 项任务目标` : '';
  const changes = input.changes;
  const parameters = changes && !Array.isArray(changes) && typeof changes === 'object'
    ? Object.entries(changes).map(([path,value]) => parameterSummary(path,value)) : [];
  if (typeof input.path === 'string' && input.path.startsWith('/input/')) parameters.push(parameterSummary(input.path,input.value));
  const target = step.target && !/^(?:\/input\/|case-\d+$|[a-z_]+(?:,\s*[a-z_]+)+$)/.test(step.target) ? conditionName(step.target) : '';
  return [target, typeof input.case_id === 'string' ? caseName(input.case_id) : '', ...parameters].filter(Boolean).join(' · ');
}

function Call({result}: ToolCallMessagePartProps) {
  const step = result as RecordedStep | undefined;
  const parts = useAuiState(state => state.message.parts);
  const [open, setOpen] = useState(false);
  if (!step || step.type !== 'step') return null;
  const repeated = repeatedOpens(parts).has(step.id);
  const target = callSummary(step);
  const Icon = toolIcon(step);
  const StatusIcon = step.status === 'done' ? CheckCircle2 : step.status === 'running' ? LoaderCircle
    : step.status === 'failed' || step.status === 'rejected' ? CircleAlert : Clock3;
  const hasResult = Boolean(step.card || step.proposal || ('activity' in step && step.activity) || step.notes?.length || step.reason);
  return <ToolCall
    label={step.label} activeLabel={step.label} query={target} open={open} onOpenChange={setOpen}
    running={step.status === 'running'}
    icon={<span className="grid size-7 shrink-0 place-items-center rounded-md bg-primary-soft text-primary"><Icon className="size-4" /></span>}
    status={<span className="flex shrink-0 flex-col items-end gap-0.5 sm:flex-row sm:items-center sm:gap-2">
      <Badge variant={statusBadge[step.status]}><StatusIcon />{STEP_STATUS[step.status]}</Badge>
      {step.duration_ms != null && <MessageTiming className="w-auto whitespace-nowrap" stats={[{label:'耗时',value:elapsed(step.duration_ms)}]} />}
    </span>}
    request={step.input ? JSON.stringify(displayTrace(step.input), null, 2) : '此记录未提供参数'}
    result={step.output ? traceOutput(step.output) : step.reason || (step.status === 'running' ? '等待工具返回' : STEP_STATUS[step.status])}
    className="min-w-0 max-w-none rounded-lg border border-line bg-card"
  >
    {hasResult && <div className="min-w-0 space-y-2 px-3 pb-3 empty:hidden">
      <StepCards step={repeated && step.card?.kind === 'open' && !new URL(step.card.href).searchParams.has('run') ? {...step,card:undefined} : step} />
      {step.notes?.length ? <ReasoningRoot variant="ghost"><ReasoningTrigger label="判读依据" />
        <ReasoningContent>{step.notes.map((note,i) => <ItemDescription key={i}>{note}</ItemDescription>)}</ReasoningContent></ReasoningRoot> : null}
    </div>}
  </ToolCall>;
}

function RegisterTool({ name }: { name: string }) {
  const [Registration] = useState(() => makeAssistantToolUI({toolName:name, render:Call}));
  return <Registration />;
}

export function ToolRegistry({names}: {names: string[]}) {
  return <>{names.map(name => <RegisterTool key={name} name={name} />)}</>;
}

const components = {tools:{Fallback:Call}};

export function ToolCalls({ indices }: { indices: readonly number[] }) {
  const parts = useAuiState(state => state.message.parts);
  const stepAt = (i: number) => (parts[i] as {result?: RecordedStep})?.result;
  const visible = indices.filter(i => stepAt(i)?.tool !== 'task_plan' || stepAt(i)?.status !== 'done');
  if (!visible.length) return null;
  const steps = visible.map(stepAt);
  const pending = steps.some(step => step?.proposal?.status === 'pending');
  const running = steps.some(step => step?.status === 'running');
  const failed = steps.some(step => step?.status === 'failed' || step?.status === 'interrupted' || step?.status === 'rejected');
  const calls = visible.map(i => <MessagePrimitive.PartByIndex key={i} index={i} components={components} />);
  if (visible.length === 1) return <>{calls}</>;
  return <ToolGroup.Root key={pending ? 'review' : 'calls'} defaultOpen={pending} className="min-w-0 border-line bg-surface">
    <ToolGroup.Trigger count={visible.length} active={running} label={<span className="flex flex-wrap items-center gap-2">
      <Layers3 className="size-4 text-primary" />工具调用 · {visible.length} 步
      <Badge variant={pending ? 'review' : failed ? 'failed' : running ? 'current' : 'passed'}>{pending ? '待审' : failed ? '有未完成步骤' : running ? '运行中' : '已完成'}</Badge>
    </span>} />
    <ToolGroup.Content>{calls}</ToolGroup.Content>
  </ToolGroup.Root>;
}
