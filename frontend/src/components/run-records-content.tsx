import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { EngineeringGrid, type EngineeringColumn } from './engineering-grid';
import { StatusMark, type StatusKind } from './status-mark';
import { ToolTimeline, type ToolTimelineItem } from './ai/tool-timeline';
import { VersionNotice } from './version-notice';
import { isVersionStale } from '@/lib/version-status';
import { displayName } from '@/lib/display-names';
import { numeric, optionalRecord, text } from '@/api/client';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { RunRecordsComparison } from './run-records-comparison';
import { statusLabel as sharedStatus } from '@/lib/status-vocabulary';
import { formatDateTime } from '@/lib/format';
import { withStudyRunOrdinals } from './study-run-label';
import { StudyRemoteProgress } from './study-run-control';
import './run-records-comparison.css';

const statusLabel = (status: string) => sharedStatus(status, '状态未记录');
const time = (value: unknown) => formatDateTime(text(value));

type RunRow = {
  id: string;
  sequence: number | null;
  label: string;
  status: string;
  statusText: string;
  kind: StatusKind;
  method: string;
  updatedAt: string;
  comparable: boolean;
};

type CompareContextValue = {
  chosen: string[];
  toggleRun: (runId: string, nextChecked: boolean) => void;
};

const RunCompareContext = createContext<CompareContextValue>({
  chosen: [],
  toggleRun: () => {},
});

function RunCompareCheckbox({ row }: { row: RunRow }) {
  const { chosen, toggleRun } = useContext(RunCompareContext);
  const checked = chosen.includes(row.id);
  const disabled = !row.comparable || (chosen.length >= 2 && !checked);
  return (
    <span
      className="run-grid-check-cell"
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <Checkbox
        className="run-grid-checkbox"
        data-run-id={row.id}
        aria-label={`对比 ${row.label} · ${row.statusText}`}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => toggleRun(row.id, next === true)}
      />
    </span>
  );
}

export default function RunRecordsContent({
  runs,
  ordinals,
  selectedId,
  onSelect,
  workspace,
  studyId,
  disabledReason,
}: {
  runs: Record<string, unknown>[];
  ordinals: Record<string, number>;
  selectedId?: string;
  onSelect: (id: string) => void;
  workspace?: string;
  studyId?: string;
  disabledReason?: string;
}) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [comparing, setComparing] = useState<string[]>([]);

  const toggleRun = useCallback((runId: string, nextChecked: boolean) => {
    setChosen((ids) => {
      if (nextChecked) {
        if (ids.includes(runId) || ids.length >= 2) return ids;
        return [...ids, runId];
      }
      return ids.filter((id) => id !== runId);
    });
    setComparing([]);
  }, []);

  const compareCtx = useMemo(() => ({ chosen, toggleRun }), [chosen, toggleRun]);

  const numberedRuns = useMemo<Record<string, unknown>[]>(
    () => withStudyRunOrdinals(runs, ordinals),
    [runs, ordinals],
  );
  const rows: RunRow[] = useMemo(() => {
    return [...numberedRuns].reverse().map((run) => {
      const id = text(run.id);
      const seq = numeric(run.sequence);
      const status = text(run.status);
      const historical = run.freshness === 'historical' || isVersionStale(run);
      const method = optionalRecord(
        run.method || optionalRecord(optionalRecord(run.snapshot).definition).method,
      );
      const kind: StatusKind = historical
        ? 'historical'
        : ['accepted', 'queued', 'running', 'validating'].includes(status)
          ? 'running'
          : ['succeeded', 'partial'].includes(status)
            ? 'success'
            : 'error';
      const comparable = ['succeeded', 'partial', 'failed'].includes(status);
      return {
        id,
        sequence: seq,
        label: seq !== null ? `第 ${seq} 次运行` : '保存运行',
        status,
        statusText: (historical ? '历史 · ' : '') + statusLabel(status),
        kind,
        method: displayName(text(method.plugin_id)),
        updatedAt: time(run.finished || run.created),
        comparable,
      };
    });
  }, [numberedRuns]);

  const columns = useMemo<EngineeringColumn<RunRow>[]>(() => {
    const base: EngineeringColumn<RunRow>[] = [
      {
        id: 'label',
        label: '运行',
        width: 108,
        minWidth: 96,
        sortValue: (r) => r.sequence ?? r.label,
        filterValue: (r) => r.label,
        render: (r) => r.label,
      },
      {
        id: 'status',
        label: '状态',
        width: 116,
        minWidth: 104,
        sortValue: (r) => r.statusText,
        filterValue: (r) => r.statusText,
        render: (r) => <StatusMark kind={r.kind} label={r.statusText} />,
      },
      {
        id: 'method',
        label: '方法',
        flex: 1,
        minWidth: 128,
        sortValue: (r) => r.method,
        render: (r) => r.method || '—',
      },
      {
        id: 'updatedAt',
        label: '时间',
        width: 144,
        minWidth: 136,
        numeric: true,
        filterType: 'text',
        sortValue: (r) => r.updatedAt,
        filterValue: (r) => r.updatedAt,
        render: (r) => r.updatedAt,
      },
    ];
    if (!workspace) return base;
    return [
      {
        id: 'compare',
        label: '',
        width: 40,
        minWidth: 40,
        maxWidth: 40,
        sortable: false,
        filter: false,
        resizable: false,
        render: (r) => <RunCompareCheckbox row={r} />,
      },
      ...base,
    ];
  }, [workspace]);

  const selected = numberedRuns.find((run) => run.id === selectedId) || numberedRuns.at(-1);
  const timeline: ToolTimelineItem[] = selected
    ? [
        { id: 'accepted', verb: '受理运行', status: 'complete', time: time(selected.created) },
        ...(selected.finished
          ? [
              {
                id: 'finished',
                verb: statusLabel(text(selected.status)),
                status: (selected.status === 'failed' ? 'failed' : 'complete') as ToolTimelineItem['status'],
                time: time(selected.finished),
              },
            ]
          : [
              {
                id: 'current',
                verb: statusLabel(text(selected.status)),
                status: (['running', 'validating'].includes(text(selected.status))
                  ? 'running'
                  : 'pending') as ToolTimelineItem['status'],
              },
            ]),
      ]
    : [];

  return (
    <div className="run-records-content" aria-label="研究运行记录">
      {selected && <StudyRemoteProgress run={selected} />}
      {workspace && (
        <div className="run-records-toolbar" role="region" aria-label="选择运行对比">
          <span className="run-records-hint">
            {chosen.length === 2
              ? '已选 2 次运行'
              : chosen.length === 1
                ? '已选 1/2 次运行，再勾选 1 行即可对比'
                : '勾选最多 2 次运行对比输入与结论'}
          </span>
          <Button
            size="compact"
            variant="outline"
            disabled={chosen.length !== 2}
            onClick={() => setComparing([...chosen])}
          >
            对比所选运行
          </Button>
        </div>
      )}
      <RunCompareContext.Provider value={compareCtx}>
        <EngineeringGrid<RunRow>
          className="run-records-grid"
          label="运行记录列表"
          rowLabel={(row) => `${row.label} · ${row.statusText}`}
          rows={rows}
          selectedId={selected ? text(selected.id) : undefined}
          onSelect={(row) => onSelect(row.id)}
          columns={columns}
        />
      </RunCompareContext.Provider>
      {workspace && comparing.length === 2 && (
        <RunRecordsComparison workspace={workspace} ids={comparing} ordinals={Object.fromEntries(numberedRuns.map(run => [text(run.id), numeric(run.sequence) ?? 0]))} />
      )}
      {!!timeline.length && <ToolTimeline title="运行时间线" items={timeline} />}
      {workspace &&
        studyId &&
        [...runs]
          .reverse()
          .filter(isVersionStale)
          .map((run) => (
            <div key={text(run.id)} className="stale-banner">
              <span>{time(run.created)}</span>
              <VersionNotice
                value={run}
                target={{
                  wid: workspace,
                  sid: studyId,
                  module: text(optionalRecord(run.snapshot).module) || undefined,
                }}
                disabledReason={disabledReason}
                onComplete={(next) => onSelect(text(next.id))}
              />
            </div>
          ))}
    </div>
  );
}
