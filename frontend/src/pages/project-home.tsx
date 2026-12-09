import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { workspaces, type StudyRow } from "@/api/research";
import { methodCardsQuery } from '@/lib/study-queries';
import { api, message, numeric, optionalRecord, responseData, text } from "@/api/client";
import { SectionCards, WorkbenchPage, DirectoryCard } from "@/components/workbench-page";
import { Card, CardContent, CardHeader, CardDescription, CardTitle } from "@/components/ui/card";
import { ItemActions } from "@/components/ui/item";
import { AddStudyDialog } from "@/components/add-study-dialog";
import { DataTable, type Column } from "@/components/data-table";
import { Icon } from "@/components/icon";
import { calculationKind, headlineText } from "@/components/project-explorer";
import { InlineEmpty, ErrorState, LoadingState } from "@/components/states";
import { StatusMark } from "@/components/status-mark";
import {StudyRecalculate, studyPresentation} from '@/components/study-status';
import '@/components/workbench-inspector.css';
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { Dialog } from "@/components/ui/dialog";
import { PropertyPanel } from '@/components/property-panel';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Disclosure } from '@/components/ui/disclosure';
import { formatNumber, significantNumber } from '@/lib/format';
import { Progress, temperatureProgressTone } from '@/components/ui/progress';
import { LossComposition } from '@/components/study-section-cards';
import { deriveStudyConclusion } from '@/lib/study-conclusion';
import type { LossBreakdown } from '@/lib/result-breakdowns';
import { AgentPanel } from "@/features/agent/agent-panel";
import { CableSection } from "@/features/drawing/cable-section";
import { LayingSection } from "@/features/drawing/laying-section";
import { entityLabel, type DomainDocument } from "@/lib/domain-fields";
import { rootModule, studyEntryTab } from "@/lib/study-config";
import { projectStudiesQuery, workspaceQuery } from "@/lib/study-queries";
import { modelViews } from '@/components/study-workbench-config';
import { readableCableVersion } from '@/components/study-workbench-config';
import { RelationPanel } from '@/components/relation-panel';
import { ObjectChip } from '@/components/object-link';
import { CommandBar, type CommandAction } from '@/components/command-bar';
import { formatDateTime } from '@/lib/format';
import { STATUS_WORDS } from '@/lib/status-vocabulary';
import { SolverLocation } from '@/components/solver-location';
import { ChartAreaInteractive } from '@/components/ui/chart-area-interactive';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';

type Theme = "light" | "dark";
type ProjectConductorState = Record<string, unknown> & {
  losses: LossBreakdown;
  loadRatio: number | null;
  circuit: string;
};


/** 研究名常以工程名开头（“城北变电站 · …”），在工程内部省掉这段前缀。 */
const shortTitle = (title: string, project: string) => {
  const prefix = project.split(" · ")[0] + " · ";
  return title.startsWith(prefix) && title.length > prefix.length ? title.slice(prefix.length) : title;
};

/** 工程总览使用已验证的保存运行；工程模型和研究目录各自读取当前工程版本。 */
export function ProjectHome({ workspaceId, theme }: { workspaceId: string; theme: Theme }) {
  const navigate = useNavigate();
  useEffect(() => { window.document.documentElement.dataset.theme = theme; }, [theme]);
  const [creating, setCreating] = useState(false);
  const [chooseEditor, setChooseEditor] = useState(false);
  const [editStudy, setEditStudy] = useState('');
  const [resultStudy, setResultStudy] = useState('');
  const [detailsClosed, setDetailsClosed] = useState(false);
  const [view, setView] = useState<"section" | "cable">("section");
  const [chosen, setChosen] = useState("");
  const [panel, setPanel] = useState("overview");
  const [recalculateQueue,setRecalculateQueue] = useState<StudyRow[]>([]);
  const workspace = useQuery(workspaceQuery(workspaceId));
  const projects = useQuery({ queryKey: ["workspace-index"], queryFn: ({ signal }) => workspaces(signal) });
  const studies = useQuery(projectStudiesQuery(workspaceId));
  const catalog = useQuery(methodCardsQuery());
  const rows = (studies.data || []).filter((row) => row.workspace === workspaceId).sort((a, b) => b.updated.localeCompare(a.updated));
  // latest_run 已由宿主在同一只读快照核验；首页不为结论逐项下载运行历史。
  const latest = new Map(rows.map(row => [row.id, row.raw.latest_run == null ? undefined : optionalRecord(row.raw.latest_run)]));
  const name = text((projects.data || []).find((row) => text(row.id) === workspaceId)?.name) || "工程";
  const document = workspace.data?.domain as DomainDocument | undefined;
  const reference = optionalRecord(workspace.data?.study_cable_reference);
  const section = document?.sections.find((item) => item.id === chosen) || document?.sections[0];
  const cable = document?.cable_types.find((item) => item.id === chosen) || document?.cable_types[0];
  const states = new Map(rows.map(row=>[row.id,studyPresentation(row,latest.get(row.id),0,studies.error,studies.isPending)]));
  const outdated = rows.filter(row=>states.get(row.id)?.code==='outdated');
  const open = (row: StudyRow, extra: Record<string, unknown> = {}, hash = '') => navigate({
    to: "/studies/$sid/$module/$tab",
    params: { sid: row.id, module: rootModule(row.definition), tab: studyEntryTab(rootModule(row.definition)) },
    search: { workspace: row.workspace, theme, run: "", delivery: "", ...extra },
    hash,
  });

  const columns: Column<StudyRow>[] = [
    { id: "name", label: "研究", wrap: true, render: (row) => {
      const kind = calculationKind(row, catalog.data || []);
      return <Link className="object-link project-calc" title={row.title} to="/studies/$sid/$module/$tab" params={{ sid: row.id, module: rootModule(row.definition), tab: studyEntryTab(rootModule(row.definition)) }} search={{ workspace: row.workspace, theme, run: "", delivery: "" }}>
        <Icon name={kind.icon} /><span>{shortTitle(row.title, name)}</span>
      </Link>;
    } },
    { id: "kind", label: "任务", wrap: true, render: (row) => calculationKind(row, catalog.data || []).label },
    { id: "method", label: "插件", wrap: true, render: (row) => {
      const kind = calculationKind(row, catalog.data || []);
      return <span>{kind.methodName} {text(row.definition.method?.version)} · <SolverLocation
        pluginId={text(row.definition.method?.plugin_id)} capability={kind.capability} prefix={false} /></span>;
    } },
    { id: "answer", label: "结论", wrap: true, numeric: true, render: (row) => { const run = latest.get(row.id); return <span>{headlineText(run?.headlines, 1) || '—'}{states.get(row.id)?.historical && <small> · {STATUS_WORDS.historical}</small>}</span>; } },
    { id: "state", label: "状态", wrap: true, render: (row) => { const state=states.get(row.id)!; return <span title={state.reason}><StatusMark kind={state.mark} label={state.label} /></span>; } },
  ];

  const calculated = rows.filter(row => {
    const run = latest.get(row.id);
    return run?.integrity === 'verified' && Array.isArray(run.headlines) && run.headlines.some(item => numeric(optionalRecord(item).display_value) !== null);
  })
    .sort((a, b) => text(latest.get(b.id)?.finished).localeCompare(text(latest.get(a.id)?.finished)));
  const activeStudy = calculated.find(row => row.id === resultStudy) || calculated[0];
  const savedRun = activeStudy && latest.get(activeStudy.id);
  const savedMethod = optionalRecord(savedRun?.method);
  const savedDriver = optionalRecord(savedRun?.driver);
  const metrics: { id: string; label: string; value: string; unit: string; tone: 'current' | 'success' | 'warning' | 'failure' }[] = Array.isArray(savedRun?.headlines) ? savedRun.headlines.map(optionalRecord)
    .filter(item => typeof item.display_value === 'number').map(item => ({
      id: [item.key, item.entity, item.case_id].join('/'), label: text(item.title),
      value: ['ampacity', 'conductor_temperature'].includes(text(item.key)) ? formatNumber(item.display_value as number, 1) : significantNumber(item.display_value as number, 4), unit: text(item.display_unit),
      tone: 'current' as const,
    })) : [];
  const temperature = Array.isArray(savedRun?.headlines) ? savedRun.headlines.map(optionalRecord).find(item => item.key === 'conductor_temperature') : undefined;
  const thermal = useQuery({
    queryKey: ['project-conductor-state', workspaceId, activeStudy?.id, savedRun?.id, temperature?.case_id, temperature?.entity],
    enabled: !!temperature && savedMethod.plugin_id === 'cablesim.iec60287' && savedDriver.kind === 'single',
    queryFn: async ({ signal }) => {
      if (!activeStudy || !temperature) return null;
      const rid = text(savedRun?.id), sid = activeStudy.id;
      const run = optionalRecord(await responseData(api.GET('/api/workspaces/{wid}/studies/{sid}/runs/{rid}', { params: { path: { wid: workspaceId, sid, rid }, query: { view: 'full' } }, signal })));
      if (run.id !== rid || run.study !== sid || run.workspace !== workspaceId || run.integrity !== 'verified') throw new Error('固定运行身份核验失败');
      const cases = optionalRecord(run.output).cases;
      const selectedCase = Array.isArray(cases) ? cases.map(optionalRecord).find(item => item.case_id === temperature.case_id && item.status === 'succeeded') : undefined;
      const trace = optionalRecord(optionalRecord(selectedCase?.artifacts)['x-cablesim.iec60287-trace']);
      const conductors = optionalRecord(trace.operating).cable_states;
      const state = Array.isArray(conductors) && conductors.map(optionalRecord).find(item => item.entity === temperature.entity);
      if (!state || !selectedCase) return null;
      const conclusion = deriveStudyConclusion({ run, selectedCase, chosenCircuit: text(state.circuit) });
      return { ...state, losses: conclusion.breakdowns.losses, loadRatio: conclusion.loadRatioPct, circuit: conclusion.selectedCircuitId } as ProjectConductorState;
    },
  });
  const limit = numeric(thermal.data?.temperature_limit_c), actual = numeric(thermal.data?.conductor_temperature_c);
  const temperatureTone = actual === null || limit === null ? 'current' : temperatureProgressTone(actual, limit);
  const marginTone = numeric(thermal.data?.margin_k) === null ? 'current' : Number(thermal.data?.margin_k) >= 0 ? 'success' : 'failure';
  if (thermal.data) metrics.push(
    { id: 'margin', label: '温度余量', value: formatNumber(numeric(thermal.data.margin_k), 1), unit: 'K', tone: marginTone },
    { id: 'loss', label: '该相总损耗', value: formatNumber(numeric(thermal.data.total_loss_w_m), 2), unit: 'W/m', tone: 'current' },
  );
  const details = <>
      <PropertyPanel title="工程资料" collapsed={detailsClosed} onToggle={() => setDetailsClosed(!detailsClosed)} groups={[{ label: '模型', items: [
        { label: '名称', value: name },
        { label: '模型修订', value: workspace.data ? `第 ${String(workspace.data.revision)} 版` : '—' },
        { label: '更新', value: formatDateTime(text(workspace.data?.updated_at)) },
        { label: '引用型号', value: text(reference.id) ? <ObjectChip status={false} card={{
          kind:'cable_version', id:text(reference.id).replace(/^candidate:/,''), name:text(reference.name),
          version:readableCableVersion(text(reference.version)), status:{code:'unknown',label:'引用版本'},
        }} /> : '—' },
      ] }]} />
      {document && <Disclosure title="截面、电缆与工况"><DataTable label="模型组成" showGroups={false} groups={[{ id: 'objects', label: '工程对象', rows: [
        ...document.sections.map(item => ({ id: item.id, kind: '敷设截面', name: item.label || entityLabel(document, item.id) })),
        ...document.cable_types.map(item => ({ id: item.id, kind: '电缆', name: item.label || entityLabel(document, item.id) })),
        ...document.load_cases.map(item => ({ id: item.id, kind: '工况', name: entityLabel(document, item.id) })),
      ] }]} rowLabel={row => row.name} columns={[{ id: 'kind', label: '类别', render: row => row.kind }, { id: 'name', label: '名称', wrap: true, render: row => row.name }]} /></Disclosure>}
      <Disclosure title="工程关联"><RelationPanel kind="project" id={workspaceId} /></Disclosure>
  </>;

  const commandActions: CommandAction[] = [
    {id:'new-study',label:'新建研究',icon:'action/add',role:'primary',onSelect:()=>setCreating(true)},
    {id:'edit',label:'编辑模型',icon:'action/edit',priority:80,variant:'ghost',onSelect:()=>{
      if (!rows.length) setCreating(true);
      else if (rows.length === 1) void open(rows[0], { view: 'section', inspector: 'input' }, 'edit-model');
      else { setEditStudy(''); setChooseEditor(true); }
    }},
    ...(outdated.length>1 ? [{id:'recalculate',label:'全部重算',priority:60,variant:'ghost' as const,disabledReason:recalculateQueue.length?'正在逐项确认重算':undefined,onSelect:()=>setRecalculateQueue(outdated)}] : []),
    {id:'deliveries',label:'交付记录',icon:'result/report',priority:30,variant:'ghost',onSelect:()=>void navigate({to:'/deliveries',search:{theme,workspace:workspaceId,delivery:''}})},
  ];
  const commandBar = <CommandBar label="工程命令" actions={commandActions} status={studies.isPending?'读取中':outdated.length?`${outdated.length} 项待重算`:'已保存'} />;

  const canvas = document && <Card aria-label="工程模型">
    <CardHeader className="wb-controls"><CardTitle>工程模型</CardTitle><Tabs value={view} onValueChange={value => { setView(value as typeof view); setChosen(""); }}>
      <TabsList aria-label="模型视图">{modelViews.map(({id, label}) => <TabsTrigger key={id} value={id}>{label}</TabsTrigger>)}</TabsList></Tabs>
      {(view === "cable" ? document.cable_types : document.sections).length > 1 && <Select label={view === "cable" ? "电缆" : "敷设截面"} value={view === "cable" ? cable?.id : section?.id}
        options={(view === "cable" ? document.cable_types : document.sections).map(item => ({ value: item.id, label: item.label || entityLabel(document, item.id) }))} onChange={setChosen} />}
    </CardHeader><CardContent className="wb-drawing">{view === "cable"
      ? <CableSection cableType={cable || null} materials={document.materials} state={cable ? "success" : "empty"} editable={false} label="电缆截面" />
      : <LayingSection document={document} sectionId={section?.id || ""} state={section ? "success" : "empty"} editable={false} label="敷设截面" />}</CardContent>
  </Card>;
  return <>
    <WorkbenchPage title={name} kind="project" path={<Link to="/studies" search={{theme}}>工程目录</Link>} actions={commandBar}>
      <Tabs value={panel} onValueChange={setPanel}>
        <TabsList aria-label="工程工作区"><TabsTrigger value="overview">工程总览</TabsTrigger><TabsTrigger value="studies">本工程研究（{rows.length}）</TabsTrigger><TabsTrigger value="details">工程资料</TabsTrigger><TabsTrigger value="agent">Agent</TabsTrigger></TabsList>
        <TabsContent value="overview" className="wb-stack">
          {workspace.error && <ErrorState description={message(workspace.error)} action={<Button onClick={() => void workspace.refetch()}>重新读取</Button>} />}
          {studies.isPending ? <LoadingState title="正在读取保存结论" /> : studies.error ? <ErrorState description={message(studies.error)} action={<Button onClick={() => void studies.refetch()}>重新读取</Button>} /> : activeStudy && savedRun ? <>
            <ItemActions className="flex-wrap"><Select label="保存结论" value={activeStudy.id} onChange={setResultStudy} options={calculated.map(row => ({ value: row.id, label: shortTitle(row.title, name) }))} />
            <Button variant="link" onClick={() => void open(activeStudy, { run: text(savedRun.id) })}>查看保存运行 #{String(savedRun.sequence)} · {states.get(activeStudy.id)?.label}</Button>
            {text(savedMethod.plugin_id) && <CardDescription>{text(savedMethod.plugin_id)} · {text(savedMethod.version)}</CardDescription>}</ItemActions>
            <SectionCards items={metrics.map(item => {
              const thermalMetric = item.id.startsWith('conductor_temperature');
              return { ...item, tone: thermalMetric ? temperatureTone : item.tone,
                icon: <Icon name={thermalMetric ? 'calc/thermal-field' : item.id.includes('ampacity') ? 'calc/ampacity' : 'result/evidence'} />,
                detail: thermalMetric && limit !== null && limit > 0 && actual !== null ? <>
                  <Progress aria-label="导体温度与温限" value={Math.max(0, Math.min(100, actual / limit * 100))} tone={temperatureTone} />
                  <CardDescription>温限 {formatNumber(limit, 1)} °C</CardDescription>
                </> : item.id.includes('ampacity') && numeric(thermal.data?.loadRatio) !== null ? <>
                  <Progress aria-label="负荷率" value={Math.max(0, Math.min(100, numeric(thermal.data?.loadRatio)!))} tone={numeric(thermal.data?.loadRatio)! > 100 ? 'failure' : 'current'} />
                  <CardDescription>负荷率 {formatNumber(numeric(thermal.data?.loadRatio), 0)}%</CardDescription>
                </> : item.id === 'loss' ? <LossComposition losses={thermal.data?.losses} total={numeric(thermal.data?.total_loss_w_m)} /> : undefined,
              };
            })} />
            <ChartAreaInteractive title="最近保存运行" description="各研究最近一次校验通过的保存运行" series="校验通过的研究" unit="项"
              points={calculated.map(row => ({ id: row.id, date: text(latest.get(row.id)?.finished), label: shortTitle(row.title, name) }))} />
            <Card>
              <CardHeader className="wb-controls">
                <div><CardTitle><Icon name="object/study" />本工程研究</CardTitle><CardDescription>按近期保存状态检索和打开研究</CardDescription></div>
                <Badge variant="secondary">{rows.length} 项</Badge>
              </CardHeader>
              <Separator />
              <CardContent>
                <DataTable<StudyRow> label="本工程研究" columns={columns} groups={[{ id: "calculations", label: "研究", rows: rows.slice(0, 5) }]} showGroups={false} rowLabel={(row) => row.title} onSelect={(row) => void open(row)} />
                {rows.length > 5 && <Button size="compact" variant="ghost" onClick={() => setPanel('studies')}>查看全部研究</Button>}
              </CardContent>
            </Card>
            {thermal.error && <ErrorState title="温限与损耗读取失败" description={message(thermal.error)} action={<Button onClick={() => void thermal.refetch()}>重试</Button>} />}
          </> : <Card><CardHeader><CardTitle>尚无保存结论</CardTitle><CardDescription>运行本工程的研究后，可在此查看数值和输入版本。</CardDescription></CardHeader>
            <CardContent><Button onClick={() => rows.length ? setPanel("studies") : setCreating(true)}>{rows.length ? "打开本工程研究" : "新建研究"}</Button></CardContent></Card>}
          {canvas}
        </TabsContent>
        <TabsContent value="studies"><DirectoryCard label="本工程研究">{recalculateQueue[0] && <div className="study-history-line"><span>依次确认：{shortTitle(recalculateQueue[0].title,name)}（剩余 {recalculateQueue.length} 项）</span>
                <StudyRecalculate key={recalculateQueue[0].id} value={states.get(recalculateQueue[0].id)?.staleValue} target={{wid:workspaceId,sid:recalculateQueue[0].id}} onComplete={()=>setRecalculateQueue(queue=>queue.slice(1))} />
                <Button size="compact" variant="ghost" onClick={()=>setRecalculateQueue([])}>结束队列</Button></div>}
              {studies.isPending ? <LoadingState title="正在读取研究" />
                : studies.isError ? <ErrorState description={message(studies.error)} action={<Button onClick={() => void studies.refetch()}>重新读取</Button>} />
                  : rows.length ? <DataTable<StudyRow> label="本工程研究" columns={columns.map(column => column.id === 'state' ? { ...column, facetValue: row => states.get(row.id)?.label || '待核对' } : column)} groups={[{ id: "calculations", label: "研究", rows }]} showGroups={false} rowLabel={(row) => row.title} onSelect={(row) => void open(row)} listing />
                    : <InlineEmpty title="本工程尚无研究" action={<Button variant="primary" onClick={() => setCreating(true)}>新建研究</Button>} />}

        </DirectoryCard></TabsContent>
        <TabsContent value="details">{details}</TabsContent>
        <TabsContent value="agent"><AgentPanel key={workspaceId} workspaceId={workspaceId} context={name} objectKind="project" objectTitle={name} /></TabsContent>
      </Tabs>
    </WorkbenchPage>
    <Dialog open={chooseEditor} onOpenChange={setChooseEditor} title="选择编辑模型的研究" description="本工程的研究共用同一份敷设模型。"
      actions={<Button variant="primary" disabled={!editStudy} onClick={() => { const row = rows.find(item => item.id === editStudy); if (row) void open(row, { view: 'section', inspector: 'input' }, 'edit-model'); }}>打开模型</Button>}>
      <Select label="研究" value={editStudy} onChange={setEditStudy} options={rows.map(row => ({ value: row.id, label: shortTitle(row.title, name) }))} />
    </Dialog>
    <AddStudyDialog open={creating} onOpenChange={setCreating} theme={theme} workspaceId={workspaceId} projectName={name} />
  </>;
}
