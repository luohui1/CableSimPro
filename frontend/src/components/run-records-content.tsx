import { EngineeringGrid } from './engineering-grid';
import { StatusMark, type StatusKind } from './status-mark';
import { ToolTimeline, type ToolTimelineItem } from './ai/tool-timeline';
import { VersionNotice } from './version-notice';
import { isVersionStale } from '@/lib/version-status';
import { displayName } from '@/lib/display-names';
import { optionalRecord, text } from '@/api/client';
import { useState } from 'react';
import { Button } from './ui/button';
import { RunRecordsComparison } from './run-records-comparison';
import { statusLabel as sharedStatus } from '@/lib/status-vocabulary';
import { formatDateTime } from '@/lib/format';
import { savedRunLabel } from './study-run-label';
import { StudyRemoteProgress } from './study-run-control';

const statusLabel = (status: string) => sharedStatus(status, '状态未记录');
const time = (value: unknown) => formatDateTime(text(value));
export default function RunRecordsContent({runs, selectedId, onSelect, workspace, studyId, disabledReason}: {
  runs: Record<string, unknown>[]; selectedId?: string; onSelect: (id: string) => void; workspace?: string; studyId?: string; disabledReason?: string;
}) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [comparing, setComparing] = useState<string[]>([]);
  type RunRow = { id: string; label: string; status: string; statusText: string; kind: StatusKind; method: string; updatedAt: string };
  const rows: RunRow[] = [...runs].reverse().map(run => {
    const status = text(run.status), historical = run.freshness === 'historical' || isVersionStale(run);
    const method = optionalRecord(run.method || optionalRecord(optionalRecord(run.snapshot).definition).method);
    const kind: StatusKind = historical ? 'historical' : ['accepted','queued','running','validating'].includes(status) ? 'running' : ['succeeded','partial'].includes(status) ? 'success' : 'error';
    return {
      id: text(run.id),
      label: savedRunLabel(run),
      status,
      statusText: (historical ? '历史 · ' : '') + statusLabel(status),
      kind,
      method: displayName(text(method.plugin_id)),
      updatedAt: time(run.finished || run.created),
    };
  });
  const selected = runs.find(run => run.id === selectedId) || runs.at(-1);
  const timeline: ToolTimelineItem[] = selected ? [
    {id:'accepted', verb:'受理运行', status:'complete', time:time(selected.created)},
    ...(selected.finished ? [{id:'finished', verb:statusLabel(text(selected.status)), status:(selected.status === 'failed' ? 'failed' : 'complete') as ToolTimelineItem['status'], time:time(selected.finished)}] : [{id:'current', verb:statusLabel(text(selected.status)), status:(['running','validating'].includes(text(selected.status)) ? 'running' : 'pending') as ToolTimelineItem['status']}]),
  ] : [];
  return <div className="run-records-content" aria-label="研究运行记录">
    {selected && <StudyRemoteProgress run={selected} />}
    {workspace && <section aria-label="选择运行对比"><h3>对比两次运行</h3>
      <div className="run-comparison-choices">{[...runs].reverse().map(run => <label className="inspector-lead" key={text(run.id)}>
        <input type="checkbox" data-run-id={text(run.id)} aria-label={`对比 ${savedRunLabel(run)} · ${statusLabel(text(run.status))}`} checked={chosen.includes(text(run.id))}
          disabled={!['succeeded','partial','failed'].includes(text(run.status)) || chosen.length === 2 && !chosen.includes(text(run.id))}
          onChange={event => { setChosen(ids => event.target.checked ? [...ids, text(run.id)] : ids.filter(id => id !== run.id)); setComparing([]); }} />
        {savedRunLabel(run)} · {statusLabel(text(run.status))}
      </label>)}</div>
      <Button size="compact" disabled={chosen.length !== 2} onClick={() => setComparing([...chosen])}>对比所选运行</Button>
      {comparing.length === 2 && <RunRecordsComparison workspace={workspace} ids={comparing} />}
    </section>}
    <EngineeringGrid<RunRow>
      label="运行记录列表"
      rows={rows}
      selectedId={selected ? text(selected.id) : undefined}
      onSelect={(row) => onSelect(row.id)}
      columns={[
        { id: 'label', label: '运行', flex: 1.4, minWidth: 150, sortValue: r => r.label, render: r => r.label },
        { id: 'status', label: '状态', width: 118, minWidth: 96, sortValue: r => r.statusText, render: r => <StatusMark kind={r.kind} label={r.statusText} /> },
        { id: 'method', label: '方法', flex: 1, minWidth: 110, sortValue: r => r.method, render: r => r.method || '—' },
        { id: 'updatedAt', label: '时间', width: 136, minWidth: 120, numeric: true, sortValue: r => r.updatedAt, filterValue: r => r.updatedAt, render: r => r.updatedAt },
      ]}
    />
    {!!timeline.length && <ToolTimeline title="运行时间线" items={timeline} />}
    {workspace && studyId && [...runs].reverse().filter(isVersionStale).map(run => <div key={text(run.id)} className="stale-banner"><span>{time(run.created)}</span><VersionNotice value={run} target={{wid:workspace,sid:studyId,module:text(optionalRecord(run.snapshot).module)||undefined}} disabledReason={disabledReason} onComplete={next => onSelect(text(next.id))} /></div>)}
  </div>;
}
