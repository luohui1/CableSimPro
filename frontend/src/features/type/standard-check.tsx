import { useState } from 'react';
import { CommandAction } from './command-slot';
import { api, ApiError, array, message, numeric, optionalRecord, record, responseData, text } from '@/api/client';
import { DataTable } from '@/components/data-table';
import { Icon } from '@/components/icon';
import { CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ItemActions } from '@/components/ui/item';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { InlineEmpty, ErrorState, LoadingState, StaleBanner } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Toolbar } from '@/components/toolbar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip } from '@/components/ui/tooltip';
import { formatNumber } from '@/lib/format';
import { displayName, displayText } from '@/lib/display-names';
import { stripScopePrefix } from '@/lib/standard-check-scope';
import { useTypeWorkspace } from './provider';
import { useTypeNavigation, typePath } from './navigation';
import { artifactRows, chooseEvidence, currentEvidence, methodLabel, useTypeResultEvidence } from './evidence';
import { useTypeInspector } from './inspector';
import { TypeRunControl, methodForArtifact } from './run-control';
import { SavedRunPicker } from './saved-run-picker';
import { issuePresentation } from './result-presentation';
import { ResultTrace } from './result-detail';
import { MeasurementEntry, measuredEntries, measurementSource } from './measurements';
import { EngineeringInputEntry, hasEngineeringInputs } from './engineering-inputs';
import { BasisInputRepair } from './basis-input-repair';
import { StandardSection } from './standard-section';

const verdicts: Record<string, { variant: 'success' | 'failure' | 'warning' | 'stale'; label: string; color: string }> = {
  passed: { variant: 'success', label: '满足', color: 'var(--success)' },
  failed: { variant: 'failure', label: '不满足', color: 'var(--error)' },
  missing: { variant: 'warning', label: '待补数据', color: 'var(--attention)' },
  uncovered: { variant: 'stale', label: '未覆盖', color: 'var(--text-secondary)' },
};
type StandardRow = Record<string, unknown> & { id: string };
export type StandardVerdictKey = 'passed' | 'failed' | 'missing' | 'uncovered';
export type StandardCheckCoreRef = { id: string };
export type StandardCheckGroup<T extends Record<string, unknown> = StandardRow> = {
  id: string;
  baseLabel: string;
  label: string;
  rows: T[];
};

function resultCounts(rows: readonly Record<string, unknown>[]) {
  return Object.fromEntries(
    Object.keys(verdicts).map(key => [key, rows.filter(row => row.verdict === key).length]),
  ) as Record<StandardVerdictKey, number>;
}

/**
 * 校验保存工件 `counts` 与逐行判定完全一致：
 * - 声明的每个键必须属于已知判定且数值等于实际行数；
 * - 逐行结果中实际出现的每个判定类别（行数 > 0）必须出现在保存 `counts` 中。
 * 返回值仅保留保存工件显式声明的键，不补出未声明的类别。
 */
export function validateStandardCheckCounts(
  rawCounts: unknown,
  rows: readonly Record<string, unknown>[],
): Partial<Record<StandardVerdictKey, number>> {
  const counts = record(rawCounts, '要求统计');
  const actual = resultCounts(rows);
  const validated: Partial<Record<StandardVerdictKey, number>> = {};
  for (const [key, value] of Object.entries(counts)) {
    const parsed = numeric(value);
    if (!(key in actual) || parsed === null || !Number.isInteger(parsed) || parsed !== actual[key as StandardVerdictKey]) {
      throw new ApiError(502, '要求统计与保存的逐行判定不一致，未给出合规结论');
    }
    validated[key as StandardVerdictKey] = parsed;
  }
  for (const [key, count] of Object.entries(actual) as [StandardVerdictKey, number][]) {
    if (count > 0 && !Object.hasOwn(counts, key)) {
      throw new ApiError(502, '要求统计缺少已出现判定的保存计数，未给出合规结论');
    }
  }
  return validated;
}

function collectExtraCoreIds(
  rows: readonly Record<string, unknown>[],
  coreOrder: readonly StandardCheckCoreRef[],
): string[] {
  const knownIds = new Set(coreOrder.map(core => core.id));
  const extra: string[] = [];
  for (const row of rows) {
    const coreId = text(optionalRecord(row.target).core_id);
    if (coreId && !knownIds.has(coreId) && !extra.includes(coreId)) {
      extra.push(coreId);
    }
  }
  return extra.sort((left, right) => {
    const leftNum = /^core[-_]?(\d+)$/i.exec(left);
    const rightNum = /^core[-_]?(\d+)$/i.exec(right);
    if (leftNum && rightNum) return Number(leftNum[1]) - Number(rightNum[1]);
    return 0;
  });
}

export function resolveStandardCheckGroup(
  row: Record<string, unknown>,
  coreOrder: readonly StandardCheckCoreRef[],
  extraCoreIds: readonly string[],
): { id: string; label: string; order: number } {
  const coreId = text(optionalRecord(row.target).core_id);
  if (coreId) {
    const knownIndex = coreOrder.findIndex(core => core.id === coreId);
    if (knownIndex >= 0) {
      return { id: `core:${coreId}`, label: `芯 ${knownIndex + 1}`, order: knownIndex };
    }
    const extraIndex = extraCoreIds.indexOf(coreId);
    const match = /^core[-_]?(\d+)$/i.exec(coreId);
    const seq = coreOrder.length + (extraIndex >= 0 ? extraIndex : 0) + 1;
    const label = match ? `芯 ${Number(match[1])}` : `芯 ${seq}（${coreId}）`;
    return {
      id: `core:${coreId}`,
      label,
      order: coreOrder.length + (extraIndex >= 0 ? extraIndex : extraCoreIds.length),
    };
  }
  return { id: 'common', label: '公共', order: Number.MAX_SAFE_INTEGER };
}

/** 按保存工件 `target.core_id` 动态分组，支持低压四芯及以上任意芯数。 */
export function groupStandardCheckRows<T extends Record<string, unknown>>(
  rows: readonly T[],
  coreOrder: readonly StandardCheckCoreRef[],
  filter: string = 'all',
): StandardCheckGroup<T>[] {
  const extraCoreIds = collectExtraCoreIds(rows, coreOrder);
  const buckets = new Map<string, { id: string; baseLabel: string; order: number; rows: T[] }>();
  for (const row of rows) {
    if (filter !== 'all' && text(row.verdict) !== filter) continue;
    const meta = resolveStandardCheckGroup(row, coreOrder, extraCoreIds);
    let bucket = buckets.get(meta.id);
    if (!bucket) {
      bucket = { id: meta.id, baseLabel: meta.label, order: meta.order, rows: [] };
      buckets.set(meta.id, bucket);
    }
    bucket.rows.push(row);
  }
  return [...buckets.values()]
    .sort((left, right) => left.order - right.order)
    .map(bucket => {
      const sortedRows = [...bucket.rows].sort(
        (left, right) => (verdictPriority[text(left.verdict)] ?? 9) - (verdictPriority[text(right.verdict)] ?? 9),
      );
      const groupCounts = resultCounts(sortedRows);
      const verdictSummary = Object.entries(verdicts)
        .filter(([key]) => (groupCounts[key as StandardVerdictKey] ?? 0) > 0)
        .map(([key, item]) => `${item.label} ${groupCounts[key as StandardVerdictKey]}`)
        .join(' · ');
      return {
        id: bucket.id,
        baseLabel: bucket.baseLabel,
        label: `${bucket.baseLabel} · ${verdictSummary}`,
        rows: sortedRows,
      };
    });
}
const verdictPriority: Record<string, number> = { failed: 0, missing: 1, uncovered: 2, passed: 3 };
const basisLabels: Record<string, string> = {
  measurement: '实测',
  design: '设计',
  derived: '推导',
  manufacturer_limit: '厂家声明',
};

export function resultValue(value: unknown, row: StandardRow) {
  const number = numeric(value);
  if (number === null) return '—';
  const percent = row.unit === '1' && /率|偏差/.test(text(row.title));
  return formatNumber(percent ? number * 100 : number, row.unit === 'Ω/km' ? 4 : percent ? 1 : row.unit === '1' ? 0 : 2)
    + (percent ? ' %' : row.unit === '1' ? '' : ' ' + text(row.unit));
}

function requirement(row: StandardRow) {
  const sign = { '>=': '≥', '<=': '≤', '=': '=' }[text(row.comparison)];
  return numeric(row.limit) === null ? text(row.rule_requirement) || '未确定' : (sign || '') + ' ' + resultValue(row.limit, row);
}

type DeclaredMissingField = { field: string; label: string };

export function standardCheckFieldPath(path: string): string {
  if (!path || path.startsWith("/")) return path;
  return `/${path
    .split(".")
    .map((part) => part.replace(/~/g, "~0").replace(/\//g, "~1"))
    .join("/")}`;
}

function fieldLabel(field: string) {
  return displayName(field.split('/').filter(Boolean).at(-1) || field, field);
}

export function standardMissingFields(
  row: Record<string, unknown>,
): DeclaredMissingField[] {
  const fields: DeclaredMissingField[] = [];
  const add = (field: string, label: string) => {
    if (!field && !label) return;
    const resolvedLabel = label || fieldLabel(field);
    if (!fields.some((item) => (field && item.field === field) || item.label === resolvedLabel)) {
      fields.push({ field, label: resolvedLabel });
    }
  };
  const declared = (value: unknown) =>
    typeof value === 'string'
      ? { field: value, label: fieldLabel(value) }
      : {
          field: text(optionalRecord(value).field) || text(optionalRecord(value).path),
          label: text(optionalRecord(value).label) || text(optionalRecord(value).name),
        };

  if (Array.isArray(row.missing_input_fields)) {
    row.missing_input_fields.forEach((value) => {
      const item = declared(value);
      add(item.field, item.label);
    });
  }
  if (Array.isArray(row.basis_missing_fields)) {
    row.basis_missing_fields.forEach((value) => {
      const item = declared(value);
      add(item.field, item.label);
    });
  }

  const verdict = text(row.verdict) || text(row.status);
  const reason = verdict === 'missing'
    ? text(row.verdict_reason) || text(row.reason) || text(row.basis_reason)
    : '';
  const reasonMatch =
    /(?:(?:缺字段|缺少|未提供|待补齐|请填写)[：:\s]*|待补[：:])([^；。\n]+)/u.exec(reason);
  reasonMatch?.[1]
    .split(/[、，,]/u)
    .map((label) => label.trim())
    .filter(Boolean)
    .forEach((label) => add(label.startsWith('/') ? label : '', label.startsWith('/') ? fieldLabel(label) : label));
  return fields;
}

export function extractStandardMissingField(
  row: Record<string, unknown>,
): { shortText: string; detailText: string } | null {
  const missing = standardMissingFields(row);
  if (missing.length > 0) {
    const joined = missing.map((field) => field.label).join('、');
    return {
      shortText: `缺：${joined}`,
      detailText: text(row.reason) || text(row.verdict_reason) || text(row.basis_reason)
        ? displayText(text(row.reason) || text(row.verdict_reason) || text(row.basis_reason))
        : `待补齐：${joined}`,
    };
  }
  return null;
}

export type StandardCheckAction =
  | { kind: 'engineering'; field: string; label: string }
  | { kind: 'measurement'; field: string; label: string }
  | { kind: 'basis'; field: string; label: string }
  | { kind: 'structure'; layer: string; field: string; label: string }
  | { kind: 'route'; module: string; tab: string; field: string; label: string };

export function standardCheckAction(
  row: Record<string, unknown>,
  cableId: string,
): StandardCheckAction | null {
  const missing = standardMissingFields(row);
  if (missing.length) {
    const definitions = Array.isArray(row.engineering_inputs)
      ? row.engineering_inputs.map(optionalRecord)
      : [];
    const engineering = missing
      .map((field) =>
        definitions.find(
          (definition) =>
            (field.field && text(definition.field) === field.field) ||
            text(definition.label) === field.label,
        ),
      )
      .find(Boolean);
    if (engineering) {
      return {
        kind: 'engineering',
        field: standardCheckFieldPath(text(engineering.field)),
        label: text(engineering.label),
      };
    }

    const basis = missing.find((field) =>
      /\/(?:standard_kind|conductor_class)$/u.test(field.field),
    );
    if (basis) return { kind: 'basis', ...basis, field: standardCheckFieldPath(basis.field) };

    if (row.basis === 'measurement') {
      return {
        kind: 'measurement',
        field: standardCheckFieldPath(missing[0].field || text(row.path) || text(row.id)),
        label: missing[0].label,
      };
    }

    if (Array.isArray(row.basis_missing_fields) && row.basis_missing_fields.length) {
      return {
        kind: 'route',
        module: 'requirements',
        tab: 'list',
        field: standardCheckFieldPath(missing[0].field),
        label: '查看依据输入',
      };
    }
  }

  const target = optionalRecord(row.target);
  const layer = text(target.role)
    ? target.scope === 'core'
      ? `${text(target.core_id)}/${text(target.role)}`
      : `common/${text(target.role)}`
    : '';
  if (layer && !missing.length) {
    return { kind: 'structure', layer, field: '', label: '定位结构层' };
  }

  const issue = issuePresentation(row, 'standard-check', cableId);
  if (missing.length && issue.module === 'structure') {
    return {
      kind: 'route',
      module: 'requirements',
      tab: 'list',
      field: standardCheckFieldPath(missing[0].field),
      label: '查看缺项依据',
    };
  }
  if (issue.module === 'standard-check' && issue.tab === 'parameters') {
    return {
      kind: 'route',
      module: 'requirements',
      tab: 'list',
      field: standardCheckFieldPath(issue.field),
      label: issue.action,
    };
  }
  if (issue.module && issue.tab) {
    return {
      kind: 'route',
      module: issue.module,
      tab: issue.tab,
      field: standardCheckFieldPath(issue.field),
      label: issue.action,
    };
  }
  return null;
}

export async function standardDefinition(wid: string, name: string, cableId: string, currentRun?: string) {
  const signal = AbortSignal.timeout(45000);
  try {
    const method = await methodForArtifact('x-cablesim.standard-check');
    const input_sources: Record<string, { kind: 'user'; reference: string; reviewed: boolean }> = {};
    if (currentRun) {
      const catalog = record(await responseData(api.GET('/api/design/type-workspaces/{wid}/requirements', { params: { path: { wid }, query: { run_id: currentRun } }, signal })), '要求批准目录');
      if (numeric(catalog.approved_count) && text(catalog.approved_digest)) input_sources.requirements = { kind: 'user', reviewed: true, reference: `人工批准要求集 ${text(catalog.approved_digest)}；审批记录 ${array(catalog.review_references, '批准引用').join('；')}` };
    }
    const workspace = record(await responseData(api.GET('/api/workspaces/{wid}', { params: { path: { wid } }, signal })), '型号输入');
    const response = await fetch(`/api/design/type-workspaces/${encodeURIComponent(wid)}/requirements/basis`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, signal, body: JSON.stringify({ request_id: crypto.randomUUID(), expected_revision: numeric(workspace.revision) }) });
    const value = await response.json();
    if (!response.ok) throw new ApiError(response.status, text(optionalRecord(value.detail).message) || text(value.detail) || '标准依据查询失败，请核对执行标准和型号条件后重试');
    const basis = record(value, '固定标准依据');
    return { title: name + ' · 产品标准核对', input_source: 'domain' as const, method, parameters: { cable_type_id: cableId, ...record(basis.parameters, '依据快照') }, input_sources };
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error('标准依据查询超过 45 秒，请重新查询；已有保存结果仍保留。');
    throw error;
  }
}

export function TypeStandardCheck() {
  const state = useTypeWorkspace(), evidence = useTypeResultEvidence(), inspector = useTypeInspector(), navigation = useTypeNavigation();
  const [filter, setFilter] = useState('all'), [selected, setSelected] = useState(''), [running, setRunning] = useState(false);
  let saved: ReturnType<typeof chooseEvidence> = null, rows: StandardRow[] = [], savedCounts: Partial<Record<StandardVerdictKey, number>> = {}, error = '';
  try {
    saved = chooseEvidence(evidence.data, 'cablesim.standard-check/1', navigation.location.run, navigation.location.revision);
    if (saved) {
      rows = artifactRows(saved.artifact).map(row => {
        if (!text(row.id) || !text(row.title) || !verdicts[text(row.verdict)]) throw new ApiError(502, '标准工件含未知判定或缺少要求身份');
        return { ...row, id: text(row.id) };
      });
      savedCounts = validateStandardCheckCounts(saved.artifact.counts, rows);
    }
  } catch (failure) { error = message(failure); }

  const cableId = state.document?.cable_types[0]?.id || '';
  const current = !!saved && currentEvidence(saved.run, state.workspace?.revision, state.inputDirty || !!state.methodDrafts['standard-check']);
  async function definition() {
    return standardDefinition(state.workspace!.id, state.document!.name, cableId, saved && current ? text(saved.run.id) : undefined);
  }
  function choose(row: StandardRow) {
    setSelected(row.id);
    const issue = issuePresentation(row, 'standard-check', cableId);
    const target = optionalRecord(row.target);
    const located = text(target.role) ? target.scope === 'core' ? `${text(target.core_id)}/${text(target.role)}` : `common/${text(target.role)}` : '';
    inspector.show(text(row.title), [
      { label: '要求与结果', items: [ { label: '要求', value: requirement(row), source: 'standard', sourceDetail: text(row.standard) + ' · ' + text(row.clause) }, { label: '实际值', value: text(row.rule_actual) || resultValue(row.actual, row), source: 'calculation', sourceDetail: methodLabel(saved!.run) }, { label: '余量', value: resultValue(row.margin, row), source: 'calculation' }, { label: '判定', value: verdicts[text(row.verdict)].label }, { label: '原因', value: issue.kind === 'history' ? issue.reason : displayText(text(row.reason)) || '—' } ] },
      { label: '依据', items: [ { label: '标准', value: text(row.standard) || '未提供' }, { label: '条款', value: text(row.clause) || '未提供' }, { label: '正文页码', value: numeric(row.printed_page) ?? (row.source_status === 'input-missing' ? '补齐字段后查询' : '本库暂未收录') }, { label: 'PDF 页码', value: numeric(row.pdf_page) ?? (row.source_status === 'input-missing' ? '补齐字段后查询' : '本库暂未收录') }, { label: '依据', value: issue.kind === 'history' ? issue.label : row.source_status === 'original-verified' ? '依据已核验' : row.source_status === 'input-missing' ? text(row.reason) : '本库暂未收录' }, { label: '输入来源', value: measurementSource(row.input_source) } ] },
      ...(located ? [{ label: '关联结构', items: [{ label: '对象', value: <Button variant="ghost" size="compact" onClick={() => navigation.navigate(typePath(state.workspace!.id, 'structure', 'table', navigation.location.theme) + '&layer=' + encodeURIComponent(located))}>定位结构层</Button> }] }] : []),
    ], <>{state.document && state.workspace && <StandardSection document={state.document} revision={state.workspace.revision} selectedLayer={current ? located : undefined} />}<ResultTrace items={[{ label: '完整实际值', value: row.actual == null ? '未提供' : String(row.actual) + ' ' + text(row.unit) }, { label: '完整余量', value: row.margin == null ? '未提供' : String(row.margin) + ' ' + text(row.unit) }]} /></>);
  }

  const bodyState = running || evidence.isPending ? 'loading' : error || evidence.error ? 'error' : !saved ? 'empty' : current ? 'success' : 'historical';
  const coreRows = state.document?.cable_types[0]?.cores || [];
  const extraCoreIds = collectExtraCoreIds(rows, coreRows);
  const groupFor = (row: StandardRow) => resolveStandardCheckGroup(row, coreRows, extraCoreIds);
  const standards = [...new Set(rows.map(row => text(row.standard)).filter(Boolean))];
  const [search, setSearch] = useState('');
  const needle = search.trim().toLocaleLowerCase();
  const groupedRows = groupStandardCheckRows(rows, coreRows, filter).map(group => {
    if (!needle) return group;
    const matches = group.rows.filter(row => [row.standard, row.clause, row.title, row.citation, row.reason, group.baseLabel].map(text).join(' ').toLocaleLowerCase().includes(needle));
    return { ...group, rows: matches, label: `${group.baseLabel} · ${matches.length} 项匹配` };
  }).filter(group => group.rows.length);

  const [measurementOpen, setMeasurementOpen] = useState(false);
  const [engineeringOpen, setEngineeringOpen] = useState(false);
  const totalRequirements = rows.length;
  const checkItems = rows.map(result => ({ result }));
  const entryDisabled = state.busy || state.readOnly || state.dirty;
  const canMeasure = !entryDisabled && measuredEntries(checkItems).length > 0;
  const canEngineering = !entryDisabled && hasEngineeringInputs(checkItems);
  const command = <CommandAction><TypeRunControl channel="standard-check" label="执行标准核对" definition={definition} onBusy={setRunning} /></CommandAction>;
  const savedVerdictEntries = (Object.entries(verdicts) as [StandardVerdictKey, (typeof verdicts)[string]][])
    .filter(([key]) => savedCounts[key] !== undefined);
  const verdictTotal = savedVerdictEntries.reduce((sum, [key]) => sum + (savedCounts[key] ?? 0), 0);
  let segmentStart = 0;
  return (
    <CardContent className="type-page wb-stack px-0" data-type-page="standard-check-results" data-type-layout="result" data-type-state={bodyState}>
      <CardHeader className="px-0"><CardTitle>标准核对</CardTitle>
        {standards.length > 0 && <CardDescription>{standards.join('、')}</CardDescription>}
      </CardHeader>
      <ItemActions className="flex-wrap">
        {saved && <SavedRunPicker schema="cablesim.standard-check/1" />}
                {command}
                {saved && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="compact" variant="outline">
                        <span>补录数据</span>
                        <Icon name="action/chevron-down" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        disabled={!canMeasure}
                        onSelect={() => setMeasurementOpen(true)}
                      >
                        录入实测值
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={!canEngineering}
                        onSelect={() => setEngineeringOpen(true)}
                      >
                        录入工程输入
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        onSelect={() => navigation.navigate(typePath(state.workspace!.id, 'requirements', 'list', navigation.location.theme))}
                      >
                        要求与批准记录
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
        <Button variant="link" size="compact" onClick={() => navigation.navigate(typePath(state.workspace!.id, 'electrical', 'results', navigation.location.theme))}>电气参数</Button>
      </ItemActions>
      {saved && !current && <StaleBanner description="输入或方法已变化，当前显示原运行的要求与判定。" />}
      {bodyState !== 'loading' && bodyState !== 'error' && saved && verdictTotal > 0 && (
        <svg className="wb-verdict-bar" viewBox={`0 0 ${verdictTotal} 1`} preserveAspectRatio="none" role="img"
          aria-label={savedVerdictEntries.map(([key, item]) => `${item.label} ${savedCounts[key]} 项`).join('，')}>
          {savedVerdictEntries.map(([key, item]) => {
            const count = savedCounts[key] ?? 0;
            const start = segmentStart;
            segmentStart += count;
            return <rect key={key} x={start} width={count} height={1} fill={item.color} />;
          })}
        </svg>
      )}
      {bodyState !== 'loading' && bodyState !== 'error' && saved && <ToggleGroup aria-label="标准核对判定统计" type="single" value={filter === 'all' ? '' : filter} onValueChange={value => setFilter(value ? value as StandardVerdictKey : 'all')}>
        {savedVerdictEntries.map(([key, item]) => <ToggleGroupItem key={key} value={key} aria-label={`按${item.label}筛选，共 ${savedCounts[key]} 项`}>{item.label} <Badge variant={item.variant}>{savedCounts[key]}</Badge></ToggleGroupItem>)}
      </ToggleGroup>}
        {saved && <Toolbar label="检索标准要求"><Input type="search" aria-label="检索标准条款" className="search-field" placeholder="标准号、条款、线芯或核对项" value={search} onChange={event => setSearch(event.target.value)} /></Toolbar>}
        {bodyState === 'loading' ? (
          <LoadingState title="正在读取或核对型号要求" />
        ) : bodyState === 'error' ? (
          <ErrorState title="标准核对不可用" description={error || message(evidence.error)} action={<Button onClick={() => void evidence.refetch()}>重新读取</Button>} />
        ) : !saved ? (
          <InlineEmpty title="尚无标准核对结果，使用命令栏执行核对。" />
        ) : needle && !groupedRows.length ? <InlineEmpty title="没有匹配的核对项" action={<Button size="compact" onClick={() => setSearch('')}>清除检索</Button>} /> : filter !== 'all' && !groupedRows.length ? (
          <InlineEmpty
            title={`当前没有“${verdicts[filter]?.label || filter}”项`}
            action={<Button size="compact" variant="outline" onClick={() => setFilter('all')}>显示全部（{totalRequirements} 项）</Button>}
          />
        ) : (
          <DataTable
            label="标准核对"
            selectedId={selected}
            onSelect={choose}
            rowLabel={row => `${groupFor(row).label} · ${stripScopePrefix(text(row.title), groupFor(row).label)} ${requirement(row)}`}
            groups={groupedRows}
            columns={[
              {
                id: 'title',
                label: '检验项目与条款',
                render: row => {
                  const group = groupFor(row);
                  const title = stripScopePrefix(text(row.title), group.label);
                  const citation = text(row.citation)?.replace(/（PDF.*$/, '') || [text(row.standard), text(row.clause)].filter(Boolean).join(' · ') || '本库暂未收录';
                  const missingInfo = extractStandardMissingField(row);
                  return (
                    <div className="type-requirement">
                      <strong title={title}>{title}</strong>
                      <Tooltip content={text(row.citation) || citation}>
                        <small tabIndex={0} title={text(row.citation) || citation}>{citation}</small>
                      </Tooltip>
                      {missingInfo && (
                        <Tooltip content={missingInfo.detailText}>
                          <small className="type-requirement-missing" tabIndex={0}>{missingInfo.shortText}</small>
                        </Tooltip>
                      )}
                    </div>
                  );
                },
              },
              {
                id: 'requirement',
                label: '标准要求',
                numeric: true,
                render: row => {
                  const limitText = requirement(row);
                  const savedFormula = text(row.limit_formula);
                  return savedFormula ? (
                    <div className="type-requirement">
                      <span>{limitText}</span>
                      <small>{savedFormula}</small>
                    </div>
                  ) : (
                    limitText
                  );
                },
              },
              {
                id: 'actual',
                label: '实际值与来源',
                numeric: true,
                render: row => {
                  const hasActual = row.actual !== null && row.actual !== undefined || Boolean(text(row.rule_actual));
                  const actualText = hasActual
                    ? text(row.rule_actual) || resultValue(row.actual, row)
                    : '—';
                  const basisTag = basisLabels[text(row.basis)];
                  return (
                    <span className="type-standard-actual-cell">
                      <span>{actualText}</span>
                      {basisTag && actualText !== '—' && <Badge variant="outline">{basisTag}</Badge>}
                    </span>
                  );
                },
              },
              {
                id: 'margin',
                label: '余量',
                numeric: true,
                render: row => resultValue(row.margin, row),
              },
              {
                id: 'verdict',
                label: '判定',
                render: row => <Badge variant={verdicts[text(row.verdict)].variant}><span className="status-dot" />{verdicts[text(row.verdict)].label}</Badge>,
              },
              {
                id: 'action',
                label: '处理',
                render: row => {
                  const action = standardCheckAction(row, cableId);
                  if (!action) return <span className="muted">—</span>;
                  if (action.kind === 'engineering') {
                    return <EngineeringInputEntry checks={[{ result: row }]} label="录入工程输入" focusField={action.field} />;
                  }
                  if (action.kind === 'measurement') {
                    return <MeasurementEntry checks={[{ result: row }]} label="录入实测值" focusField={action.field} />;
                  }
                  if (action.kind === 'basis') {
                    return <BasisInputRepair field={action} focusOnOpen onResolved={() => {}} />;
                  }
                  if (action.kind === 'structure') {
                    return (
                      <Button
                        variant="ghost"
                        size="compact"
                        className="type-standard-locate"
                        onClick={event => {
                          event.stopPropagation();
                          navigation.navigate(typePath(state.workspace!.id, 'structure', 'table', navigation.location.theme) + '&layer=' + encodeURIComponent(action.layer));
                        }}
                      >
                        {action.label}
                      </Button>
                    );
                  }
                  return (
                    <Button
                      variant="ghost"
                      size="compact"
                      className="type-standard-locate"
                      onClick={event => {
                        event.stopPropagation();
                        navigation.navigate(
                          typePath(state.workspace!.id, action.module, action.tab, navigation.location.theme)
                            + (action.field ? '&field=' + encodeURIComponent(action.field) : ''),
                        );
                      }}
                    >
                      {action.label}
                    </Button>
                  );
                },
              },
            ]}
          />
        )}

      {saved && (
        <>
          <MeasurementEntry checks={checkItems} open={measurementOpen} onOpenChange={setMeasurementOpen} hideTrigger />
          <EngineeringInputEntry checks={checkItems} open={engineeringOpen} onOpenChange={setEngineeringOpen} hideTrigger />
        </>
      )}
    </CardContent>
  );
}
