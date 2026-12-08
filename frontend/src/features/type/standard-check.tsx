import { useState } from 'react';
import { CommandAction } from './command-slot';
import { api, ApiError, array, message, numeric, optionalRecord, record, responseData, text } from '@/api/client';
import { DataTable } from '@/components/data-table';
import { FilterPillGroup } from '@/components/filter-pill-group';
import { StageHeader } from '@/components/stage-header';
import { InlineEmpty, ErrorState, LoadingState, StaleBanner } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { FieldDescription } from '@/components/ui/field';
import { Progress } from '@/components/ui/progress';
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
import { MeasurementEntry, measurementSource } from './measurements';
import { EngineeringInputEntry } from './engineering-inputs';

const verdicts: Record<string, { variant: 'success' | 'destructive' | 'warning' | 'outline'; label: string }> = {
  passed: { variant: 'success', label: '满足' },
  failed: { variant: 'destructive', label: '不满足' },
  missing: { variant: 'warning', label: '待补数据' },
  uncovered: { variant: 'outline', label: '未覆盖' },
};
type StandardRow = Record<string, unknown> & { id: string };
function resultCounts(rows: StandardRow[]) {
  return Object.fromEntries(Object.keys(verdicts).map(key => [key, rows.filter(row => row.verdict === key).length]));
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

/**
 * 仅从标准核对工件已保存的缺项声明（basis_missing_fields / engineering_inputs /
 * missing_input_fields / missing_parameters / issuePresentation）提取“缺：字段名”，不推断未声明字段。
 */
export function extractStandardMissingField(
  row: Record<string, unknown>,
  cableId: string,
): { shortText: string; detailText: string } | null {
  if (row.verdict !== 'missing' && row.source_status !== 'input-missing') return null;

  const basisFields = Array.isArray(row.basis_missing_fields)
    ? row.basis_missing_fields.map(item => text(optionalRecord(item).label)).filter(Boolean)
    : [];
  if (basisFields.length > 0) {
    const joined = basisFields.join('、');
    return { shortText: `缺：${joined}`, detailText: `待补齐标准依据字段：${joined}` };
  }

  const engFields = Array.isArray(row.engineering_inputs)
    ? row.engineering_inputs.map(item => text(optionalRecord(item).label)).filter(Boolean)
    : [];
  if (engFields.length > 0) {
    const joined = engFields.join('、');
    return { shortText: `缺：${joined}`, detailText: text(row.reason) ? displayText(text(row.reason)) : `待录入工程输入：${joined}` };
  }

  const missingInputs = Array.isArray(row.missing_input_fields)
    ? row.missing_input_fields
        .map(item => (typeof item === 'string' ? displayName(item.split('/').pop() || item, item) : text(optionalRecord(item).label)))
        .filter(Boolean)
    : [];
  if (missingInputs.length > 0) {
    const joined = missingInputs.join('、');
    return { shortText: `缺：${joined}`, detailText: text(row.reason) ? displayText(text(row.reason)) : `待补齐输入字段：${joined}` };
  }

  const issue = issuePresentation(row, 'standard-check', cableId);
  const cleaned = issue.reason
    .replace(/^(?:缺字段|缺少|未提供|待补齐?|请填写)[：:\s]*/u, '')
    .split(/[；。]/u)[0]
    .trim();
  if (cleaned) {
    const concise = cleaned.length > 18 ? `${cleaned.slice(0, 18)}…` : cleaned;
    return { shortText: `缺：${concise}`, detailText: issue.reason };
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
  let saved: ReturnType<typeof chooseEvidence> = null, rows: StandardRow[] = [], error = '';
  try {
    saved = chooseEvidence(evidence.data, 'cablesim.standard-check/1', navigation.location.run, navigation.location.revision);
    if (saved) {
      rows = artifactRows(saved.artifact).map(row => {
        if (!text(row.id) || !text(row.title) || !verdicts[text(row.verdict)]) throw new ApiError(502, '标准工件含未知判定或缺少要求身份');
        return { ...row, id: text(row.id) };
      });
      const counts = record(saved.artifact.counts, '要求统计');
      const actual = resultCounts(rows);
      if (Object.entries(counts).some(([key, value]) => !(key in actual) || numeric(value) !== actual[key])) throw new ApiError(502, '要求统计与保存的逐行判定不一致，未给出合规结论');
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
    ], <ResultTrace items={[{ label: '完整实际值', value: row.actual == null ? '未提供' : String(row.actual) + ' ' + text(row.unit) }, { label: '完整余量', value: row.margin == null ? '未提供' : String(row.margin) + ' ' + text(row.unit) }]} />);
  }

  const counts = resultCounts(rows);
  const bodyState = running || evidence.isPending ? 'loading' : error || evidence.error ? 'error' : !saved ? 'empty' : current ? 'success' : 'historical';
  const coreRows = state.document?.cable_types[0]?.cores || [];
  const groupFor = (row: StandardRow) => {
    const target = optionalRecord(row.target), coreIndex = coreRows.findIndex(core => core.id === text(target.core_id));
    return coreIndex >= 0 ? { id: `core-${coreIndex + 1}`, label: `芯 ${coreIndex + 1}`, order: coreIndex } : { id: 'common', label: '公共', order: 3 };
  };
  const standards = [...new Set(rows.map(row => text(row.standard)).filter(Boolean))];
  const groupedRows = ['core-1', 'core-2', 'core-3', 'common'].map((id, order) => {
    const sourceRows = rows.filter(row => groupFor(row).id === id && (filter === 'all' || row.verdict === filter))
      .sort((left, right) => (verdictPriority[text(left.verdict)] ?? 9) - (verdictPriority[text(right.verdict)] ?? 9));
    if (!sourceRows.length) return null;
    const label = id === 'common' ? '公共' : `芯 ${order + 1}`;
    const groupCounts = resultCounts(sourceRows);
    const verdictSummary = Object.entries(verdicts).filter(([key]) => (numeric(groupCounts[key]) ?? 0) > 0)
      .map(([key, item]) => `${item.label} ${groupCounts[key]}`).join(' · ');
    return { id, label: `${label} · ${verdictSummary}`, rows: sourceRows };
  }).filter((group): group is NonNullable<typeof group> => group !== null);

  const totalRequirements = rows.length, passedCount = numeric(counts.passed) || 0;
  const missingCount = numeric(counts.missing) || 0;
  const command = <CommandAction><TypeRunControl channel="standard-check" label="执行标准核对" definition={definition} onBusy={setRunning} /></CommandAction>;

  return (
    <div className="type-page" data-type-page="standard-check-results" data-type-state={bodyState}>
      <StageHeader
        className="type-stage-header"
        step="步骤 3 / 8 · 要求"
        title="标准核对"
        description={standards.length ? `按已声明标准（${standards.join('、')}）逐条比对本型号结构尺寸、实测记录与工程输入。` : '逐条比对本型号结构尺寸、实测记录与工程输入，判定来自已保存标准核对工件。'}
        picker={saved ? <SavedRunPicker schema="cablesim.standard-check/1" /> : undefined}
        actions={
          <>
            {saved && (
              <Button size="compact" variant="outline" onClick={() => navigation.navigate(typePath(state.workspace!.id, 'requirements', 'list', navigation.location.theme))}>
                要求与批准记录
              </Button>
            )}
            {command}
          </>
        }
        nextStep={{ label: '下一步：电气参数', onClick: () => navigation.navigate(typePath(state.workspace!.id, 'electrical', 'results', navigation.location.theme)) }}
      />
      {bodyState === 'loading' ? (
        <LoadingState title="正在读取或核对型号要求" />
      ) : bodyState === 'error' ? (
        <ErrorState title="标准核对不可用" description={error || message(evidence.error)} action={<Button onClick={() => void evidence.refetch()}>重新读取</Button>} />
      ) : !saved ? (
        <InlineEmpty title="尚无标准核对结果，使用命令栏执行核对。" />
      ) : (
        <>
          {!current && <StaleBanner description="输入或方法已变化；保留原要求与判定，人工批准保持关闭。" />}
          <Card className="type-standard-check-card">
            <CardContent className="type-standard-check-content">
              <section className="type-check-summary" aria-label="核对摘要">
                <div className="type-check-summary-copy">
                  <strong>按已声明标准逐条比对本型号结构尺寸与电气参数</strong>
                  <FieldDescription>
                    {missingCount > 0
                      ? `补齐 ${missingCount} 项实测/工程输入后重新执行核对。`
                      : (numeric(counts.uncovered) ?? 0) > 0
                        ? '完善未覆盖项的依据或适用范围后重新执行核对。'
                        : '判定来自所选保存运行的标准工件。'}
                  </FieldDescription>
                  <div className="type-check-summary-actions">
                    <MeasurementEntry checks={rows.map(result => ({ result }))} />
                    <EngineeringInputEntry checks={rows.map(result => ({ result }))} />
                  </div>
                </div>
                <div className="type-check-summary-status">
                  <div className="type-check-progress">
                    <span>{passedCount} / {totalRequirements} 项满足</span>
                    <Progress value={totalRequirements ? (passedCount / totalRequirements) * 100 : 0} aria-label="满足要求比例" />
                  </div>
                  <FilterPillGroup
                    label="按判定筛选"
                    value={filter}
                    onValueChange={setFilter}
                    items={[
                      { value: 'all', label: '全部', count: totalRequirements },
                      ...Object.entries(verdicts).map(([key, item]) => ({
                        value: key,
                        label: item.label,
                        count: counts[key] ?? 0,
                        badgeVariant: item.variant,
                      })),
                    ]}
                  />
                </div>
              </section>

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
                      return (
                        <div className="type-requirement">
                          <strong title={title}>{title}</strong>
                          <Tooltip content={text(row.citation) || citation}>
                            <small tabIndex={0} title={text(row.citation) || citation}>{citation}</small>
                          </Tooltip>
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
                      const missingInfo = !hasActual ? extractStandardMissingField(row, cableId) : null;
                      if (missingInfo) {
                        return (
                          <Tooltip content={missingInfo.detailText}>
                            <Badge variant="warning" tabIndex={0}>{missingInfo.shortText}</Badge>
                          </Tooltip>
                        );
                      }
                      const actualText = text(row.rule_actual) || resultValue(row.actual, row);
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
                    render: row => <Badge variant={verdicts[text(row.verdict)].variant}>{verdicts[text(row.verdict)].label}</Badge>,
                  },
                  {
                    id: 'action',
                    label: '处理',
                    render: row => {
                      const target = optionalRecord(row.target);
                      const located = text(target.role)
                        ? target.scope === 'core'
                          ? `${text(target.core_id)}/${text(target.role)}`
                          : `common/${text(target.role)}`
                        : '';
                      if (located) {
                        return (
                          <Button
                            variant="ghost"
                            size="compact"
                            className="type-standard-locate"
                            onClick={event => {
                              event.stopPropagation();
                              navigation.navigate(typePath(state.workspace!.id, 'structure', 'table', navigation.location.theme) + '&layer=' + encodeURIComponent(located));
                            }}
                          >
                            定位结构层
                          </Button>
                        );
                      }
                      if (row.verdict !== 'passed') {
                        const issue = issuePresentation(row, 'standard-check', cableId);
                        return (
                          <Button
                            variant="ghost"
                            size="compact"
                            className="type-standard-locate"
                            onClick={event => {
                              event.stopPropagation();
                              navigation.navigate(
                                typePath(state.workspace!.id, issue.module, issue.tab, navigation.location.theme)
                                  + (issue.field ? '&field=' + encodeURIComponent(issue.field) : ''),
                              );
                            }}
                          >
                            {issue.action}
                          </Button>
                        );
                      }
                      return <span className="muted">—</span>;
                    },
                  },
                ]}
              />
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
