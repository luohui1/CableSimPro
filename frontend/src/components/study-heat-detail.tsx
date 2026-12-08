import { useState } from 'react';
import { optionalRecord, numeric, text } from '@/api/client';
import { EmptyState } from './states';
import { Alert, AlertDescription } from './ui/alert';
import { Badge } from './ui/badge';
import { Progress } from './ui/progress';
import { Select } from './ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';
import { displayName } from '@/lib/display-names';
import { readableEvidence } from './study-workbench-config';
import { StudyDetailGroup } from './study-detail-group';
import { StudyMaterialBasis } from './study-material-basis';
import { StudyCorrection } from './study-correction';
import { IecAmpacityFormula } from './iec-ampacity-formula';
import { savedCaseLabel, savedEntityLabel } from './study-run-label';

type Row = Record<string, unknown>;
const K = 273.15;
const TRACE = 'x-cablesim.iec60287-trace';

/** 从一次运行的某个工况里读出“运行工况”（或单回路额定工况）下的逐电缆物理量。只读插件已给出的值，缺失就显示“—”。 */
function operating(caseRow: Row) {
  const results = (Array.isArray(caseRow.results) ? caseRow.results : []).map(optionalRecord);
  const hasOperating = results.some(r => text(r.case) === 'operating' && text(r.status) === 'available');
  const values = new Map<string, number>();
  for (const r of results) {
    const c = text(r.case);
    if (hasOperating ? c !== 'operating' : c !== '' && c !== 'operating') continue;
    if (text(r.status) === 'unavailable') continue;
    const v = numeric(r.value);
    if (v !== null) values.set(`${text(r.key)}|${text(r.entity)}`, v);
  }
  return values;
}

const fmt = (v: number | undefined, digits = 1) => (v === undefined ? '—' : v.toFixed(digits));

/**
 * 结果详情：损耗构成、IEC 60287 热路、回路间互热温升、计算口径。
 * 全部数值来自插件运行轨迹（x-cablesim.iec60287-trace）与结果；不在前端重算。
 */
export function StudyHeatDetail({ run, cases, initialCase, onCaseChange }: { run?: Row; cases: { id: string; label: string }[]; initialCase?: string; onCaseChange?: (caseId: string) => void }) {
  const output = optionalRecord(run?.output);
  const runCases = (Array.isArray(output.cases) ? output.cases : []).map(optionalRecord);
  const options = cases.length ? cases : runCases.map(c => ({ id: text(c.case_id), label: savedCaseLabel(run || {}, text(c.case_id)) }));
  const [caseId, setCaseId] = useState(initialCase || options[0]?.id || '');
  const [cable, setCable] = useState('');
  const current = runCases.find(c => text(c.case_id) === caseId);
  if (!run) return <EmptyState title="尚无运行" description="运行后显示损耗、热阻与互热。" />;
  const correction=optionalRecord(current?.artifacts)['x-cablesim.gb50217-correction'];
  if (correction) return <StudyCorrection artifact={optionalRecord(correction)} historical={run.freshness!=='current'} part="details" />;
  const trace = optionalRecord(optionalRecord(current?.artifacts)[TRACE]);
  if (!current || !Object.keys(trace).length) return <EmptyState title="此工况没有计算轨迹" description="所用方法未输出 IEC 60287 计算轨迹，无法展示热阻详情。" />;

  const values = operating(current);
  const cables = [...new Set([...values.keys()].filter(k => k.startsWith('conductor_temperature|')).map(k => k.split('|')[1]))];
  const hottest = cables.reduce((best, id) => ((values.get(`conductor_temperature|${id}`) ?? -Infinity) > (values.get(`conductor_temperature|${best}`) ?? -Infinity) ? id : best), cables[0]);
  const focus = cable && cables.includes(cable) ? cable : hottest;
  const v = (key: string) => values.get(`${key}|${focus}`);
  const losses = [
    ['导体', v('losses.conductor')], ['金属屏蔽', v('losses.sheath')], ['铠装', v('x-cablesim.iec60287.losses.armour')], ['介质', v('losses.dielectric')],
  ] as const;
  const total = v('losses.total');
  const ladder = [
    ['T1 绝缘', v('thermal_resistance.insulation')], ['T2 内衬', v('x-cablesim.iec60287.thermal_resistance.bedding')], ['T3 外护套', v('thermal_resistance.oversheath')],
    ['T4′ 管内空气', v('x-cablesim.iec60287.thermal_resistance.duct_air')], ['T4″ 管壁', v('x-cablesim.iec60287.thermal_resistance.duct_wall')], ['T4‴ 外部', v('thermal_resistance.external')],
  ] as const;
  const heat = new Map<string, number>();
  for (const item of Array.isArray(trace.heat_contributions) ? trace.heat_contributions : []) {
    const h = optionalRecord(item);
    const rise = numeric(h.temperature_rise_k);
    if (rise !== null) heat.set(`${text(h.source)}|${text(h.target)}`, rise);
  }
  const evidence = optionalRecord(current.evidence);
  const sources = (Array.isArray(trace.sources) ? trace.sources : []).map(text).filter(Boolean).map(readableEvidence);
  const name = (id?: string) => id ? savedEntityLabel(run, caseId, id) : '保存工况';

  return <div className="heat-detail">
    <div className="heat-detail-bar">
      {options.length > 1 && <Select label="候选" value={caseId} options={options.map(o => ({ value: o.id, label: o.label, group: '候选工况' }))} onChange={value => { setCaseId(value); setCable(''); onCaseChange?.(value); }} />}
      {cables.length > 1 && <Select label="电缆" value={focus} options={cables.map(id => ({ value: id, label: name(id) + (id === hottest ? '（最热）' : ''), group: '电缆对象' }))} onChange={setCable} />}
    </div>
    {!cables.length && <Alert role="status"><AlertDescription>{text(optionalRecord(optionalRecord(trace.operating).error).message) || '该保存工况未取得运行温度；材料常数与依据仍可查看。'}</AlertDescription></Alert>}
    <header className="heat-detail-head">
      <div>
        <span className="muted">{name(focus)} · 运行负荷 {fmt(v('x-cablesim.iec60287.current'))} A</span>
        <h2>导体 {fmt(v('conductor_temperature') === undefined ? undefined : v('conductor_temperature')! - K)} °C</h2>
      </div>
      <dl className="heat-detail-temps">
        <div><dt>护套</dt><dd>{fmt(v('sheath_temperature') === undefined ? undefined : v('sheath_temperature')! - K)} °C</dd></div>
        <div><dt>表面</dt><dd>{fmt(v('surface_temperature') === undefined ? undefined : v('surface_temperature')! - K)} °C</dd></div>
        <div><dt>总损耗</dt><dd>{fmt(total, 2)} W/m</dd></div>
        <div><dt>互热温升</dt><dd>{fmt(v('x-cablesim.iec60287.temperature_rise.mutual'))} K</dd></div>
      </dl>
    </header>

    <IecAmpacityFormula caseRow={current} />

    <StudyDetailGroup id="heat:losses" title="损耗构成"><section className="heat-section" aria-label="损耗构成">
      <h3>损耗构成</h3>
      {losses.map(([label, value]) => <div key={label} className="loss-row">
        <span>{label}</span><Progress className="loss-bar" value={total && value ? Math.min(100, Math.round((value / total) * 100)) : 0} aria-label={label} /><span className="numeric">{fmt(value, 2)} W/m</span>
      </div>)}
    </section></StudyDetailGroup>

    <StudyDetailGroup id="heat:ladder" title="热阻 · K·m/W"><section className="heat-section" aria-label="热阻">
      <h3>热阻 <Badge variant="outline">K·m/W</Badge></h3>
      <ol className="thermal-ladder">
        <li className="ladder-end is-hot">导体<b>{fmt(v('conductor_temperature') === undefined ? undefined : v('conductor_temperature')! - K)} °C</b></li>
        {ladder.map(([label, value]) => value === undefined || value === 0 ? null : <li key={label}><b className="numeric">{value.toFixed(3)}</b><span>{label}</span></li>)}
        <li className="ladder-end">环境<b>互热 {fmt(v('x-cablesim.iec60287.temperature_rise.mutual'))} K</b></li>
      </ol>
    </section></StudyDetailGroup>

    {cables.length > 1 && <StudyDetailGroup id="heat:mutual" title="回路间互热温升 · K"><section className="heat-section" aria-label="回路间互热温升">
      <h3>回路间互热温升 <Badge variant="outline">热源 → 受热，K</Badge></h3>
      <Table className="data-table heat-matrix">
        <TableHeader><TableRow><TableHead>热源</TableHead>{cables.map(t => <TableHead key={t} className="numeric">{name(t)}</TableHead>)}</TableRow></TableHeader>
        <TableBody>{cables.map(s => <TableRow key={s}><TableHead scope="row">{name(s)}</TableHead>{cables.map(t => <TableCell key={t} className={`numeric${s === t ? ' is-self' : ''}`}>{fmt(heat.get(`${s}|${t}`))}</TableCell>)}</TableRow>)}</TableBody>
      </Table>
    </section></StudyDetailGroup>}

    <StudyMaterialBasis caseRow={current} />
    <StudyDetailGroup id="heat:basis" title="计算口径与来源"><section className="heat-section heat-basis" aria-label="计算口径">
      <h3>计算口径</h3>
      <dl>
        <div><dt>迭代</dt><dd>{numeric(evidence.iterations) ?? '—'} 次</dd></div>
        <div><dt>热平衡残差</dt><dd>{numeric(evidence.residual_k) === null ? '—' : numeric(evidence.residual_k)! < 0.001 ? '< 0.001' : numeric(evidence.residual_k)!.toFixed(3)} K</dd></div>
        <div><dt>交流电阻</dt><dd>{v('ac_resistance') === undefined ? '—' : (v('ac_resistance')! * 1e3).toFixed(4)} Ω/km</dd></div>
        <div><dt>方法</dt><dd>{displayName(text(output.plugin_id))} {text(output.plugin_version)}</dd></div>
      </dl>
      {!!sources.length && <ul className="heat-sources">{sources.map(s => <li key={s}>{s}</li>)}</ul>}
    </section></StudyDetailGroup>
  </div>;
}
