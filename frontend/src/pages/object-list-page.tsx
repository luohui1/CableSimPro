import { useState } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { CreateProjectDialog } from '@/components/create-project-dialog';
import { indexAll, type ObjectCard } from '@/api/object-index';
import { message, optionalRecord } from '@/api/client';
import type { StudyRow } from '@/api/research';
import { projectStudiesQuery } from '@/lib/study-queries';
import { usePageTheme } from '@/components/catalog-shell';
import { EngineeringGrid, type EngineeringColumn } from '@/components/engineering-grid';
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
import { Input } from '@/components/ui/input';
import { VersionNotice } from '@/components/version-notice';
import { formatDateTime } from '@/lib/format';
import { statusLabel, taskName } from '@/lib/status-vocabulary';
import { rootModule, studyEntryTab } from '@/lib/study-config';
import { isVersionStale } from '@/lib/version-status';

const simulation = new Set(['simulation', 'electrothermal', 'transient', 'sheath-losses', 'thermal-field', 'batch']);

export function ObjectListPage() {
  const { search, theme, navigate } = usePageTheme();
  const [createProject, setCreateProject] = useState(false);
  const [view, setView] = useState('projects');
  const [create, setCreate] = useState(false);
  const [filter, setFilter] = useState('');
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
  const matches = (...values: string[]) => values.join(' ').toLowerCase().includes(filter.trim().toLowerCase());
  const projectRows = (projects.data?.items || []).map(card => {
    const children = byProject.get(card.id) || [];
    return { ...card, count: children.length, models: [...new Set(children.map(row => row.model).filter(Boolean))].join('、') };
  }).filter(row => matches(row.name, row.models));
  const rows = allStudies.filter(row => {
    const sim = simulation.has(rootModule(row.definition));
    return (search.kind === 'simulation' ? sim : search.kind === 'ampacity' ? !sim : true)
      && matches(row.title, row.model, row.method, names.get(row.workspace) || '');
  });
  const projectLink = (row: Pick<ObjectCard, 'id' | 'name'>) => <Link className="object-link" to="/studies" search={{ theme, workspace: row.id }}>{row.name}</Link>;
  const columns: EngineeringColumn<StudyRow>[] = [
    { id: 'title', label: '研究', flex: 2, sortValue: row => row.title, render: row => <Link className="object-link" to="/studies/$sid/$module/$tab" params={{ sid: row.id, module: rootModule(row.definition), tab: studyEntryTab(rootModule(row.definition)) }} search={{ workspace: row.workspace, theme, run: '', delivery: '' }}>{row.title}</Link> },
    { id: 'project', label: '所属工程', flex: 1.5, sortValue: row => names.get(row.workspace), render: row => names.has(row.workspace) ? projectLink({ id: row.workspace, name: names.get(row.workspace)! }) : '—' },
    { id: 'model', label: '引用型号', flex: 1.5, sortValue: row => row.model, render: row => row.model },
    { id: 'task', label: '任务', sortValue: row => taskName(row.definition, row.task), render: row => taskName(row.definition, row.task) },
    { id: 'method', label: '方法与版本', sortValue: row => row.method, render: row => row.method.replace(/^cablesim\./, '') },
    { id: 'result', label: '保存结论', sortValue: row => headlineText(optionalRecord(row.raw.latest_run).headlines, 1), render: row => headlineText(optionalRecord(row.raw.latest_run).headlines, 1) || '—' },
    { id: 'state', label: '状态', sortValue: row => status.get(row.id)?.label, render: row => {
      if (isVersionStale(row.raw)) return <VersionNotice value={row.raw} target={{ wid: row.workspace, sid: row.id, revision: row.workspaceRevision, studyRevision: row.revision, title: row.title }} />;
      const value = status.get(row.id);
      return value ? <StatusMark kind={statusMark(value.code)} label={statusLabel(value.code, value.label)} detail={value.reason || undefined} /> : '—';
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
      <DirectoryCard label={projectView ? '工程' : '研究'} toolbar={<Toolbar label="工程与研究检索">
        <Input aria-label="检索" type="search" className="search-field" value={filter} onChange={event => setFilter(event.target.value)} placeholder={projectView ? '工程名称或引用型号' : '研究、工程、型号或方法'} />
        <Button size="compact" variant="outline" onClick={refresh}>刷新</Button>
      </Toolbar>}>
      {failure ? <ErrorState description={message(failure)} action={<Button onClick={refresh}>重新读取</Button>} /> : pending ? <LoadingState title="正在读取目录" /> :
        projectView && projectRows.length ? <EngineeringGrid label="工程目录" rows={projectRows} rowLabel={row => row.name} columns={[
          { id: 'name', label: '工程名称', flex: 2, sortValue: row => row.name, render: projectLink },
          { id: 'models', label: '研究引用型号', flex: 2, sortValue: row => row.models, render: row => row.models || '尚无研究引用' },
          { id: 'count', label: '研究数', numeric: true, sortValue: row => row.count, render: row => row.count },
          { id: 'revision', label: '模型修订', numeric: true, sortValue: row => row.revision, render: row => row.revision == null ? '—' : `第 ${row.revision} 版` },
          { id: 'updated', label: '更新时间', sortValue: row => row.updated, render: row => formatDateTime(row.updated || '') },
        ]} /> : !projectView && rows.length ? <EngineeringGrid label="研究列表" rows={rows} columns={columns} rowLabel={row => row.title} /> :
        <EmptyState title={filter ? '没有匹配的记录' : projectView ? '尚无工程' : '尚无研究'} description={filter ? '可按名称或引用型号重新查找。' : '选择型号和任务，建立第一项工程研究。'} action={filter ? <Button onClick={() => setFilter('')}>清除筛选</Button> : <Button onClick={() => projectView ? setCreateProject(true) : setCreate(true)}>{projectView ? "新建工程" : "新建研究"}</Button>} />}
    </DirectoryCard>
    {createProject && <CreateProjectDialog close={() => setCreateProject(false)} onCreated={workspace => void navigate({ to: '/studies', search: { theme, workspace } })} />}
    <CreateStudyDialog open={create} onOpenChange={setCreate} theme={theme} />
  </WorkbenchPage>;
}
