// The steps of one task, gathered into one line that opens into a timeline (shadcn/ui Trace). Closed by default: the
// line says how the task stands; opened, each step shows what it acted on and the facts worth a look.
import type { ReactNode } from 'react';
import {
  Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle,
} from '@/components/ui/trace';
import { cn } from '@/lib/utils';
import { Disclosure } from '../disclosure';
import { Icon, Spinner } from '../icon';
import { NO_PARAMETERS, NO_RESULTS, isLongTrace } from './step-facts';

export type StepState = 'running' | 'done' | 'failed' | 'waiting' | 'rejected' | 'interrupted';

/** One saved fact the step used: the target, the fixed proposal diff, the saved input or a source field. */
export interface StepParameter {
  label: string;
  value: string;
}

export interface Step {
  id: string;
  /** The operation as the workbench names it: 运行校核. */
  label: string;
  /** What it acted on, in a few words: 工程「YJV22-8.7/15 3×240 直埋载流量校核」. */
  target?: string;
  state: StepState;
  /** What the step used, when the conversation carries it. Absent is said plainly, never filled in. */
  parameters?: StepParameter[];
  /** Facts from the result, shown when the step is opened. */
  notes?: string[];
  /** Why it failed or was refused. Always shown. */
  reason?: string;
  seconds?: number;
}

const ICON: Record<StepState, () => ReactNode> = {
  running: () => <Spinner />,
  done: () => <Icon name="action/check" />,
  failed: () => <Icon name="status/error" />,
  waiting: () => <Icon name="agent/proposal" />,
  rejected: () => <Icon name="agent/reject" />,
  interrupted: () => <Icon name="action/minus" />,
};
const LINE = { running: 'running', done: undefined, failed: 'error', waiting: 'waiting', rejected: 'error', interrupted: 'pending' } as const;

const duration = (seconds: number | undefined) =>
  seconds === undefined || seconds < 0.1 ? '' : `${seconds.toFixed(seconds >= 10 ? 0 : 1)} 秒`;

function StepLine({ step }: { step: Step }) {
  const head = <TraceLine status={LINE[step.state]}>
    <TraceIcon>{ICON[step.state]()}</TraceIcon>
    <TraceTitle className="min-w-0 whitespace-normal">
      <span className="line-clamp-2 break-words font-medium">{step.label}</span>
      {step.target && <span className="ml-2 line-clamp-2 break-words">{step.target}</span>}
    </TraceTitle>
    {duration(step.seconds) && <TraceDescription>{duration(step.seconds)}</TraceDescription>}
  </TraceLine>;
  const reason = step.reason && <p className="m-0 mt-1 ml-6 text-sm text-error">{step.reason}</p>;
  const parameters = step.parameters?.length ? step.parameters : undefined;
  if (!parameters && !step.notes?.length) return <div data-step={step.state}>{head}{reason}</div>;
  return <TraceCollapsible data-step={step.state}>
    <TraceCollapsibleTrigger>{head}</TraceCollapsibleTrigger>
    {reason}
    <TraceCollapsibleContent>
      <div className="flex flex-col">
        <Disclosure title="使用的参数">
          {parameters ? <dl className="m-0 grid grid-cols-label gap-x-3 gap-y-2 px-3 pt-1 pb-3">
            {parameters.map((fact, index) => <div className="contents" key={`${index}/${fact.label}`}>
              <dt className="min-w-0 break-words text-sm text-ink-2">{fact.label}</dt>
              <dd className="m-0 min-w-0 break-words text-sm text-ink">
                {isLongTrace(fact.value)
                  ? <Disclosure title="完整值" className="border-b-0"><p className="m-0 px-3 pt-1 pb-3 break-words whitespace-pre-wrap text-sm text-ink-2">{fact.value}</p></Disclosure>
                  : fact.value}
              </dd>
            </div>)}
          </dl> : <p className="m-0 px-3 pt-1 pb-3 text-sm text-ink-2">{NO_PARAMETERS}</p>}
        </Disclosure>
        <Disclosure title="返回结果">
          {step.notes?.length ? <ul className="m-0 flex list-none flex-col gap-1 px-3 pt-1 pb-3 text-sm">
            {step.notes.map((note, index) => <li key={index}>
              {isLongTrace(note)
                ? <Disclosure title="完整追溯信息" className="border-b-0"><p className="m-0 px-3 pt-1 pb-3 break-words whitespace-pre-wrap text-sm text-ink-2">{note}</p></Disclosure>
                : note}
            </li>)}
          </ul> : <p className="m-0 px-3 pt-1 pb-3 text-sm text-ink-2">{NO_RESULTS}</p>}
        </Disclosure>
      </div>
    </TraceCollapsibleContent>
  </TraceCollapsible>;
}

/** One line for the whole task, from the steps' states: working, waiting for a person, failed, or done. */
function summary(steps: Step[]): { icon: ReactNode; title: ReactNode; detail: string; status: (typeof LINE)[StepState]; reason?: string } {
  const at = (step: Step) => `第 ${steps.indexOf(step) + 1} 步`;
  // A step that failed ends the task only when nothing was done after it; otherwise the task went on and the line says so.
  const last = steps[steps.length - 1];
  const failed = last && (last.state === 'failed' || last.state === 'rejected') ? last : undefined;
  if (failed) return { icon: ICON[failed.state](), title: `${failed.label}${failed.state === 'rejected' ? '被拒绝' : '没有完成'}`, detail: at(failed), status: 'error', reason: failed.reason };
  const waiting = steps.find(step => step.state === 'waiting');
  if (waiting) return { icon: ICON.waiting(), title: `等你审阅：${waiting.label}`, detail: at(waiting), status: 'waiting' };
  const running = steps.find(step => step.state === 'running');
  if (running) return { icon: ICON.running(), title: <>{running.label}{running.target && <span className="ml-2">{running.target}</span>}</>, detail: at(running), status: 'running' };
  const stopped = steps.find(step => step.state === 'interrupted');
  if (stopped) return { icon: ICON.interrupted(), title: '已中止', detail: at(stopped), status: 'pending' };
  const total = steps.reduce((sum, step) => sum + (step.seconds ?? 0), 0);
  const missed = steps.filter(step => step.state === 'failed' || step.state === 'rejected').length;
  const done = steps.length - missed;
  return { icon: ICON.done(), title: missed ? `完成 ${done} 步，${missed} 步没有完成` : `完成 ${done} 步`, detail: duration(total), status: undefined };
}

export function StepTrace({ steps, defaultOpen = false, className }: { steps: Step[]; defaultOpen?: boolean; className?: string }) {
  const line = summary(steps);
  return <Trace className={cn('gap-0', className)} data-steps={steps.length}>
    <TraceCollapsible defaultOpen={defaultOpen}>
      <TraceCollapsibleTrigger className="h-8 rounded-full border border-line bg-surface pr-2 pl-3 hover:bg-subtle">
        <TraceLine status={line.status}>
          <TraceIcon>{line.icon}</TraceIcon>
          <TraceTitle>{line.title}</TraceTitle>
          {line.detail && <TraceDescription>{line.detail}</TraceDescription>}
        </TraceLine>
      </TraceCollapsibleTrigger>
      {line.reason && <p className="m-0 mt-1 ml-6 text-sm text-error">{line.reason}</p>}
      <TraceCollapsibleContent>
        <Trace className="gap-2">{steps.map(step => <StepLine key={step.id} step={step} />)}</Trace>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  </Trace>;
}
