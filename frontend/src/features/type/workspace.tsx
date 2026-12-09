import { useCallback, useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { TypeCommandSlot } from './command-slot';
import { CommandBar, type CommandAction } from '@/components/command-bar';
import { commandResultLabel, latestModuleRun, moduleResultStatus, useTypeEvidence } from './evidence';
import { nominalNumber } from './design-summary';
import { message, optionalRecord, text } from '@/api/client';
import { moduleMethods } from './api';
import { fixedTypeEvidenceOptions } from './evidence-query';
import { WorkbenchPage } from '@/components/workbench-page';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { ItemActions } from '@/components/ui/item';
import { PropertyPanel, type PropertyGroup } from '@/components/property-panel';
import { StatusMark, type StatusKind } from '@/components/status-mark';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button, IconButton } from '@/components/ui/button';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { Input } from '@/components/ui/input';
import { Dialog } from '@/components/ui/dialog';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { EmptyState, ErrorState, LoadingState } from '@/components/states';
import { fieldSource, pointer } from '@/lib/domain-fields';
import { sourceKind } from '@/lib/selection-view';
import { formatNumber } from '@/lib/format';
import type { LayerTarget } from '@/features/drawing/types';
import { targetId } from '@/features/drawing/cable-geometry';
import { deferredView } from '@/components/deferred-view';
const TypeStructure=deferredView(()=>import('./structure').then(m=>({default:m.TypeStructure})));
const TypeNumericField=deferredView(()=>import('./structure').then(m=>({default:m.TypeNumericField})));
const TypeCanvas=deferredView(()=>import('./structure').then(m=>({default:m.TypeCanvas})));
const MaterialComparison = deferredView(() => import('./material-comparison').then(module => ({ default: module.MaterialComparison })));
import { layerRows, nominalArea } from './layers';
import { useTypeWorkspace } from './provider';
import { typePath, useTypeNavigation } from './navigation';
import './type.css';
import { cleanLabel, materialLabel } from './labels';
import { StructurePropertyInputs, StructureSourceInput, TypeRatingInputs } from './property-inputs';
import { TypeInspectorContext } from './inspector';
const TypeModulePage = deferredView(() => import('./module-page').then(module => ({ default: module.TypeModulePage })));
import { DesignCard } from './design-card';
import { StandardSection } from './standard-section';
import { typeComparison, typeSpecification } from './version-api';
import { ResourceBindings } from './resource-bindings';
const AgentPanel = deferredView(() => import('@/features/agent/agent-panel').then(module => ({ default: module.AgentPanel })));
const TypeStudyDialog = deferredView(() => import('./study-dialog').then(module => ({ default: module.TypeStudyDialog })));

import { typeModules } from "./module-definitions";
export { typeModules } from "./module-definitions";
export function TypeWorkspace() {
  const state = useTypeWorkspace(), { location, navigate } = useTypeNavigation();
  const evidence = useTypeEvidence();
  const queries = useQueryClient(), fixedRun = !!location.run;
  const fixed = useQuery({ ...fixedTypeEvidenceOptions(queries, location.wid || '', location.run || '', location.module),
    enabled: !!location.wid && fixedRun, refetchOnMount: false });
  const activeEvidence = fixedRun ? fixed : evidence;
  const methods = useQuery({ queryKey: ['type-method-catalog'], queryFn: ({ signal }) => moduleMethods(signal) });
  const specificationState = useQuery({ queryKey: ['type-specification', state.workspace?.id, 'customer'], queryFn: ({ signal }) => typeSpecification(state.workspace!.id, signal, 'customer'), enabled: !!state.workspace && location.module==='specification', staleTime:30000 });
  const comparisonState = useQuery({ queryKey: ['type-comparison', state.workspace?.id], queryFn: ({ signal }) => typeComparison(state.workspace!.id, signal), enabled: !!state.workspace && location.module==='comparison', staleTime:30000 });
  const module = typeModules.find(module => module.id === location.module);
  const fallbackTab = location.tab === 'method' && module?.tabs.some(([id]) => id === 'parameters')
    ? 'parameters'
    : module?.tabs[0][0] || location.tab;
  const activeTab = module?.tabs.some(([id]) => id === location.tab) ? location.tab : fallbackTab;
  const [cableId, setCableId] = useState(''), [selected, setSelected] = useState<LayerTarget | null>(null), [collapsed, setCollapsed] = useState(false), [info, setInfo] = useState('');
  const [detailOpen, setDetailOpen] = useState(false);
  const [resultProperty, setResultProperty] = useState<{ title: string; groups: PropertyGroup[]; extra?: ReactNode } | null>(null);
  const [primaryAction, setPrimaryAction] = useState<CommandAction | null>(null);
  // 电气参数、短路容量的方法参数属于“改输入”，放在右侧方法页；数据区只留结果
  const methodModule = location.module === 'electrical' || location.module === 'short-circuit';
  const [inspectorView, setInspectorView] = useState<'input' | 'method' | 'agent'>(methodModule && location.tab === 'parameters' ? 'method' : 'input');
  const [agentOpened, setAgentOpened] = useState(false);
  const [renaming, setRenaming] = useState(false), [newName, setNewName] = useState('');
  const [studyOpen, setStudyOpen] = useState(false);
  useEffect(() => { if (inspectorView === 'agent') setAgentOpened(true); }, [inspectorView]);
  // 地址指向方法参数页签（如结果空状态里的“在方法页填写参数”）时打开右侧方法页
  useEffect(() => { if (methodModule && location.tab === 'parameters') setInspectorView('method'); }, [methodModule, location.tab]);
  const showProperty = useCallback((title: string, groups: PropertyGroup[], extra?: ReactNode) => { setResultProperty({ title, groups, extra }); setCollapsed(false); setDetailOpen(true); }, []);
  const clearProperty = useCallback(() => setResultProperty(null), []);
  const document = state.document, cable = document?.cable_types.find(cable => cable.id === cableId) || document?.cable_types[0] || null;
  const planName = text(optionalRecord(state.workspace?.raw.type_lifecycle).name);
  const title = cleanLabel(document?.name || '型号工作区') + (planName ? ' · 方案：' + cleanLabel(planName) : '');
  const sourceCable = document?.cable_types.find(item => location.field === pointer('provenance', pointer('cable_types', item.id)));
  const { rows, structureError } = useMemo(() => {
    try { return { rows: document && cable ? layerRows(document, cable) : [] as ReturnType<typeof layerRows>, structureError: '' }; }
    catch (error) { return { rows: [] as ReturnType<typeof layerRows>, structureError: message(error) }; }
  }, [document, cable]);
  const row = selected ? rows.find(row => row.id === targetId(selected)) : undefined;
  const source = row && document ? fieldSource(document, row.path) : {};
  const demo = Object.values(document?.provenance || {}).some(source => source.kind === 'demo');
  const status: StatusKind = state.loading ? 'running' : state.error ? 'error' : state.readOnly ? state.workspace?.raw.historical ? 'historical' : 'locked' : state.dirty ? 'draft' : 'saved';
  const statusLabel = state.loading ? '读取中' : state.error ? state.workspace ? '保存失败' : '读取失败' : state.readOnly ? state.workspace?.raw.fixed_run ? '保存运行 · ' + (state.workspace.raw.historical ? '历史 · ' : '') + '只读' : state.workspace?.raw.historical ? '历史 · 只读' : '已发布 · 只读' : state.dirty ? '未保存' : '已保存';
  function resultStatus(id: string) {
    if (id === 'comparison') {
      if (comparisonState.error) return { kind: 'error' as const, label: '读取失败', reason: message(comparisonState.error) };
      if (!comparisonState.data) return { kind: 'unknown' as const, label: '未接入', reason: '方案对照状态尚未读取。' };
      const metrics = comparisonState.data.items.flatMap(item => Object.values(item.values)).filter(metric => metric.state !== 'missing');
      if (!metrics.length) return { kind: 'unknown' as const, label: '未运行', reason: '各方案尚无可对照的保存结果。' };
      const stale = state.dirty || metrics.some(metric => metric.state !== 'current');
      return { kind: stale ? 'historical' as const : 'current' as const, label: stale ? '过期' : '当前', reason: stale ? '对照引用了过期结果；请重新运行对应方案。' : '对照指标来自各方案的当前保存结果；缺项保持未提供。' };
    }
    if (id === 'specification') {
      const spec = specificationState.data;
      if (specificationState.error) return { kind: 'error' as const, label: '读取失败', reason: message(specificationState.error) };
      if (!spec) return { kind: 'unknown' as const, label: '未接入', reason: '规格书状态尚未读取。' };
      const sources = Array.isArray(spec.payload.sources) ? spec.payload.sources : [];
      if (!sources.length) return { kind: 'unknown' as const, label: '未运行', reason: '尚无由保存结果生成的规格书。' };
      const stale = state.dirty || spec.lifecycle.stale || spec.payload.revision !== state.workspace?.revision || sources.some(source => optionalRecord(source).freshness !== 'current');
      return { kind: stale ? 'historical' as const : 'current' as const, label: stale ? '过期' : '当前', reason: stale ? '规格书引用的输入或结果已变化，需重新生成。' : '规格书对应当前输入及保存结果。' };
    }
    const selectedEvidence = id === location.module && fixedRun ? fixed : evidence;
    if (selectedEvidence.error || methods.error) return { kind: 'error' as const, label: '读取失败', reason: message(selectedEvidence.error || methods.error) };
    if (id === 'structure' && !state.inputDirty && !selectedEvidence.data?.some(item=>optionalRecord(optionalRecord(item.study.definition).method).plugin_id==='cablesim.cable-geometry' && ['succeeded','partial'].includes(text(item.run.status))) && rows.some(row => row.outerM !== null)) return {kind:'current' as const,label:'当前',reason:'参数截面对应当前输入；外径与用料尚未运行。'};
    return moduleResultStatus(selectedEvidence.data, id, state.workspace?.revision, state.inputDirty || !!state.methodDrafts[id] || id === 'rating-table' && !!state.ratingDraft, methods.data);
  }
  const choose = useCallback((target: LayerTarget | null) => { setSelected(target); if (target) setCollapsed(false); }, []);
  const go = (module: string, tab: string) => navigate(typePath(location.wid!, module, tab, location.theme) + (location.revision ? '&revision=' + location.revision : '') + (location.run && module === location.module ? '&run=' + encodeURIComponent(location.run) : ''));
  useEffect(() => {
    if (module && location.wid && location.tab !== activeTab) {
      go(location.module, activeTab);
    }
  }, [module, location.wid, location.module, location.tab, activeTab]);
  function shortcut(event: KeyboardEvent<HTMLDivElement>) {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void state.save(); return; }
    if ((event.ctrlKey || event.metaKey) && !(event.target as HTMLElement).closest('input,textarea,[contenteditable=true]')) {
      if (event.key.toLowerCase() === 'z') { event.preventDefault(); void (event.shiftKey ? state.redo() : state.undo()); }
      if (event.key.toLowerCase() === 'y') { event.preventDefault(); void state.redo(); }
    }
    if (event.key === 'Escape' && !(event.target as HTMLElement).closest('input,textarea,[role=dialog],[role=combobox]')) { choose(null); setInfo(''); }
  }
  useEffect(() => {
    // A closed portal can return focus to body, outside the React workbench tree.
    // Keep document undo/save usable there; input editors retain their native undo.
    const fallback=(event:globalThis.KeyboardEvent)=>{
      const target=event.target instanceof HTMLElement?event.target:null;
      if(event.defaultPrevented||!(event.ctrlKey||event.metaKey)||target?.closest('.type-root,input,textarea,[contenteditable=true]')||window.document.querySelector('[role=dialog][data-state=open]'))return;
      if(event.key.toLowerCase()==='z'){event.preventDefault();void(event.shiftKey?state.redo():state.undo());}
      if(event.key.toLowerCase()==='y'){event.preventDefault();void state.redo();}
      if(event.key.toLowerCase()==='s'){event.preventDefault();void state.save();}
    };
    window.addEventListener('keydown',fallback);
    return()=>window.removeEventListener('keydown',fallback);
  },[state]);
  useEffect(() => { setInfo(''); setResultProperty(null); setCollapsed(false); }, [location.module, location.tab, selected]);
  useEffect(() => { setDetailOpen(location.module === 'structure' && Boolean(location.field)); }, [location.module, location.tab, location.layer, location.field]);
  useEffect(() => { if (location.module === 'structure' && location.layer) { const row = rows.find(row => row.id === location.layer); if (row) { setSelected(row.target); setCollapsed(false); } } }, [location.module, location.layer, cable?.id]);
  useEffect(() => {
    if (location.module !== 'structure' || !location.field || !detailOpen) return;
    if (location.layer && !sourceCable && row?.id !== location.layer) return;
    setInspectorView('input');
    if (sourceCable) { setCableId(sourceCable.id); setSelected(null); setCollapsed(false); }
    const focusField = () => {
      const node = [...window.document.querySelectorAll<HTMLElement>('.wb-detail [data-field-path]')].find(node => node.dataset.fieldPath === location.field);
      if (!node) return false;
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (parent instanceof HTMLDetailsElement) parent.open = true;
        if (parent.dataset.slot === 'disclosure' && parent.dataset.state === 'closed') parent.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')?.click();
      }
      const input = node.querySelector<HTMLElement>('input,textarea,[role=combobox]');
      if (!input || !input.getClientRects().length) return false;
      input.focus(); node.scrollIntoView({ block: 'nearest' });
      return true;
    };
    const observer = new MutationObserver(() => { if (focusField()) observer.disconnect(); });
    observer.observe(window.document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'data-state'] });
    const frame = requestAnimationFrame(() => { if (focusField()) observer.disconnect(); });
    return () => { cancelAnimationFrame(frame); observer.disconnect(); };
  }, [detailOpen, location.module, location.field, location.layer, row?.id, sourceCable?.id, cable?.id, selected]);
  useEffect(()=>{
    if(!methodModule||!location.field)return;
    const focus=()=>{
      const node=[...window.document.querySelectorAll<HTMLElement>('.type-method-fields [data-field-path]')].find(node=>node.dataset.fieldPath===location.field);
      if(!node)return false;
      for(let parent=node.parentElement;parent;parent=parent.parentElement){
        if(parent instanceof HTMLDetailsElement)parent.open=true;
        if(parent.dataset.slot==='disclosure'&&parent.dataset.state==='closed')parent.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')?.click();
      }
      node.querySelector<HTMLElement>('input,[role=combobox]')?.focus();node.scrollIntoView({block:'nearest'});
      return true;
    };
    const observer=new MutationObserver(()=>{if(focus())observer.disconnect();});
    observer.observe(window.document.body,{childList:true,subtree:true});
    const frame=requestAnimationFrame(()=>{if(focus())observer.disconnect();});
    return()=>{cancelAnimationFrame(frame);observer.disconnect();};
  },[methodModule,location.field,location.tab,methods.data]);
  const property = location.module === 'structure' && activeTab !== 'quantities' && document && row ? <FieldGroup className="type-property-wrapper">
    <PropertyPanel title={row.label} collapsed={collapsed} onToggle={() => setCollapsed(value => !value)} groups={[{ label: '结构输入', items: [
      { label: '材料', value: materialLabel(cleanLabel(row.material.label)), source: sourceKind(fieldSource(document, row.materialPath)), sourceDetail: text(fieldSource(document, row.materialPath).reference) || undefined },
      ...(row.target.role === 'conductor' ? [{ label: '标称截面', value: nominalNumber(nominalArea(document, row) === null ? null : nominalArea(document, row)! * 1e6), unit: 'mm²', source: sourceKind(fieldSource(document, row.path.replace(/diameter$/, 'nominal_area'))) }] : []),
      { label: '绘图外径', value: formatNumber(row.outerM === null ? null : row.outerM * 2000, 2), unit: 'mm', source: row.outerM === null ? undefined : 'derived', sourceDetail: '参数截面尺寸，原始实体结果见外径与用料页签' },
    ] }]} />
    {!collapsed && <FieldGroup className="type-property-fields"><TypeNumericField row={row} />
      <Field className="type-material-reference" title={materialLabel(cleanLabel(row.material.label))}><Select label="材料引用" value={row.material.id} disabled={state.busy || state.locked(row.materialPath)} options={document.materials.filter(item => item.category === row.material.category).map(item => ({ value: item.id, label: materialLabel(cleanLabel(item.label)), group: '同类别材料' }))} onChange={material => state.edit(row.materialPath, material)} /></Field>
      <ResourceBindings materialId={row.material.id} />
      {!sourceKind(source) && source.kind !== 'demo' && <FieldDescription className="type-field-source" title="此尺寸未提供来源；编辑后请补充工程依据。">来源未提供</FieldDescription>}<StructurePropertyInputs row={row} /></FieldGroup>}
  </FieldGroup> : location.module === 'structure' && activeTab !== 'quantities' ? document && state.workspace ? <DesignCard document={document} raw={state.workspace.raw} extra={state.workspace.raw.type_creation ? <TypeRatingInputs /> : undefined} /> : null
    : resultProperty ? <PropertyPanel title={resultProperty.title} groups={resultProperty.groups} extra={resultProperty.extra} collapsed={collapsed} onToggle={() => setCollapsed(value => !value)} />
      : document && state.workspace ? <DesignCard document={document} raw={state.workspace.raw} extra={location.module === 'structure' && state.workspace.raw.type_creation ? <TypeRatingInputs /> : undefined} /> : null;
  const dockTab = activeTab;
  const dockTabs = module?.tabs || [];
  const moduleOptions = typeModules.map(entry => ({ value: entry.id, label: entry.label, group: resultStatus(entry.id).label }));
  // 命令栏与研究工作台一致：模型（保存 / 撤销）、交付（规格书）；分析在各模块里运行
  const specification = typeModules.find(entry => entry.id === 'specification');
  const savePrimary = state.dirty && !state.readOnly && !state.loading && !!state.workspace && !!document;
  const moduleAction: CommandAction | null = primaryAction
    ? { ...primaryAction, variant: savePrimary ? 'outline' : primaryAction.variant }
    : location.module === 'structure' && !state.dirty && !state.readOnly && !state.loading && !state.busy && state.workspace && document && cable
      ? { id: 'next-standard-check', label: '标准核对', icon: 'module/standard-check', role: 'primary', onSelect: () => go('standard-check', 'results') }
      : null;
  const commandBar = <CommandBar label="型号命令" status={state.dirty ? `${state.changeCount} 处未保存` : location.module === 'specification' ? undefined : commandResultLabel(resultStatus(location.module), latestModuleRun(activeEvidence.data, location.module, methods.data), false)} actions={[
    { id:'save', label:'保存', icon:'action/save', role:'save', variant:savePrimary?'primary':'outline', loading:state.busy, disabledReason:state.readOnly?'此版本只读':!state.dirty?'没有未保存修改':!state.workspace?'型号尚未读取':undefined, onSelect:()=>void state.save() },
    ...(moduleAction ? [moduleAction] : []),
    { id:'undo', label:'撤销', icon:'action/undo', priority:40, disabledReason:state.readOnly?'此版本只读':state.busy?'正在保存或恢复修改':state.undoReason||(!state.canUndo?'当前模块没有可撤销的修改':undefined), onSelect:()=>void state.undo() },
    { id:'redo', label:'重做', icon:'action/redo', priority:40, disabledReason:state.readOnly?'此版本只读':state.busy?'正在保存或恢复修改':state.redoReason||(!state.canRedo?'当前模块没有可重做的修改':undefined), onSelect:()=>void state.redo() },
    { id:'study', label:'用于载流量研究', icon:'nav/study', priority:30, disabledReason:state.readOnly?'先基于此版本建立设计草稿':state.dirty?'请先保存型号修改':state.busy||!state.workspace?'型号尚未就绪':undefined, onSelect:()=>setStudyOpen(true) },
    ...(specification&&location.module!=='specification'?[{id:'specification',label:'规格书',icon:'result/report',priority:20,disabledReason:state.dirty?'请先保存修改':undefined,onSelect:()=>go('specification',specification.tabs[0][0])}]:[]),
  ]} />;
  const inspectorInputTabLabel = location.module === 'structure' && activeTab !== 'quantities' && row ? '层属性' : resultProperty ? '详情' : '型号名片';
  const inspector = <CardContent className="type-property-wrapper">
    <Tabs value={inspectorView} onValueChange={v => setInspectorView(v as typeof inspectorView)}>
      <TabsList aria-label="属性分页"><TabsTrigger value="input">{inspectorInputTabLabel}</TabsTrigger>
        {methodModule && <TabsTrigger value="method">方法</TabsTrigger>}
        <TabsTrigger value="agent">Agent</TabsTrigger></TabsList>
    </Tabs>
    {methodModule && inspectorView === 'method' ? <ItemActions className="inspector-method"><Button onClick={() => go(location.module, 'parameters')}>打开方法参数</Button></ItemActions> : inspectorView !== 'agent' && <>
    {document && document.cable_types.length > 1 && <FieldGroup className="inspector-block" aria-label="型号">
      <Select label="电缆结构" value={cable?.id} disabled={state.busy} options={document.cable_types.map(item => ({ value: item.id, label: cleanLabel(item.label), group: '电缆结构' }))} onChange={value => { setCableId(value); choose(null); }} />
    </FieldGroup>}
    {location.module === 'standard-check' && !resultProperty && document && state.workspace && <StandardSection document={document} revision={state.workspace.revision} />}
    {property}{location.module === 'structure' && cable && <StructureSourceInput cableId={cable.id} />}</>}
    {agentOpened && state.workspace && <CardContent className="type-agent-panel" hidden={inspectorView !== 'agent'}><AgentPanel key={state.workspace.id} workspaceId={state.workspace.id} context={cleanLabel(document?.name || '型号设计')} objectKind="type" objectTitle={cleanLabel(document?.name || '型号设计')} /></CardContent>}
  </CardContent>;
  const workspaceState = state.loading ? <LoadingState title="正在读取型号输入" />
    : !document && state.error ? <ErrorState title="型号读取失败" description={state.error} action={<Button onClick={state.reload}>重新读取</Button>} />
      : !document ? <EmptyState title="尚无型号输入" description="从型号列表选择型号。" action={<Button variant="primary" onClick={() => navigate('/types?theme=' + location.theme)}>选择型号</Button>} /> : null;
  return <TypeCommandSlot.Provider value={setPrimaryAction}><TypeInspectorContext.Provider value={{ show: showProperty, clear: clearProperty }}><Tabs className="type-root wb-type-root" data-save-validation={state.fieldError ? 'error' : undefined} value={dockTab} onValueChange={tab => go(location.module, tab)} onKeyDown={shortcut}><WorkbenchPage title={title} path={<Button size="compact" variant="link" onClick={() => navigate("/types?theme=" + location.theme)}>型号设计</Button>} status={<StatusMark kind={status} label={statusLabel + (demo ? ' · 演示' : '')} detail={state.error || (demo ? '型号基准含演示来源，请核对各字段工程依据。' : state.readOnly ? '所选输入快照只读；基准版本与来源见型号名片。' : state.dirty ? '保存后更新型号输入；原运行结果保留并标为过期。' : '当前编辑已保存；各模块的保存状态见型号模块选择器。')} />}
    actions={<><IconButton icon="action/edit" label="修改型号名称" disabled={state.busy || state.readOnly || !document} onClick={() => { setNewName(document?.name || ''); setRenaming(true); }} />
      <Button size="compact" onClick={() => setDetailOpen(true)}>{inspectorInputTabLabel}</Button></>}
    detailTitle={resultProperty?.title || inspectorInputTabLabel} detail={detailOpen && inspector} closeDetail={() => setDetailOpen(false)}>
    <ItemActions className="wb-module-actions">
      <Select label="型号模块" value={location.module} options={moduleOptions} onChange={id => { const entry = typeModules.find(item => item.id === id); if (entry) go(id, entry.tabs[0][0]); }} />
      {document && document.cable_types.length > 1 && <Select label="当前电缆" value={cable?.id} options={document.cable_types.map(item => ({value:item.id,label:cleanLabel(item.label)}))} onChange={value => {setCableId(value); choose(null);}} />}
      {commandBar}
    </ItemActions>
    <Card aria-label={module?.label || '型号模块'}>
      {dockTabs.length > 1 && <CardHeader><TabsList aria-label={(module?.label || '') + '页签'}>{dockTabs.map(([id, label]) => <TabsTrigger key={id} value={id}>{label}</TabsTrigger>)}</TabsList></CardHeader>}
      <TabsContent asChild value={dockTab}><CardContent className="type-page wb-stack" aria-label={module?.label || '型号模块'} aria-busy={state.loading || undefined} data-type-page={location.module} data-type-state={state.loading ? 'loading' : !document && state.error ? 'error' : !document || !document.cable_types.length ? 'empty' : state.workspace?.raw.historical ? 'historical' : 'success'}>
          {workspaceState}
          {structureError && location.module === 'structure' && <Alert variant="destructive"><AlertDescription>{structureError}</AlertDescription></Alert>}
          {state.error && document && <Alert variant="destructive" role="alert" className="type-notice-alert"><AlertDescription>{state.error}</AlertDescription></Alert>}
          {(info || state.notice) && <Alert role="status" className="type-notice-alert"><AlertDescription>{info || state.notice}</AlertDescription></Alert>}
          {location.run && location.module !== 'rating-table' && document && !state.loading && (evidence.isPending
            ? <Alert role="status" className="type-notice-alert"><AlertDescription>正在读取保存运行目录；已校验的选定结果可继续查看。</AlertDescription></Alert>
            : evidence.error ? <ErrorState title="保存运行目录不可用" description={message(evidence.error)} action={<Button onClick={() => void evidence.refetch()}>重新读取运行目录</Button>} /> : null)}
          {state.dirty && <Alert variant="warning" className="type-notice-alert"><AlertDescription>{state.changeCount} 处未保存 · {state.inputDirty ? evidence.data?.length ? '保存后重算受影响的结果。' : '保存后用于计算和交付。' : '保存方法条件后可运行。'}</AlertDescription></Alert>}
          {!document || state.loading ? null : !module ? <ErrorState title="型号模块不存在" description="此地址未注册为型号模块。" />
            : location.module === 'structure' ? dockTab === 'materials' ? <MaterialComparison />
              : dockTab === 'section' || dockTab === 'three' ? <CardContent className="wb-type-canvas"><TypeCanvas view={dockTab} cable={cable} selected={selected} onSelect={choose} /></CardContent>
              : <TypeStructure tab={dockTab} cable={cable} selected={selected} onSelect={choose} />
            : <TypeModulePage module={location.module} tab={dockTab} />}
      </CardContent></TabsContent>
    </Card>
    <Dialog open={renaming} onOpenChange={setRenaming} title="修改型号名称" actions={<Button variant="primary" disabled={!newName.trim() || state.readOnly} onClick={() => { state.edit('/name', newName.trim()); setRenaming(false); }}>确认</Button>}><Field><FieldLabel htmlFor="type-rename-input">新的型号名称</FieldLabel><Input id="type-rename-input" aria-label="新的型号名称" value={newName} maxLength={200} onChange={event => setNewName(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && newName.trim()) { state.edit('/name', newName.trim()); setRenaming(false); } }} /></Field></Dialog>
    {state.workspace && studyOpen && <TypeStudyDialog open onOpenChange={setStudyOpen} />}
  </WorkbenchPage></Tabs></TypeInspectorContext.Provider></TypeCommandSlot.Provider>;
}
