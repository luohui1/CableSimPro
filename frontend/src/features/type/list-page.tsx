import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { message } from '@/api/client';
import { DirectoryCard, WorkbenchPage } from '@/components/workbench-page';
import { Badge } from '@/components/ui/badge';
import { CardContent } from '@/components/ui/card';
import { Disclosure } from '@/components/ui/disclosure';
import { DataTable } from '@/components/data-table';
import { InlineEmpty, ErrorState, LoadingState } from '@/components/states';
import { StatusMark } from '@/components/status-mark';
import { Icon } from '@/components/icon';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Button } from '@/components/ui/button';
import { Link } from '@tanstack/react-router';
import { Toolbar } from '@/components/toolbar';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldLabel } from '@/components/ui/field';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Select } from '@/components/ui/select';
import { Tooltip } from '@/components/ui/tooltip';
import { listTypes } from './api';
import { CreateTypeDialog } from './create-dialog';
import { SeriesDelivery } from './series-delivery';
import { typePath, useTypeNavigation } from './navigation';
import './type.css';
import './batch.css';
import { cleanLabel } from './labels';
import { DesignCard } from './design-card';
import { designSummary, publicationLabels, versionLabel } from './design-summary';
import { TypeBatchActions, typePlanName, typeRowLabel } from './batch-actions';
import { runTypeIndexQuery } from '@/lib/catalog-queries';

export function TypeListPage() {
  const { location, navigate } = useTypeNavigation();
  const queries = useQueryClient();
  const types = useQuery({ queryKey: ['type-list'], queryFn: ({ signal }) => listTypes(signal, queries.fetchQuery(runTypeIndexQuery())) });
  const [filter, setFilter] = useState(''), [open, setOpen] = useState(!!location.create);
  useEffect(() => { if (location.create) setOpen(true); }, [location.create]);
  const [picked, setPicked] = useState(''), [statusFilter, setStatusFilter] = useState('all'), [groupBy, setGroupBy] = useState('status');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const rows = (types.data || []).filter(row => (row.name + ' ' + typePlanName(row)).toLowerCase().includes(filter.trim().toLowerCase()) && (statusFilter === 'all' || row.status === statusFilter)).map(row => ({ ...row, card: designSummary(row.document, row.raw) }));
  const selectedRows = (types.data || []).filter(row => selected.has(row.id));
  const selectedVisible = rows.filter(row => selected.has(row.id)).length;
  function select(id: string, checked: boolean) { setSelected(previous => { const next = new Set(previous); if (checked) next.add(id); else next.delete(id); return next; }); }
  const current = types.data?.find(row => row.id === picked);
  return <WorkbenchPage title="型号设计" path="型号管理" status={types.data && <Badge variant="secondary">{types.data.length} 项设计</Badge>}
    detail={current && <DesignCard document={current.document} raw={current.raw} onClose={() => setPicked('')} />}
    detailTitle="型号名片" closeDetail={() => setPicked('')}
              actions={<><Button asChild size="compact" variant="outline"><Link to="/resources/cables" search={{ theme: location.theme }}>型号版本库</Link></Button>
            <Button asChild size="compact" variant="outline"><Link to="/resources/cables/structure-import" search={{ theme: location.theme }}>导入结构表</Link></Button>
            <Button size="compact" variant={selectedRows.length || open ? 'outline' : 'primary'} onClick={() => setOpen(true)}>新建型号</Button></>}
    >
    <DirectoryCard label="型号设计目录" toolbar={
        <Toolbar label="型号目录筛选">
          <Field className="search-field type-list-search">
            <FieldLabel htmlFor="type-search" className="sr-only">查找型号</FieldLabel>
            <InputGroup>
              <InputGroupAddon><Icon name="action/search" /></InputGroupAddon>
              <InputGroupInput id="type-search" aria-label="查找型号" value={filter} onChange={event => setFilter(event.target.value)} placeholder="查找型号或方案名称" type="search" />
            </InputGroup>
          </Field>
          <ToggleGroup type="single" value={statusFilter} onValueChange={value => { if (value) setStatusFilter(value); }} aria-label="发布状态"><ToggleGroupItem value="all">全部</ToggleGroupItem>{Object.entries(publicationLabels).map(([value, label]) => <ToggleGroupItem key={value} value={value}>{label}</ToggleGroupItem>)}</ToggleGroup>
          <Select label="分组" value={groupBy} onChange={setGroupBy} options={[{ value: 'status', label: '按状态', group: '分组方式' }, { value: 'none', label: '不分组', group: '分组方式' }]} />
          {!!rows.length && <Field orientation="horizontal" className="type-list-selection w-auto"><Checkbox id="type-select-filtered" checked={selectedVisible === rows.length ? true : selectedVisible ? 'indeterminate' : false} onCheckedChange={value => setSelected(previous => { const next = new Set(previous); for (const row of rows) { if (value === true) next.add(row.id); else next.delete(row.id); } return next; })} /><FieldLabel htmlFor="type-select-filtered">选择筛选结果（{rows.length} 项）</FieldLabel></Field>}


          <Button variant="outline" size="compact" loading={types.isFetching && !types.isPending} onClick={() => void types.refetch()}><Icon name="action/refresh" />刷新</Button>
        </Toolbar>
      }
      >
      {!types.isPending && !types.error && !!types.data?.length && <Disclosure title={selectedRows.length ? `批量操作 · 已选 ${selectedRows.length} 项` : '批量操作与系列交付'}>
        <TypeBatchActions selected={selectedRows} hiddenCount={selectedRows.length - selectedVisible} inactive={open} onClear={() => setSelected(new Set())} />
        <SeriesDelivery key={selectedRows.map(row => row.id + ':' + row.raw.revision).join('|')} rows={selectedRows} />
      </Disclosure>}
      <CardContent className="type-page px-0" data-type-page="list" data-type-state={types.isPending ? 'loading' : types.error ? 'error' : !types.data?.length ? 'empty' : 'success'}>
        {types.isPending ? <LoadingState title="正在读取型号" /> : types.error ? <ErrorState title="型号列表读取失败" description={message(types.error)} action={<Button onClick={() => void types.refetch()}>重新读取</Button>} /> : !types.data?.length ? <InlineEmpty title="尚无型号设计" action={<Button onClick={() => setOpen(true)}>新建型号</Button>} /> : !rows.length ? <InlineEmpty title="没有匹配的型号设计" action={<Button onClick={() => { setFilter(''); setStatusFilter('all'); }}>清除筛选</Button>} />
          : <DataTable label="型号" columns={[
            { id: 'select', label: '选择', render: row => <span data-type-select onClick={event => event.stopPropagation()}><Checkbox aria-label={'选择 ' + typeRowLabel(row)} checked={selected.has(row.id)} onCheckedChange={value => select(row.id, value === true)} /></span> },
            { id: 'name', label: '型号与方案', wrap: true, render: row => <><Button variant="link" size="compact" className="object-link" type="button" title={cleanLabel(row.name)} onClick={event => { event.stopPropagation(); navigate(typePath(row.id, 'structure', 'section', location.theme)); }}>{cleanLabel(row.name)}</Button>{typePlanName(row) && <span className="type-list-plan">方案：{typePlanName(row)}</span>}</> },
            { id: 'voltage', label: '电压', render: row => row.card.voltage },
            { id: 'area', label: '截面', render: row => row.card.area },
            { id: 'standard', label: '执行标准', wrap: true, render: row => <><Tooltip content={row.standardsReason}><span tabIndex={0} data-type-execution-standards={row.id} data-declaration-state={row.declarationState} data-approval-state={row.approvalState} title={row.standardsReason}>{row.standardsLabel}</span></Tooltip>{row.approvalState === 'error' && <Button variant="ghost" size="compact" loading={types.isFetching} onClick={event => { event.stopPropagation(); void types.refetch(); }}>重新读取标准</Button>}</> },
            { id: 'version', label: '基准版本', render: row => versionLabel(row.version) },
            { id: 'status', label: '状态', render: row => <StatusMark kind={row.status === 'published' ? 'locked' : row.status === 'review' ? 'proposal' : 'draft'} label={publicationLabels[row.status]} /> },
          ]} selectedId={picked} onSelect={row => setPicked(row.id)} showGroups={groupBy === 'status'} groups={groupBy === 'status' ? Object.entries(publicationLabels).map(([status, label]) => ({ id: status, label, rows: rows.filter(row => row.status === status) })).filter(group => group.rows.length) : [{ id: 'all', label: '型号设计', rows }]} rowLabel={typeRowLabel} />}
      </CardContent>
    </DirectoryCard>
    {open && <CreateTypeDialog open onClose={() => { setOpen(false); if (location.create) navigate('/types?theme=' + location.theme); }} />}
  </WorkbenchPage>;
}
