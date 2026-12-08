import { useState } from 'react';
import { CommandAction } from './command-slot';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { message, numeric, optionalRecord, record, text } from '@/api/client';
import type { components } from '@/api/generated/schema';
import { EngineeringGrid } from '@/components/engineering-grid';
import { InputPageLayout, PageHeader, ResultPageLayout } from '@/components/page-layout';
import { UnitField } from '@/components/unit-field';
import { EmptyState, ErrorState, InlineEmpty, LoadingState, StaleBanner } from '@/components/states';
import { StatusMark, type StatusKind } from '@/components/status-mark';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Disclosure } from '@/components/ui/disclosure';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';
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
type Row = RatingCondition & { id: string };
type RatingResultGridRow = {
  id: string;
  display: RatingResultRowDisplay;
  result?: Record<string, unknown>;
  snapshotCondition?: Record<string, unknown>;
  editableRow?: Row;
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
  unrunFallbackName?: string,
): RatingResultRowDisplay {
  const isSavedRow = result !== undefined || snapshotCondition !== undefined;
  const savedCondition = optionalRecord(result?.condition);
  const snapshot = optionalRecord(snapshotCondition);

  if (!isSavedRow) {
    return {
      name: unrunFallbackName?.trim() || '未输出',
      layout: '',
      layoutLabel: '未输出',
      ambientTemperatureC: null,
      depthM: null,
      soilRhoKMW: null,
      source: '',
      conditionSummary: '未输出',
      conditionTitle: '所选运行无此工况记录；待算条件见下方编辑区',
      hasSavedCondition: false,
    };
  }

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
  const unsupported = state.document?.cable_types[0]?.construction === 'multi_core';
  const [studyOpen, setStudyOpen] = useState(false);
  const layoutOptions = Object.entries(layouts).filter(([value]) => value.startsWith('three_core_') === threeCore).map(([value, label]) => ({ value, label, group: '敷设排列' }));
  const studies = useQuery({ queryKey: ['type-studies', state.workspace?.id], queryFn: ({ signal }) => typeStudies(state.workspace!.id, signal), enabled: !!state.workspace && !state.readOnly });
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
  const editableRowById = new Map<string, Row>(rows.map(row => [row.id, row]));
  const gridRowIds: string[] = [];
  for (const row of rows) gridRowIds.push(row.id);
  for (const id of resultRowById.keys()) {
    if (!editableRowById.has(id)) gridRowIds.push(id);
  }
  const gridRows: RatingResultGridRow[] = gridRowIds.map(id => {
    const result = resultRowById.get(id);
    const snapshotCondition = savedSnapshotConditions.get(id);
    const editableRow = editableRowById.get(id);
    return {
      id,
      result,
      snapshotCondition,
      editableRow,
      display: resolveRatingResultRowDisplay(result, snapshotCondition, editableRow?.name),
    };
  });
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
    const next = draft(), startedWithoutDraft = !state.ratingDraft;
    state.setRatingDraft(next);
    try {
      const id = 'condition-' + crypto.randomUUID();
      const compiled = await compileRating(state.workspace!.id, next.revision, { ...next.body, rows: [...next.body.rows, { case_id: id, name: name.trim(), layout, frequency_hz:Number(frequency) }] });
      const authoritative = ratingBody({ id: '', definition: compiled } as components['schemas']['StudyResponse']);
      const added = authoritative.rows.find(row => row.case_id === id);
      if (!added) throw Error('新增工况未完成，请重新添加');
      state.setRatingDraft(current => current ? { ...current, body: { ...current.body, rows: [...current.body.rows, added] } } : null); setOpen(false); setName('');
    } catch (failure) { if (startedWithoutDraft) state.setRatingDraft(current => current === next ? null : current); setError(message(failure)); } finally { setAdding(false); }
  }
  function select(gridRow: RatingResultGridRow) {
    setSelected(gridRow.id);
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
      { label: '真实结果与范围', items: [{ label: '允许电流', value: formatNumber(numeric(result?.value_a),1), unit: 'A', source: result && numeric(result.value_a) !== null ? 'calculation' : undefined, sourceDetail: saved ? methodLabel(saved.run) : undefined }, { label: '状态', value: text(result?.status) || '未运行' }, { label: '原因', value: text(result?.reason) || '—' }] },
      { label: '保存的实际工况', items: savedConditionItems.length ? savedConditionItems : [{ label: '保存工况', value: '未输出' }] },
      { label: '方法', items: [{ label: '方法', value: saved ? methodLabel(saved.run) : '未运行' }] },
    ], <ResultTrace items={[{label:'完整电流精度 / A',value:result?.value_a==null?'未输出':String(result.value_a)},{label:'原始工况',value:Object.keys(condition).length?JSON.stringify(condition):'未输出'},{label:'运行',value:saved?<EvidenceDigest value={saved.run.id} />:'未运行'},{label:'工件摘要',value:result?Object.entries(optionalRecord(result.artifact_digests)).map(([key,value])=><span key={key}>{displayName(key)} · <EvidenceDigest value={value} /> </span>):'未运行'}]} />);
  }
  async function definition() { if (!savedStudy) throw Error('请先保存工况表'); return compileRating(state.workspace!.id, state.workspace!.revision, ratingBody(savedStudy)); }
  const row = rows.find(row => row.id === selected) || rows[0];
  const selectedGridRow = gridRows.find(item => item.id === selected);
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
      <div className="type-create-fields">
        <Field>
          <FieldLabel htmlFor="rating-new-name">工况名称</FieldLabel>
          <Input id="rating-new-name" aria-label="工况名称" value={name} onChange={event => setName(event.target.value)} onKeyDown={event => { if (event.key === 'Enter'&&name.trim()) { event.preventDefault(); void add(); } }} />
        </Field>
        <Select label="工况排列" value={layout} options={layoutOptions} onChange={value => setLayout(value as typeof layout)} />
        <UnitField id="rating-new-freq" label="交流频率" ariaLabel="交流频率 / Hz" unit="Hz" value={frequency} onChange={setFrequency} />
        {error && <FieldError className="field-error">{error}</FieldError>}
      </div>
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
      <div className="type-page" data-type-page="rating-table-results" data-type-layout="input" data-type-state={bodyState}>
        {runControlNode}
        <InputPageLayout
          header={
            <PageHeader
              step="步骤 6 / 8 · 分析"
              title="载流量表 · 方法参数"
              description="本页编辑共用方法参数；每行排列、环境与载流量口径在“结果表 → 所选工况条件”维护。计算时逐行工况优先；全局额定模式只读并保留保存值；未单独设置的可选项按方法声明处理，空白不表示工况未保存。"
              status={methodBadge}
              nextStep={{ label: '下一步：方案对比', onClick: () => navigate(typePath(state.workspace!.id, 'comparison', 'matrix', location.theme)) }}
            />
          }
          canvasLabel="载流量表结构截面预览"
          inspectorLabel="载流量表方法参数"
          canvas={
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
          }
          inspector={
            bodyState === 'loading' ? (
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
          trialBar={
            <>
              <div className="trial-bar-status" role="status">{trialStatus}</div>
              <div className="trial-bar-actions">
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
              </div>
            </>
          }
        />
        {addDialogNode}
      </div>
    );
  }

  return (
    <div className="type-page" data-type-page="rating-table-results" data-type-layout="result" data-type-state={bodyState}>
      {runControlNode}
      <ResultPageLayout
        header={
          <PageHeader
            step="步骤 6 / 8 · 分析"
            title="载流量表"
            description="维护典型敷设排列与环境工况矩阵，批量计算本型号各工况允许电流；仅显示保存运行输出的数值与余量。"
            count={gridRows.length ? `${gridRows.length} 项工况` : undefined}
            actions={
              <Button size="compact" variant="outline" disabled={state.busy || state.readOnly || studies.isPending || !!studies.error || !!studyProjectionError || body.rows.length >= 100} onClick={() => { setOpen(true); setName(''); setLayout(threeCore ? 'three_core_buried_single' : 'trefoil'); }}>
                添加工况
              </Button>
            }
            nextStep={{ label: '下一步：方案对比', onClick: () => navigate(typePath(state.workspace!.id, 'comparison', 'matrix', location.theme)) }}
          />
        }
        banner={saved && !current ? <StaleBanner description="型号、方法或工况已变化；电流与拒算原因保留原运行数据。" /> : undefined}
      >
        {bodyState === 'loading' ? <LoadingState title="正在读取载流量工况与结果" /> : bodyState === 'error' ? <ErrorState title="载流量表不可用" description={bodyError} action={<Button onClick={() => { setError(''); void evidence.refetch(); void studies.refetch(); void results.refetch(); }}>重新读取</Button>} /> : <>
          {!gridRows.length ? <EmptyState title="尚无载流量工况" description="添加工况，核对尺寸与来源后保存。" /> : <>
            <div className="type-result-toolbar type-result-toolbar-inline"><Field orientation="horizontal" className="type-check-label w-auto"><Checkbox id="rating-select-all" aria-label="选择全部工况" checked={rows.length>0 && chosenCount===rows.length?true:chosenCount===0?false:'indeterminate'} disabled={state.readOnly||state.busy||!rows.length} onCheckedChange={checked=>{const next=draft();state.setRatingDraft({...next,body:{...next.body,selected_case_ids:checked===true?rows.map(row=>row.id):[]}});}} /><FieldLabel htmlFor="rating-select-all">全选工况</FieldLabel></Field><Badge variant="outline">已选 {chosenCount} / {rows.length}</Badge></div>
            <EngineeringGrid<RatingResultGridRow> label="载流量表" rowLabel={gridRow => gridRow.display.name} selectedId={selected} onSelect={select} rows={gridRows} columns={[
              { id: 'chosen', label: '计算', pinned: 'left', width: 50, minWidth: 46, sortable: false, filter: false, resizable: false, render: gridRow => gridRow.editableRow ? <Checkbox aria-label={'计算 ' + gridRow.display.name} checked={!body.selected_case_ids || body.selected_case_ids.includes(gridRow.id)} disabled={state.readOnly || state.busy} onCheckedChange={checked => { const next = draft(), ids = new Set(next.body.selected_case_ids ?? next.body.rows.map(item => item.case_id)); checked === true ? ids.add(gridRow.id) : ids.delete(gridRow.id); state.setRatingDraft({ ...next, body: { ...next.body, selected_case_ids: [...ids] } }); }} /> : <span className="muted" title="已从待算列表移除，仅保留所选运行结果">—</span> },
              { id: 'name', label: '工况', pinned: 'left', width: 132, minWidth: 112, sortValue: gridRow => gridRow.display.name, render: gridRow => <span className="engineering-grid-ellipsis" title={gridRow.display.name}>{gridRow.display.name}</span> },
              { id: 'current', label: '允许电流', unit: 'A', numeric: true, flex: 1, minWidth: 96, sortValue: gridRow => numeric(gridRow.result?.value_a), render: gridRow => formatNumber(numeric(gridRow.result?.value_a), 1) },
              { id: 'status', label: '状态', flex: 0.85, minWidth: 84, sortValue: gridRow => text(gridRow.result?.status) || '未运行', render: gridRow => <StatusMark kind={statusKinds[text(gridRow.result?.status)] || 'unknown'} label={text(gridRow.result?.status) || '未运行'} detail={text(gridRow.result?.reason) || undefined} /> },
              { id: 'margin', label: '余量', unit: 'A', numeric: true, flex: 0.75, minWidth: 74, sortValue: gridRow => numeric(optionalRecord(gridRow.result).margin_a), render: gridRow => <span title="只显示保存运行提供的余量；未提供时保持缺项">{formatNumber(numeric(optionalRecord(gridRow.result).margin_a), 1)}</span> },
              { id: 'conditions', label: '保存条件', unit: '°C · m', flex: 1.8, minWidth: 150, sortValue: gridRow => gridRow.display.ambientTemperatureC, filterValue: gridRow => `${gridRow.display.conditionSummary} ${gridRow.display.source}`, render: gridRow => <span className="type-rating-condition" title={gridRow.display.conditionTitle}>{gridRow.display.conditionSummary}</span> },
            ]} />
        {row && (
          <Disclosure className="type-rating-edit" defaultOpen title={`${state.readOnly ? '保存工况条件' : '待算工况条件（编辑区）'} · ${row.name}${selectedGridRow && !selectedGridRow.editableRow ? '（所选历史结果已从待算列表移除）' : ''}`}>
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
      </>}
    </>}
        {location.run && history.error && <ErrorState title="保存运行目录不可用" description={message(history.error)} action={<Button onClick={() => void history.refetch()}>重新读取运行目录</Button>} />}
      </ResultPageLayout>
      {addDialogNode}
    </div>
  );
}
