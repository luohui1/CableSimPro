import { useState } from 'react';
import { CommandAction } from './command-slot';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { message, numeric, optionalRecord, record, text } from '@/api/client';
import type { components } from '@/api/generated/schema';
import { EngineeringGrid } from '@/components/engineering-grid';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Toolbar } from '@/components/toolbar';
import { UnitField } from '@/components/unit-field';
import { EmptyState, ErrorState, InlineEmpty, LoadingState, StaleBanner } from '@/components/states';
import { StatusMark, type StatusKind } from '@/components/status-mark';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Disclosure } from '@/components/ui/disclosure';
import { FormalExport } from '@/components/formal-export';
import { Field, FieldDescription, FieldGroup, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { CableSection } from '@/features/drawing/cable-section';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog } from '@/components/ui/dialog';
import { Select } from '@/components/ui/select';
import { engineeringQuantity, formatNumber } from '@/lib/format';
import { displayName } from '@/lib/display-names';
import { useTypeWorkspace } from './provider';
import { typePath, useTypeNavigation } from './navigation';
import { currentEvidence, methodLabel, useTypeEvidence } from './evidence';
import { useTypeInspector } from './inspector';
import { compileRating, isRatingDefinition, ratingBody, typeStudies, type RatingDraft, type RatingCondition } from './rating-api';
import { fixedRatingEvidenceOptions, typeRatingResultsOptions } from './evidence-query';
import { matchingTypeRun } from './api';
import { TypeRunControl } from './run-control';
import { MethodParameterFields } from '@/components/method-parameter-fields';
import { EvidenceDigest } from './evidence-digest';
import { ResultTrace } from './result-detail';
import { TypeStudyDialog } from './study-dialog';
import { pointer } from '@/lib/domain-fields';
import { isStructureSourceError } from './method-error';

const layouts = { trefoil: '直埋 · 品字', flat: '直埋 · 水平', ducts: '排管 · 品字', air: '空气', three_core_buried_single: '三芯直埋 · 单回', three_core_buried_horizontal: '三芯直埋 · 三回水平', three_core_ducts_horizontal: '三芯排管 · 三回水平' };
const statusKinds: Record<string, StatusKind> = { 已计算: 'success', 未运行: 'unknown', 计算失败: 'error', 待补数据: 'unknown', 输入错误: 'error', 超出范围: 'inapplicable' };
const conditionLabels: Record<string, [string, string?]> = { frequency_hz: ['交流频率', 'Hz'], ambient_temperature_c: ['环境温度', '°C'], bonding: ['接地'], depth_m: ['实际中心埋深', 'm'], soil_rho_k_m_w: ['土壤热阻率', 'K·m/W'], actual_spacing_m: ['实际中心距', 'm'], spacing_m: ['给定中心距', 'm'], duct_inner_m: ['管内径', 'm'], duct_outer_m: ['管外径', 'm'], duct_rho_k_m_w: ['管材热阻率', 'K·m/W'], source: ['条件来源'], name: ['名称'], layout: ['实际排列'], rating_basis_name: ['负荷口径'], circuit_count: ['回路数'] };
export function ratingConditionNumber(key:string,value:number,unit?:string){return key==='circuit_count'?formatNumber(value,0):unit==='m'?formatNumber(value,2):engineeringQuantity(key,value,unit||'1').text;}
function ratingAmps(value: unknown) {
  const amps = numeric(value);
  return amps === null ? '未输出' : formatNumber(amps, 1);
}
type Row = RatingCondition & { id: string };
type RatingResultGridRow = {
  id: string;
  display: RatingResultRowDisplay;
  result?: Record<string, unknown>;
  snapshotCondition?: Record<string, unknown>;
};

export type RatingResultRowDisplay = {
  name: string;
  layout: string;
  layoutLabel: string;
  ambientTemperatureC: number | null;
  depthM: number | null;
  soilRhoKMW: number | null;
  source: string;
  conditionSummary: string;
  conditionTitle: string;
  hasSavedCondition: boolean;
};

/**
 * 结果行只读取所选运行保存的 condition 或固定输入快照，不读草稿或当前研究。
 * 若结果行存在但保存条件缺失，明确显示“未输出”。
 */
export function resolveRatingResultRowDisplay(
  result: Record<string, unknown> | undefined,
  snapshotCondition: Record<string, unknown> | undefined,
): RatingResultRowDisplay {
  const savedCondition = optionalRecord(result?.condition);
  const snapshot = optionalRecord(snapshotCondition);

  const name = text(savedCondition.name) || text(result?.name) || text(snapshot.name) || '未输出';
  const layout = text(savedCondition.layout) || text(snapshot.layout);
  const layoutLabel = layout ? (layouts[layout as keyof typeof layouts] || layout) : '未输出';
  const ambientTemperatureC = numeric(savedCondition.ambient_temperature_c) ?? numeric(snapshot.ambient_temperature_c);
  const depthM = numeric(savedCondition.depth_m) ?? numeric(snapshot.depth_m);
  const soilRhoKMW = numeric(savedCondition.soil_rho_k_m_w) ?? numeric(snapshot.soil_rho_k_m_w);
  const source = text(savedCondition.source) || text(snapshot.source);
  const hasSavedCondition = Boolean(layout) || ambientTemperatureC !== null || depthM !== null || soilRhoKMW !== null;

  let conditionSummary = '未输出';
  if (hasSavedCondition) {
    const tempText = ambientTemperatureC !== null ? `${formatNumber(ambientTemperatureC, 1)} °C` : '未输出';
    if (layout === 'air') {
      conditionSummary = `${layoutLabel} · ${tempText}`;
    } else if (layout) {
      const depthText = depthM !== null ? `${formatNumber(depthM, 2)} m` : '未输出';
      const rhoText = soilRhoKMW !== null ? `${formatNumber(soilRhoKMW, 2)} K·m/W` : '未输出';
      conditionSummary = `${layoutLabel} · ${tempText} · ${depthText} · ${rhoText}`;
    } else {
      const parts = [layoutLabel, tempText];
      if (depthM !== null) parts.push(`${formatNumber(depthM, 2)} m`);
      if (soilRhoKMW !== null) parts.push(`${formatNumber(soilRhoKMW, 2)} K·m/W`);
      conditionSummary = parts.join(' · ');
    }
  }

  const conditionTitle = hasSavedCondition
    ? `${conditionSummary} · ${source || '条件来源未输出'}`
    : '所选运行未输出保存工况条件';

  return {
    name,
    layout,
    layoutLabel,
    ambientTemperatureC,
    depthM,
    soilRhoKMW,
    source,
    conditionSummary,
    conditionTitle,
    hasSavedCondition,
  };
}

const ratingReadOnlyFields = { '/rating_mode': '全局额定模式只读，保留已保存值；计算采用每行的载流量口径，请在“结果表 → 待算工况条件（编辑区）”修改。' };
export function TypeRatingTable({ tab }: { tab: string }) {
  const state = useTypeWorkspace(), { location, navigate } = useTypeNavigation(), history = useTypeEvidence(), inspector = useTypeInspector();
  const queries = useQueryClient();
  const fixed = useQuery({ ...fixedRatingEvidenceOptions(queries, location.wid || '', location.run || ''),
    enabled: !!location.wid && !!location.run, refetchOnMount: false });
  // The selected immutable result does not wait for the independent history
  // directory. No single-run value is written to the history query cache.
  const evidence = location.run ? fixed : history;
  const threeCore = state.document?.cable_types[0]?.construction === 'three_core';
  const [temperatures, setTemperatures] = useState('');
  const [tableView, setTableView] = useState<'results' | 'conditions' | null>(null);
  const unsupported = state.document?.cable_types[0]?.construction === 'multi_core';
  const [studyOpen, setStudyOpen] = useState(false);
  const layoutOptions = Object.entries(layouts).filter(([value]) => value.startsWith('three_core_') === threeCore).map(([value, label]) => ({ value, label, group: '敷设排列' }));
  const studies = useQuery({ queryKey: ['type-studies', state.workspace?.id], queryFn: ({ signal }) => typeStudies(state.workspace!.id, signal), enabled: !!state.workspace && !state.readOnly });
  const [editingId, setEditingId] = useState('');
  const [targetCurrent, setTargetCurrent] = useState('');
  const requiredCurrent = targetCurrent.trim() ? Number(targetCurrent) : NaN;
  const checkingCurrent = Number.isFinite(requiredCurrent) && requiredCurrent > 0;
  const [selected, setSelected] = useState(''), [running, setRunning] = useState(false), [open, setOpen] = useState(false), [name, setName] = useState(''), [frequency, setFrequency] = useState('50'), [layout, setLayout] = useState<components['schemas']['RatingRow']['layout']>('trefoil'), [adding, setAdding] = useState(false), [error, setError] = useState('');
  let saved = null as NonNullable<typeof evidence.data>[number] | null, savedStudy: components['schemas']['StudyResponse'] | undefined, projectionError = '', studyProjectionError = '';
  try { saved = evidence.data?.find(item => isRatingDefinition(optionalRecord(item.run.snapshot).definition) && (!location.run || item.run.id === location.run) && (!location.revision || optionalRecord(item.run.snapshot).workspace_revision === location.revision)) || null; } catch (failure) { projectionError = message(failure); }
  try { savedStudy = studies.data?.filter(item => isRatingDefinition(item.definition)).sort((a, b) => b.created.localeCompare(a.created))[0]; } catch (failure) { studyProjectionError = message(failure); }
  const results = useQuery({ ...typeRatingResultsOptions(state.workspace?.id || '', text(saved?.run.id)),
    enabled: !!saved && tab !== 'parameters', refetchOnMount: !location.run });
  if (location.run && saved && results.data) {
    try { matchingTypeRun(state.workspace!.id, location.run, saved.run, results.data.run); }
    catch (failure) { projectionError = message(failure); }
  }
  const snapshotStudy = saved && state.readOnly ? { ...savedStudy, id: text(saved.study.id), definition: record(optionalRecord(saved.run.snapshot).definition, '固定工况配置') } as components['schemas']['StudyResponse'] : savedStudy;
  const savedSnapshotConditions = new Map<string, Record<string, unknown>>();
  if (saved) {
    try {
      const savedDefinition = optionalRecord(saved.run.snapshot).definition;
      if (isRatingDefinition(savedDefinition)) {
        for (const item of ratingBody({ id: text(saved.study.id), definition: savedDefinition } as components['schemas']['StudyResponse']).rows) {
          savedSnapshotConditions.set(item.case_id, item as unknown as Record<string, unknown>);
        }
      }
    } catch {
      // 保存定义不可解析时仅读取 result.condition，缺失字段显示“未输出”。
    }
  }
  const resultRowById = new Map<string, Record<string, unknown>>();
  for (const item of results.data?.rows || []) {
    const id = text(item.id) || text(item.case_id);
    if (id) resultRowById.set(id, item as unknown as Record<string, unknown>);
  }
  let body = state.ratingDraft && !state.readOnly ? state.ratingDraft.body : snapshotStudy ? ratingBody(snapshotStudy) : { rows: [], parameters: {}, selected_case_ids: null };
  const rows: Row[] = body.rows.map(row => ({ ...row, id: row.case_id }));
  const gridRowIds = new Set([...resultRowById.keys(), ...savedSnapshotConditions.keys()]);
  const gridRows: RatingResultGridRow[] = Array.from(gridRowIds, id => {
    const result = resultRowById.get(id);
    const snapshotCondition = savedSnapshotConditions.get(id);
    return { id, result, snapshotCondition, display: resolveRatingResultRowDisplay(result, snapshotCondition) };
  });
  const capacityScale = Math.max(checkingCurrent ? requiredCurrent : 0, ...gridRows.map(item => numeric(item.result?.value_a) ?? 0));
  const hasSavedMargin = gridRows.some(row => numeric(row.result?.margin_a) !== null);
  const chosenCount = rows.filter(row => !body.selected_case_ids || body.selected_case_ids.includes(row.id)).length;
  const current = !!saved && currentEvidence(saved.run, state.workspace?.revision, state.inputDirty || !!state.ratingDraft) && (state.readOnly || savedStudy?.id === saved.study.id && savedStudy?.revision === optionalRecord(saved.run.snapshot).study_revision);
  function draft(): RatingDraft { return state.ratingDraft || { body: structuredClone(body), revision: state.workspace!.revision, study: savedStudy, fields: {} }; }
  function update(id: string, field: string, value: unknown) { const next = draft(); state.setRatingDraft({ ...next, body: { ...next.body, rows: next.body.rows.map(row => row.case_id === id ? { ...row, [field]: value } : row) } }); }
  function numericField(row: Row, field: keyof Row, label: string, unit: string) {
    const key = row.id + '/' + field, raw = state.ratingDraft?.fields[key] ?? (numeric(row[field]) === null ? '' : String(row[field]));
    return (
      <UnitField
        id={`rating-${row.id}-${String(field)}`}
        label={label}
        ariaLabel={row.name + ' ' + label}
        unit={unit}
        value={raw}
        readOnly={state.readOnly || state.busy}
        onChange={nextVal => {
          const next = draft();
          state.setRatingDraft({ ...next, fields: { ...next.fields, [key]: nextVal } });
        }}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            const next = draft(), fields = { ...next.fields };
            delete fields[key];
            state.setRatingDraft({ ...next, fields });
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            void state.save();
          }
        }}
      />
    );
  }
  async function add() {
    if (!name.trim() || adding || state.readOnly) return; setAdding(true); setError('');
    if (!frequency.trim() || !Number.isFinite(Number(frequency)) || Number(frequency)<=0 || Number(frequency)>1000) { setError('交流频率：填写大于 0、不超过 1000 的频率，单位 Hz。'); setAdding(false); return; }
    const rawTemperatures = temperatures.trim() ? temperatures.trim().split(/[,，;；\s]+/).filter(Boolean) : [];
    const ambient = [...new Set(rawTemperatures.map(Number))];
    const count = Math.max(1, ambient.length);
    if (ambient.some(value => !Number.isFinite(value)) || body.rows.length + count > 100) {
      setError('请填写有效的环境温度，工况表最多容纳 100 行。'); setAdding(false); return;
    }
    const next = draft(), startedWithoutDraft = !state.ratingDraft;
    state.setRatingDraft(next);
    try {
      const additions = Array.from({length: count}, (_, index) => ({
        case_id: 'condition-' + crypto.randomUUID(), layout, frequency_hz: Number(frequency),
        name: ambient.length ? name.trim() + ' · ' + ambient[index] + ' °C' : name.trim(),
        ...(ambient.length ? { ambient_temperature_c: ambient[index] } : {}),
      }));
      const compiled = await compileRating(state.workspace!.id, next.revision, { ...next.body, rows: [...next.body.rows, ...additions] });
      const authoritative = ratingBody({ id: '', definition: compiled } as components['schemas']['StudyResponse']);
      const ids = new Set(additions.map(item => item.case_id));
      const added = authoritative.rows.filter(item => ids.has(item.case_id));
      if (added.length !== count) throw Error('工况未全部生成，请核对输入。');
      state.setRatingDraft(current => current ? { ...current, body: { ...current.body, rows: [...current.body.rows, ...added],
        selected_case_ids: current.body.selected_case_ids ? [...current.body.selected_case_ids, ...ids] : null } } : null);
      setEditingId(additions[0].case_id); setTableView('conditions'); setOpen(false); setName(''); setTemperatures('');
      if (tab === 'parameters') navigate(typePath(state.workspace!.id, 'rating-table', 'results', location.theme));
    } catch (failure) { if (startedWithoutDraft) state.setRatingDraft(current => current === next ? null : current); setError(message(failure)); } finally { setAdding(false); }
  }
  function select(gridRow: RatingResultGridRow) {
    setSelected(gridRow.id);
    if (state.readOnly) setEditingId(gridRow.id);
    const result = gridRow.result;
    const rawCondition = optionalRecord(result?.condition);
    const condition = Object.keys(rawCondition).length ? rawCondition : optionalRecord(gridRow.snapshotCondition);
    const savedConditionItems = Object.entries(condition)
      .filter(([key]) => key !== 'case_id' && key !== 'name' && key !== 'rating_basis' && (condition.layout === 'ducts' || condition.layout === 'three_core_ducts_horizontal' || !key.startsWith('duct_')))
      .map(([key, value]) => {
        const [label, unit] = conditionLabels[key] || [displayName(key)];
        const display = key === 'layout'
          ? layouts[text(value) as keyof typeof layouts] || text(value) || '未输出'
          : key === 'bonding'
            ? ({ both_ends: '两端接地', single_point: '单点接地', unspecified: '待明确' }[text(value)] || text(value) || '未输出')
            : numeric(value) === null
              ? value === null || value === undefined || value === '' ? '未输出' : String(value)
              : ratingConditionNumber(key, numeric(value)!, unit);
        return { label, value: display, unit: display === '未输出' ? undefined : unit, source: numeric(value) === null ? undefined : 'user' as const, sourceDetail: text(condition.source) || undefined };
      });
    inspector.show(gridRow.display.name, [
      { label: '真实结果与范围', items: [{ label: '允许电流', value: ratingAmps(result?.value_a), unit: numeric(result?.value_a) === null ? undefined : 'A', source: result && numeric(result.value_a) !== null ? 'calculation' : undefined, sourceDetail: saved ? methodLabel(saved.run) : undefined }, { label: '状态', value: text(result?.status) || '未运行' }, { label: '原因', value: text(result?.reason) || '—' }] },
      { label: '保存的实际工况', items: savedConditionItems.length ? savedConditionItems : [{ label: '保存工况', value: '未输出' }] },
      { label: '方法', items: [{ label: '方法', value: saved ? methodLabel(saved.run) : '未运行' }] },
    ], <ResultTrace items={[{label:'完整电流精度 / A',value:result?.value_a==null?'未输出':String(result.value_a)},{label:'原始工况',value:Object.keys(condition).length?JSON.stringify(condition):'未输出'},{label:'运行',value:saved?<EvidenceDigest value={saved.run.id} />:'未运行'},{label:'工件摘要',value:result?Object.entries(optionalRecord(result.artifact_digests)).map(([key,value])=><span key={key}>{displayName(key)} · <EvidenceDigest value={value} /> </span>):'未运行'}]} />);
  }
  async function definition() { if (!savedStudy) throw Error('请先保存工况表'); return compileRating(state.workspace!.id, state.workspace!.revision, ratingBody(savedStudy)); }
  const row = rows.find(item => item.id === editingId) || rows[0];
  // Current conditions are owned by the saved study. Only a historical form
  // reads its parameters from the verified result snapshot.
  const independentParameters=tab==='parameters' && !state.readOnly && !!savedStudy;
  const resultError=projectionError || (evidence.error ? message(evidence.error) : '');
  const bodyError=error || studyProjectionError || (!state.readOnly && studies.error ? message(studies.error) : '') || (!independentParameters ? resultError : '') || (tab!=='parameters' && results.error ? message(results.error) : '');
  const bodyState = running || !independentParameters && evidence.isPending || !state.readOnly && studies.isPending || saved && tab !== 'parameters' && results.isPending ? 'loading' : bodyError ? 'error' : independentParameters ? 'success' : !saved ? 'empty' : current ? 'success' : 'historical';
  if(unsupported)return <div className="type-page" data-type-page="rating-table-results" data-type-state="inapplicable"><EmptyState title="四芯载流量 · 方法未覆盖" description="四芯及 3+1 的中性线负荷与完整热路尚未接入。10 kV 及以下可在研究中按 GB 50217 校正有出处的同型号单根基准值；须核对温限、埋深、土壤及中性线负荷条件。没有适用基准时不输出电流。" action={<><Button disabled={state.dirty||state.busy||state.readOnly} onClick={()=>setStudyOpen(true)}>新建载流量研究</Button><Button variant="ghost" onClick={()=>navigate(typePath(state.workspace!.id,'structure','table',location.theme))}>继续完善护层与材料</Button></>} /><TypeStudyDialog open={studyOpen} onOpenChange={setStudyOpen} /></div>;
  const runControlNode = (
    <CommandAction>
      <TypeRunControl
        channel="rating-table"
        label="计算所选工况"
        locateIssue={reason => isStructureSourceError(reason) && state.document?.cable_types[0]
          ? <Button size="compact" onClick={() => navigate(typePath(state.workspace!.id, 'structure', 'table', location.theme)
            + '&field=' + encodeURIComponent(pointer('provenance', pointer('cable_types', state.document!.cable_types[0].id))))}>填写型号结构来源</Button>
          : <Button size="compact" onClick={() => navigate(typePath(state.workspace!.id, 'rating-table', 'parameters', location.theme))}>填写载流量方法参数</Button>}
        definition={definition}
        onBusy={setRunning}
        unavailable={!savedStudy || !body.rows.length ? '请先添加并保存工况表' : body.selected_case_ids?.length === 0 ? '尚未选择计算工况' : undefined}
      />
    </CommandAction>
  );
  const addDialogNode = (
    <Dialog open={open} onOpenChange={value => { if (!adding) setOpen(value); }} title="添加工况" description="选择排列后核对工况模板的尺寸、温度和来源。" actions={<Button variant="primary" loading={adding} disabled={!name.trim()} onClick={() => void add()}>添加到工况表</Button>}>
      <FieldGroup className="gap-3">
        <Field>
          <FieldLabel htmlFor="rating-new-name">工况名称</FieldLabel>
          <Input id="rating-new-name" aria-label="工况名称" value={name} onChange={event => setName(event.target.value)} onKeyDown={event => { if (event.key === 'Enter'&&name.trim()) { event.preventDefault(); void add(); } }} />
        </Field>
        <Select label="工况排列" value={layout} options={layoutOptions} onChange={value => setLayout(value as typeof layout)} />
        <UnitField id="rating-new-freq" label="交流频率" ariaLabel="交流频率 / Hz" unit="Hz" value={frequency} onChange={setFrequency} />
        <Field><FieldLabel htmlFor="rating-temperatures">环境温度矩阵 / °C（可选）</FieldLabel>
          <Input id="rating-temperatures" value={temperatures} placeholder="例如 15, 20, 25" onChange={event => setTemperatures(event.target.value)} />
          <FieldDescription>每个温度生成一行工况。留空时沿用所选排列的模板值。</FieldDescription>
        </Field>
        {error && <FieldError className="field-error">{error}</FieldError>}
      </FieldGroup>
    </Dialog>
  );

  if (tab === 'parameters') {
    const cable = state.document?.cable_types[0];
    const methodBadge = snapshotStudy ? (
      <Badge variant="outline">
        方法 {text(snapshotStudy.definition.method.plugin_id) === 'cablesim.iec60287' ? 'IEC 60287' : text(snapshotStudy.definition.method.plugin_id)} · {text(snapshotStudy.definition.method.version)}
      </Badge>
    ) : undefined;
    const trialStatus = state.readOnly
      ? <Badge variant="secondary">固定运行的方法参数（只读）</Badge>
      : state.inputDirty
        ? <StatusMark kind="draft" label="请先保存结构修改" />
        : state.ratingDraft
          ? <StatusMark kind="draft" label="方法参数已修改，尚未保存" />
          : !savedStudy
            ? <Badge variant="outline">先添加并保存工况后配置共用参数</Badge>
            : <StatusMark kind="saved" label="共用方法参数已保存" />;
    const resultsHref =
      typePath(state.workspace!.id, 'rating-table', 'results', location.theme)
      + (location.revision !== undefined ? '&revision=' + location.revision : '')
      + (location.run ? '&run=' + encodeURIComponent(location.run) : '');

    return (
      <Card className="type-page" data-type-page="rating-table-results" data-type-layout="input" data-type-state={bodyState}>
        {runControlNode}
        <CardHeader><CardTitle>载流量表 · 方法参数</CardTitle><CardDescription>共用参数适用于所选工况。</CardDescription>{methodBadge}</CardHeader>
        <CardContent className="grid gap-4">
          <Disclosure title="查看电缆结构截面">
            <div className="type-param-canvas">
              {cable && state.document ? (
                <div className="type-param-drawing">
                  <CableSection
                    cableType={cable}
                    materials={state.document.materials}
                    editable={false}
                    label={`${state.document.name} 结构截面`}
                  />
                </div>
              ) : (
                <InlineEmpty title="暂无可预览的电缆结构截面" />
              )}
              {independentParameters && resultError && (
                <div className="type-param-feedback">
                  <ErrorState title="保存结果不可用" description={resultError} action={<Button onClick={() => void evidence.refetch()}>重新读取结果</Button>} />
                </div>
              )}
              {location.run && history.error && (
                <div className="type-param-feedback">
                  <ErrorState title="保存运行目录不可用" description={message(history.error)} action={<Button onClick={() => void history.refetch()}>重新读取运行目录</Button>} />
                </div>
              )}
            </div>
          </Disclosure>
          {bodyState === 'loading' ? (
              <div className="type-param-state"><LoadingState title="正在读取载流量方法参数" /></div>
            ) : bodyState === 'error' ? (
              <div className="type-param-state"><ErrorState title="载流量表不可用" description={bodyError} action={<Button onClick={() => { setError(''); void evidence.refetch(); void studies.refetch(); void results.refetch(); }}>重新读取</Button>} /></div>
            ) : snapshotStudy ? (
              <div className="type-rating-parameters">
                <MethodParameterFields
                  method={snapshotStudy.definition.method}
                  namespace="rating-table"
                  values={body.parameters || {}}
                  readOnly={state.readOnly || state.busy}
                  readOnlyFields={ratingReadOnlyFields}
                  advancedDisclosure
                  sources={snapshotStudy.definition.input_sources}
                  draftFields={state.ratingDraft?.parameterFields}
                  onDraftChange={(field, key) => state.setRatingDraft(current => { const next = current || draft(), parameterFields = { ...next.parameterFields }; if (field) parameterFields[key] = field; else delete parameterFields[key]; return { ...next, parameterFields }; })}
                  onChange={(path, value) => state.setRatingDraft(current => { const next = current || draft(), parameters = structuredClone(next.body.parameters || {}), parts = path.split('/').filter(Boolean); let target: Record<string, unknown> = parameters; for (const key of parts.slice(0, -1)) { target[key] = optionalRecord(target[key]); target = target[key] as Record<string, unknown>; } if (value === undefined) delete target[parts.at(-1)!]; else target[parts.at(-1)!] = value; return { ...next, body: { ...next.body, parameters } }; })}
                />
              </div>
            ) : (
              <div className="type-param-state"><EmptyState title="尚无保存的载流量方法参数" description="先添加并保存工况。" /></div>
            )
          }
        </CardContent>
        <CardFooter className="flex-wrap gap-2">
          {trialStatus}
                {snapshotStudy && (
                  <Button size="compact" variant="ghost" onClick={() => navigate(resultsHref)}>
                    查看逐行工况
                  </Button>
                )}
                {!state.readOnly && (
                  <>
                    <Button size="compact" variant="outline" disabled={state.busy || studies.isPending || !!studies.error || !!studyProjectionError || body.rows.length >= 100} onClick={() => { setOpen(true); setName(''); setLayout(threeCore ? 'three_core_buried_single' : 'trefoil'); }}>
                      添加工况
                    </Button>
                    <Button size="compact" variant={state.ratingDraft ? 'primary' : 'outline'} loading={state.busy} disabled={!state.dirty || state.busy} onClick={() => void state.save()}>
                      保存方法条件
                    </Button>
                  </>
                )}
        </CardFooter>
        {addDialogNode}
      </Card>
    );
  }

  return (
    <Card className="type-page" data-type-page="rating-table-results" data-type-layout="result" data-type-state={bodyState}>
      {runControlNode}
      <CardHeader>
        <CardTitle>载流量表</CardTitle>
        <Toolbar label="工况矩阵操作">
              <FormalExport kind="rating_table" triggerLabel="导出工况矩阵（PDF / Excel）"
                source={saved && results.data && state.workspace && saved.run.integrity === 'verified'
                  && text(saved.run.input_digest) && text(saved.run.output_digest) ? {
                    workspace_id: state.workspace.id, expected_revision: state.workspace.revision,
                    runs: [{run_id: text(saved.run.id), input_digest: text(saved.run.input_digest), output_digest: text(saved.run.output_digest)}],
                  } : null} />
              <Button size="compact" variant="outline" disabled={state.busy || state.readOnly || studies.isPending || !!studies.error || !!studyProjectionError || body.rows.length >= 100} onClick={() => { setOpen(true); setName(''); setLayout(threeCore ? 'three_core_buried_single' : 'trefoil'); }}>
                添加工况
              </Button>
        </Toolbar>
      </CardHeader>
      <CardContent>
        {saved && !current && <StaleBanner description="所选运行保存于较早修订。在工况配置中核对当前条件。" />}
        {bodyState === 'loading' ? <LoadingState title="正在读取载流量工况与结果" /> : bodyState === 'error' ? <ErrorState title="载流量表不可用" description={bodyError} action={<Button onClick={() => { setError(''); void evidence.refetch(); void studies.refetch(); void results.refetch(); }}>重新读取</Button>} /> : <>
        <Tabs value={tableView ?? (gridRows.length || state.readOnly ? 'results' : 'conditions')}
          onValueChange={value => setTableView(value as 'results' | 'conditions')}>
          <TabsList aria-label="载流量表内容">
            <TabsTrigger value="results">保存结果（{gridRows.length}）</TabsTrigger>
            <TabsTrigger value="conditions">工况配置（{rows.length}）</TabsTrigger>
          </TabsList>
          <TabsContent value="results" className="grid gap-3">
          {!gridRows.length ? <EmptyState title="尚无保存的载流量结果" description="在编辑区添加并保存工况，计算后在此查看结果。" /> : (
            <EngineeringGrid<RatingResultGridRow> label="载流量表" rowLabel={gridRow => gridRow.display.name} selectedId={selected} onSelect={select} rows={gridRows} columns={[
              { id: 'name', label: '工况', pinned: 'left', width: 132, minWidth: 112, sortValue: gridRow => gridRow.display.name, render: gridRow => <span className="engineering-grid-ellipsis" title={gridRow.display.name}>{gridRow.display.name}</span> },
              { id: 'current', label: '允许电流', unit: 'A', numeric: true, flex: 1.3, minWidth: 132, sortValue: gridRow => numeric(gridRow.result?.value_a), render: gridRow => {
                const capacity = numeric(gridRow.result?.value_a);
                return <div className="wb-rating-capacity">
                  <strong>{ratingAmps(gridRow.result?.value_a)}</strong>
                  {capacity !== null && capacityScale > 0 && <Progress value={Math.max(0, capacity / capacityScale * 100)}
                    aria-label={checkingCurrent ? '允许电流与目标或最高值的比例' : '允许电流与最高值的比例'}
                    tone={checkingCurrent ? capacity < requiredCurrent ? 'failure' : 'success' : 'current'} />}
                </div>;
              } },
              ...(checkingCurrent ? [{
                id: 'target-margin', label: '距目标电流', unit: 'A', numeric: true, minWidth: 120,
                sortValue: (item: RatingResultGridRow) => numeric(item.result?.value_a) === null ? null : Number(item.result?.value_a) - requiredCurrent,
                render: (item: RatingResultGridRow) => {
                  const capacity = numeric(item.result?.value_a);
                  return capacity === null ? '未输出' : <Badge variant={capacity < requiredCurrent ? 'failure' : 'success'}><span className="status-dot" />
                    {capacity >= requiredCurrent ? '+' : ''}{ratingAmps(capacity - requiredCurrent)}
                  </Badge>;
                },
              }] : []),
              { id: 'status', label: '状态', flex: 0.85, minWidth: 84, sortValue: gridRow => text(gridRow.result?.status) || '未运行', render: gridRow => <StatusMark kind={statusKinds[text(gridRow.result?.status)] || 'unknown'} label={text(gridRow.result?.status) || '未运行'} detail={text(gridRow.result?.reason) || undefined} /> },
              ...(hasSavedMargin ? [{ id: 'margin', label: '保存余量', unit: 'A', numeric: true, flex: 0.75, minWidth: 88, sortValue: (gridRow: RatingResultGridRow) => numeric(gridRow.result?.margin_a), render: (gridRow: RatingResultGridRow) => ratingAmps(gridRow.result?.margin_a) }] : []),
              { id: 'conditions', label: '保存条件', unit: '°C · m', flex: 1.8, minWidth: 150, sortValue: gridRow => gridRow.display.ambientTemperatureC, filterValue: gridRow => `${gridRow.display.conditionSummary} ${gridRow.display.source}`, render: gridRow => <span className="type-rating-condition" title={gridRow.display.conditionTitle}>{gridRow.display.conditionSummary}</span> },
            ]} />
          )}
          {!!gridRows.length && <Disclosure className="wb-rating-target" title={checkingCurrent ? `核对目标电流 · ${ratingAmps(requiredCurrent)} A` : '核对目标电流'}>
            <UnitField id="rating-target-current" label="目标电流" ariaLabel="核对目标电流 / A" unit="A" value={targetCurrent} onChange={setTargetCurrent} />
          </Disclosure>}
          </TabsContent>
          <TabsContent value="conditions" className="grid gap-3">
            {rows.length ? <EngineeringGrid<Row> label="工况配置" rows={rows} rowLabel={item => item.name} selectedId={row?.id}
              onSelect={item => setEditingId(item.id)} columns={[
                {id:'name',label:'工况',pinned:'left',render:item => item.name},
                {id:'layout',label:'排列',render:item => layouts[item.layout]},
                {id:'ambient',label:'环境温度',unit:'°C',numeric:true,render:item => state.ratingDraft?.fields[item.id + '/ambient_temperature_c'] ?? formatNumber(item.ambient_temperature_c,1)},
                {id:'depth',label:'中心埋深',unit:'m',numeric:true,render:item => state.ratingDraft?.fields[item.id + '/depth_m'] ?? formatNumber(item.depth_m,2)},
                {id:'resistivity',label:'土壤热阻率',unit:'K·m/W',numeric:true,render:item => state.ratingDraft?.fields[item.id + '/soil_rho_k_m_w'] ?? formatNumber(item.soil_rho_k_m_w,2)},
              ]} /> : <InlineEmpty title="尚无工况，点击「添加工况」建立工况表。" />}
        {row && (
          <Disclosure key={row.id} className="type-rating-edit" defaultOpen title={row.name + (state.readOnly ? ' · 保存条件' : ' · 编辑条件')}>
            <div className="type-result-toolbar type-result-toolbar-inline">
              <Select label={state.readOnly ? '查看工况' : '编辑工况'} value={row.id}
                options={rows.map(item => ({ value: item.id, label: item.name }))} onChange={setEditingId} />
              <Field orientation="horizontal" className="type-check-label w-auto">
                <Checkbox id="rating-select-current" aria-label={'计算 ' + row.name}
                  checked={!body.selected_case_ids || body.selected_case_ids.includes(row.id)}
                  disabled={state.readOnly || state.busy} onCheckedChange={checked => {
                    const next = draft(), ids = new Set(next.body.selected_case_ids ?? rows.map(item => item.id));
                    if (checked === true) ids.add(row.id);
                    else ids.delete(row.id);
                    state.setRatingDraft({ ...next, body: { ...next.body, selected_case_ids: [...ids] } });
                  }} />
                <FieldLabel htmlFor="rating-select-current">计算此工况</FieldLabel>
              </Field>
              <Field orientation="horizontal" className="type-check-label w-auto">
                <Checkbox id="rating-select-all" aria-label="选择全部工况"
                  checked={chosenCount === rows.length ? true : chosenCount === 0 ? false : 'indeterminate'}
                  disabled={state.readOnly || state.busy} onCheckedChange={checked => {
                    const next = draft();
                    state.setRatingDraft({ ...next, body: { ...next.body, selected_case_ids: checked === true ? rows.map(item => item.id) : [] } });
                  }} />
                <FieldLabel htmlFor="rating-select-all">全选工况</FieldLabel>
              </Field>
              <Badge variant="outline">已选 {chosenCount} / {rows.length}</Badge>
            </div>
            <div className="type-rating-fields">
              <Field>
                <FieldLabel htmlFor={`rating-name-${row.id}`}>工况名称</FieldLabel>
                <Input id={`rating-name-${row.id}`} aria-label="工况名称" value={row.name} readOnly={state.readOnly || state.busy} onChange={event => update(row.id, 'name', event.target.value)} />
              </Field>
              <Select label="排列" value={row.layout} disabled={state.readOnly || state.busy} options={layoutOptions} onChange={value => update(row.id, 'layout', value)} />
              <Select label="载流量口径" value={row.rating_basis || 'individual'} disabled={state.readOnly || state.busy} options={[{ value: 'simultaneous', label: '全回路等负荷', group: '负荷口径' }, { value: 'individual', label: '首回路变化，其他回路保持保存负荷', group: '负荷口径' }]} onChange={value => update(row.id, 'rating_basis', value)} />
              {numericField(row, 'ambient_temperature_c', '环境温度', '°C')}
              {row.layout !== 'air' && (
                <>
                  {numericField(row, 'depth_m', '中心埋深', 'm')}
                  {numericField(row, 'soil_rho_k_m_w', '土壤热阻率', 'K·m/W')}
                </>
              )}
              {numericField(row, 'spacing_m', '中心距', 'm')}
              <Select label="接地" value={row.bonding} disabled={state.readOnly || state.busy} options={[{ value: 'both_ends', label: '两端接地', group: '护套接地' }, { value: 'single_point', label: '单点接地', group: '护套接地' }, { value: 'unspecified', label: '待明确', group: '护套接地' }]} onChange={value => update(row.id, 'bonding', value)} />
              {(row.layout === 'ducts' || row.layout === 'three_core_ducts_horizontal') && (
                <>
                  {numericField(row, 'duct_inner_m', '管内径', 'm')}
                  {numericField(row, 'duct_outer_m', '管外径', 'm')}
                  {numericField(row, 'duct_rho_k_m_w', '管材热阻率', 'K·m/W')}
                </>
              )}
              <Field className="type-rating-source">
                <FieldLabel htmlFor={`rating-source-${row.id}`}>条件来源</FieldLabel>
                <Input id={`rating-source-${row.id}`} aria-label="条件来源" value={row.source || ''} readOnly={state.readOnly || state.busy} onChange={event => update(row.id, 'source', event.target.value)} />
              </Field>
              <div>
                <Button size="compact" variant="outline" disabled={state.readOnly || state.busy} onClick={() => { const next = draft(); state.setRatingDraft({ ...next, body: { ...next.body, rows: next.body.rows.filter(item => item.case_id !== row.id), selected_case_ids: next.body.selected_case_ids?.filter(id => id !== row.id) ?? null } }); }}>删除工况</Button>
              </div>
            </div>
          </Disclosure>
        )}
          </TabsContent>
        </Tabs>
        </>}
        {location.run && history.error && <ErrorState title="保存运行目录不可用" description={message(history.error)} action={<Button onClick={() => void history.refetch()}>重新读取运行目录</Button>} />}
      </CardContent>
      {addDialogNode}
    </Card>
  );
}
