import { useState } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { CreateProjectDialog } from '@/components/create-project-dialog';
import { indexAll, type ObjectCard } from '@/api/object-index';
import { message, optionalRecord } from '@/api/client';
import type { StudyRow } from '@/api/research';
import { projectStudiesQuery } from '@/lib/study-queries';
import { usePageTheme } from '@/components/catalog-shell';
import { DataTable, type Column } from '@/components/data-table';
import { LazyCreateStudyDialog as CreateStudyDialog } from '@/components/lazy-create-study-dialog';
import { headlineText } from '@/components/project-explorer';
import { statusMark } from '@/components/object-link';
import { DirectoryCard, WorkbenchPage } from '@/components/workbench-page';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { EmptyState, LoadingState, ErrorState } from '@/components/states';
import { StatusMark } from '@/components/status-mark';
import { Toolbar } from '@/components/toolbar';
import { Button } from '@/components/ui/button';
import { VersionNotice } from '@/components/version-notice';
import { formatDateTime } from '@/lib/format';
import { statusLabel, taskName } from '@/lib/status-vocabulary';
import { rootModule, studyEntryTab } from '@/lib/study-config';
import { isVersionStale } from '@/lib/version-status';
import { ObjectSymbol } from '@/components/object-link';

const simulation = new Set(['simulation', 'electrothermal', 'transient', 'sheath-losses', 'thermal-field', 'batch']);

export function ObjectListPage() {
  const { search, theme, navigate } = usePageTheme();
  const [createProject, setCreateProject] = useState(false);
  const [view, setView] = useState('projects');
  const [create, setCreate] = useState(false);
  const projectView = !search.kind && view === 'projects';
  const projects = useQuery({ queryKey: ['index-objects', 'project', 'all'], queryFn: ({ signal }) => indexAll('project', signal) });
  const studies = useQueries({ queries: (projects.data?.items || []).map(project => projectStudiesQuery(project.id)) });
  const allStudies = studies.flatMap(query => query.data || []);
  const states = useQuery({ queryKey: ['index-objects', 'study', 'all'], queryFn: ({ signal }) => indexAll('study', signal), enabled: !projectView });
  const byProject = new Map<string, StudyRow[]>();
  for (const row of allStudies) {
    const group = byProject.get(row.workspace) || [];
    group.push(row);
    byProject.set(row.workspace, group);
  }
  const names = new Map(projects.data?.items.map(card => [card.id, card.name]));
  const status = new Map(states.data?.items.map(card => [card.id, card.status]));
  const projectRows = (projects.data?.items || []).map(card => {
    const children = byProject.get(card.id) || [];
    return { ...card, count: children.length, models: [...new Set(children.map(row => row.model).filter(Boolean))].join('、') };
  });
  const rows = allStudies.filter(row => {
    const sim = simulation.has(rootModule(row.definition));
    return search.kind === 'simulation' ? sim : search.kind === 'ampacity' ? !sim : true;
  });
  const projectLink = (row: Pick<ObjectCard, 'id' | 'name'>) => <Link className="object-link" to="/studies" search={{ theme, workspace: row.id }}>{row.name}</Link>;
  const projectColumns: Column<(typeof projectRows)[number]>[] = [
    { id: 'name', label: '工程', wrap: true, render: row => <Link className="object-link" to="/studies" search={{ theme, workspace: row.id }}><ObjectSymbol kind="project" />{row.name}</Link> },
    { id: 'models', label: '研究引用型号', wrap: true, render: row => row.models || '尚无研究引用' },
    { id: 'count', label: '研究数', numeric: true, sortValue: row => row.count, facetValue: row => row.count ? '已有研究' : '尚无研究', render: row => <Badge variant={row.count ? 'current' : 'stale'}>{row.count}</Badge> },
    { id: 'revision', label: '模型修订', numeric: true, render: row => row.revision == null ? '—' : `第 ${row.revision} 版` },
    { id: 'updated', label: '更新时间', sortValue: row => row.updated || '', render: row => formatDateTime(row.updated || '') },
  ];
  const studyColumns: Column<StudyRow>[] = [
    { id: 'title', label: '研究', wrap: true, render: row => <Link className="object-link" to="/studies/$sid/$module/$tab" params={{ sid: row.id, module: rootModule(row.definition), tab: studyEntryTab(rootModule(row.definition)) }} search={{ workspace: row.workspace, theme, run: '', delivery: '' }}><ObjectSymbol kind="study" />{row.title}</Link> },
    { id: 'project', label: '所属工程', wrap: true, render: row => names.has(row.workspace) ? projectLink({ id: row.workspace, name: names.get(row.workspace)! }) : '—' },
    { id: 'model', label: '引用型号', render: row => row.model },
    { id: 'task', label: '任务', facetValue: row => taskName(row.definition, row.task), render: row => taskName(row.definition, row.task) },
    { id: 'method', label: '方法与版本', render: row => row.method.replace(/^cablesim\./, '') },
    { id: 'result', label: '保存结论', render: row => headlineText(optionalRecord(row.raw.latest_run).headlines, 1) || '—' },
    { id: 'state', label: '状态', facetValue: row => status.get(row.id)?.label || '待核对', render: row => {
      if (isVersionStale(row.raw)) return <VersionNotice value={row.raw} target={{ wid: row.workspace, sid: row.id, revision: row.workspaceRevision, studyRevision: row.revision, title: row.title }} />;
      const value = status.get(row.id);
      return value ? <StatusMark kind={statusMark(value.code)} label={statusLabel(value.code, value.label)} detail={value.reason || undefined} /> : <Badge variant="stale"><span className="status-dot" />待核对</Badge>;
    } },
  ];
  const failure = projects.error || studies.find(query => query.error)?.error || (!projectView && states.error);
  const pending = projects.isPending || studies.some(query => query.isPending);
  const refresh = () => { void projects.refetch(); studies.forEach(query => void query.refetch()); if (!projectView) void states.refetch(); };
  const title = search.kind === 'simulation' ? '电缆仿真研究' : search.kind === 'ampacity' ? '载流量研究' : '工程与研究';
  return <WorkbenchPage title={title} path="工程管理" status={pending ? undefined : <Badge variant="secondary">{projectRows.length} 个工程 · {rows.length} 项研究</Badge>}
      actions={<>{projectView && <Button variant="primary" onClick={() => setCreateProject(true)}>新建工程</Button>}
        <Button variant={projectView ? 'outline' : 'primary'} onClick={() => setCreate(true)}>新建研究</Button></>}>
      {!search.kind && <Tabs value={view} onValueChange={setView}><TabsList aria-label="目录视图"><TabsTrigger value="projects">工程目录</TabsTrigger><TabsTrigger value="studies">研究列表</TabsTrigger></TabsList></Tabs>}
      <DirectoryCard label={projectView ? '工程' : '研究'} toolbar={<Toolbar label="工程与研究目录">
        <Button size="compact" variant="outline" onClick={refresh}>刷新</Button>
      </Toolbar>}>
      {failure ? <ErrorState description={message(failure)} action={<Button onClick={refresh}>重新读取</Button>} /> : pending ? <LoadingState title="正在读取目录" /> :
        projectView && projectRows.length ? <DataTable key="projects" listing label="工程目录" groups={[{ id: 'projects', label: '工程', rows: projectRows }]} columns={projectColumns} rowLabel={row => row.name} searchValue={row => [row.name, row.models].join(' ')} showGroups={false} /> : !projectView && rows.length ? <DataTable key="studies" listing label="研究列表" groups={[{ id: 'studies', label: '研究', rows }]} columns={studyColumns} rowLabel={row => row.title} searchValue={row => [row.title, names.get(row.workspace), row.model, row.method].filter(Boolean).join(' ')} showGroups={false} /> :
        <EmptyState title={projectView ? '尚无工程' : '尚无研究'} description="选择型号和任务，建立第一项工程研究。" action={<Button onClick={() => projectView ? setCreateProject(true) : setCreate(true)}>{projectView ? "新建工程" : "新建研究"}</Button>} />}
    </DirectoryCard>
    {createProject && <CreateProjectDialog close={() => setCreateProject(false)} onCreated={workspace => void navigate({ to: '/studies', search: { theme, workspace } })} />}
    <CreateStudyDialog open={create} onOpenChange={setCreate} theme={theme} />
  </WorkbenchPage>;
}
