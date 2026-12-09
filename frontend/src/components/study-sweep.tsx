import { Suspense, useId, useMemo, useState } from "react";
import { useStudy } from "./study-provider";
import {
  moduleConfiguration,
  withConfiguration,
  configurationOnly,
} from "@/lib/study-config";
import { optionalRecord, numeric, text, message } from "@/api/client";
import { engineeringQuantity } from "@/lib/format";
import { displayName, displayText, displayUnit } from "@/lib/display-names";
import { sweepSummary, sweepSummarySourceLabel } from "@/lib/sweep-summary";
import { savedDomain, entityLabel } from "@/lib/domain-fields";
import type { DomainDocument } from "@/lib/domain-fields";
import { domainInputChoices } from "@/lib/domain-input-choices";
import { sweepView } from "@/lib/sweep-view";
import { EngineeringGrid } from "./engineering-grid";
import { seriesChart } from '@/lib/heavy-components';
const SeriesChart = seriesChart.Component;
import { EngineeringValue } from "./engineering-value";
import { Toolbar } from "./toolbar";
import { EmptyState, LoadingState } from "./states";
import { StudyErrorState as ErrorState } from './study-error-state';
import { StatusMark } from "./status-mark";
import { Alert, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "./ui/field";
import { Input } from "./ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { NumberField } from "./ui/number-field";
import { StudyMethodForm } from "./study-method-form";
import { downloadCsv } from "@/lib/download";
import type { InputSelection } from "./study-inputs";
import './study-sweep.css';
type ScanForm = {
  path: string;
  minimum: string;
  maximum: string;
  step: string;
  source: string;
};
function readableSource(value:unknown){
  const reference=text(value);
  if(reference.startsWith('扫描设置：'))try{return text(optionalRecord(JSON.parse(reference.slice(5))).source);}catch{/* 保留原有人工来源。 */}
  return reference;
}
export function StudySweep({
  run,
  tab,
  readOnly,
  onSelect,
}: {
  run?: Record<string, unknown>;
  tab: string;
  readOnly: boolean;
  onSelect: (selection: InputSelection) => void;
}) {
  const context = useStudy(),
    definition = context.draft?.definition || context.study.definition;
  const configuration = moduleConfiguration(definition, "sweep"),
    base =
      configuration ||
      moduleConfiguration(definition, "ampacity") ||
      definition;
  const candidates = domainInputChoices(
    base.input_source === "domain"
      ? context.domain
      : optionalRecord(base.method_input).schema_version === "cablesim.domain/1"
        ? (base.method_input as DomainDocument)
        : undefined,
  );
  const [error, setError] = useState(""),
    [selectedQuantity, setSelectedQuantity] = useState("");
  const [overlayMetric, setOverlayMetric] = useState('');
  const saved =
    configuration?.input_sources?.["/driver/samples"]?.reference || "";
  let metadata: Partial<ScanForm> = {};
  if (saved.startsWith("扫描设置："))
    try {
      metadata = JSON.parse(saved.slice(5));
    } catch {
      /* older snapshot retains its explicit samples */
    }
  // 早期研究只保存实际采样点：按保存值回填，不从空表单猜范围。
  const samples=configuration?.driver?.samples || [];
  if(!metadata.path && samples.length){
    const paths=Object.keys(samples[0].changes || {});
    if(paths.length===1){
      const path=paths[0],values=samples.map(sample=>Number(sample.changes?.[path]));
      const step=values[1]-values[0];
      if(values.every(Number.isFinite))metadata={path,minimum:String(values[0]),maximum:String(values.at(-1)),
        step:values.length>1&&values.every((value,index)=>!index || Math.abs(value-values[index-1]-step)<1e-9)?String(Number(step.toPrecision(12))):'',source:saved || '沿用已保存研究的采样点'};
    }
  }
  const form = (context.moduleInputs.sweep?.value || {
    path: metadata.path || candidates[0]?.value || "",
    minimum: metadata.minimum || "",
    maximum: metadata.maximum || "",
    step: metadata.step || "",
    source: metadata.source || "",
  }) as ScanForm;
  const chosen = candidates.find((value) => value.value === form.path);
  const variableId = useId();
  const scanVariableLabel = (candidate: (typeof candidates)[number]) => displayText(
    candidate.label + " / " + engineeringQuantity("parameter", 0, candidate.unit).unit,
  );
  function edit(key: keyof ScanForm, value: string) {
    context.editModuleInput("sweep", { ...form, [key]: value });
    setError("");
  }
  const parsed = useMemo(() => {
    try {
      const view = run ? sweepView(run, selectedQuantity) : undefined;
      const matched = view?.metrics.find(item => item.value === overlayMetric && item.value !== view.metric?.value
        && item.unit === view.metric?.unit && item.key === view.metric?.key);
      return { view, overlay: run && matched ? sweepView(run, matched.value) : undefined, error: undefined };
    } catch (error) {
      return { view: undefined, error };
    }
  }, [run, selectedQuantity, overlayMetric]);
  function apply() {
    try {
      if (!chosen) throw Error("请选择当前输入中真实存在的变量。");
      const pending = context.moduleInputs.sweep;
      if (
        pending &&
        (pending.revision !== numeric(context.workspace.revision) ||
          pending.studyRevision !== context.study.revision)
      )
        throw Error(
          "扫描草稿基准已变化；请保留当前范围，核对新输入后重新配置。",
        );
      const minimum = Number(form.minimum),
        maximum = Number(form.maximum),
        step = Number(form.step);
      if (
        ![form.minimum, form.maximum, form.step].every((value) =>
          value.trim(),
        ) ||
        ![minimum, maximum, step].every(Number.isFinite) ||
        minimum < 0 ||
        maximum <= minimum ||
        step <= 0
      )
        throw Error("请填写非负下限、较大的上限和正步长，单位见字段。");
      if (!form.source.trim()) throw Error("请填写扫描范围的出处。");
      const count = Math.floor((maximum - minimum) / step + 1e-9) + 1;
      if (count > 100 || count < 2)
        throw Error("扫描须有 2–100 个明确采样点；请调整步长。");
      const {
        modules: _modules,
        expected_revision: _revision,
        ...source
      } = definition as typeof definition & { expected_revision?: number };
      void _modules;
      void _revision;
      const baseline = configurationOnly({ ...source, ...base });
      const next = {
        ...baseline,
        title: chosen.label + "敏感性",
        driver: {
          ...base.driver,
          kind: "sweep" as const,
          cases: [],
          selected_case_ids: null,
          candidate_ids: [],
          samples: Array.from({ length: count }, (_, index) => {
            const value = Number((minimum + index * step).toPrecision(12));
            return {
              label: value + " " + chosen.unit,
              changes: { [chosen.value]: value },
            };
          }),
        },
        crosschecks: [],
        candidate_completions: {},
        verification: null,
        input_sources: {
          ...base.input_sources,
          "/driver/samples": {
            kind: "user" as const,
            reference: "扫描设置：" + JSON.stringify(form),
            reviewed: false,
          },
        },
      };
      context.editDefinition(
        withConfiguration(
          { ...definition, modules: { ...definition.modules, sweep: next } },
          "sweep",
          next,
        ),
      );
      context.editModuleInput("sweep", undefined);
      setError("");
    } catch (error) {
      setError(message(error));
      document
        .querySelector<HTMLInputElement>(
          '[data-field-path="scan-minimum"] input',
        )
        ?.focus();
    }
  }
  if (tab === "settings")
    return (
      <div
        className="input-module study-sweep-settings"
        data-module-state={
          error
            ? "error"
            : readOnly
              ? "historical"
              : configuration
                ? "success"
                : "empty"
        }
      >
        {readOnly ? (
          <StudyMethodForm
            module="sweep"
            historical
            definition={
              (optionalRecord(run?.snapshot)
                .study_definition as typeof definition) ||
              (optionalRecord(run?.snapshot).definition as typeof definition)
            }
          />
        ) : (
          <>
            <Toolbar>
              <h2>扫描设置</h2>
              {context.moduleInputs.sweep && (
                <StatusMark kind="draft" label="范围待确认" />
              )}
            </Toolbar>
            {!candidates.length ? (
              <EmptyState
                title="当前输入没有已接入的扫描变量"
                description="可保存原方法参数；独立仿真问题的采样请使用批量参数空间。"
              />
            ) : (
              <>
                <div className="select-field study-sweep-variable">
                  <label htmlFor={variableId}>扫描变量</label>
                  <Select value={form.path} onValueChange={(value) => {
                    if (candidates.some(candidate => candidate.value === value)) edit("path", value);
                  }}>
                    <SelectTrigger id={variableId} aria-describedby={`${variableId}-name`} aria-invalid={!!form.path && !chosen}>
                      <SelectValue placeholder="请选择">
                        {chosen ? displayText(chosen.label.split(" · ").at(-1) || chosen.label) : form.path ? "需重新选择" : undefined}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent className="study-sweep-variable-options">
                      {candidates.map(candidate => <SelectItem key={candidate.value} value={candidate.value}>{scanVariableLabel(candidate)}</SelectItem>)}
                    </SelectContent>
                  </Select>
                  {form.path && !chosen ? (
                    <FieldError id={`${variableId}-name`} className="study-sweep-variable-name field-error">
                      已保存的扫描变量不在当前输入中，请核对后重新选择。
                    </FieldError>
                  ) : (
                    <FieldDescription id={`${variableId}-name`} className="study-sweep-variable-name">
                      {chosen ? scanVariableLabel(chosen) : "请选择当前输入中真实存在的扫描变量。"}
                    </FieldDescription>
                  )}
                </div>
                <div className="input-form-grid">
                  {(["minimum", "maximum", "step"] as const).map((key) => (
                    <NumberField
                      key={key}
                      path={"scan-" + key}
                      label={
                        { minimum: "起点", maximum: "终点", step: "步长" }[key]
                      }
                      value={form[key].trim() ? Number(form[key]) : null}
                      unit={
                        engineeringQuantity("parameter", 0, chosen?.unit || "")
                          .unit
                      }
                      required
                      min={key === "step" ? 0 : undefined}
                      minExclusive={key === "step"}
                      precision={3}
                      draftText={
                        context.moduleInputs.sweep ? form[key] : undefined
                      }
                      onDraftChange={(value) => {
                        if (value !== undefined) edit(key, value);
                      }}
                      onCommit={(value) =>
                        edit(key, value === null ? "" : String(value))
                      }
                    />
                  ))}
                </div>
                <Field>
                  <FieldLabel htmlFor="sweep-range-source">范围出处</FieldLabel>
                  <Input
                    id="sweep-range-source"
                    value={form.source}
                    onChange={(event) => edit("source", event.target.value)}
                    placeholder="试验计划、算例或参数来源"
                  />
                </Field>
                {error && (
                  <ErrorState title="扫描设置未保存" description={error} />
                )}
                <div className="demo-row">
                  <Button size="compact" onClick={apply}>应用扫描设置</Button>
                  {context.moduleInputs.sweep && (
                    <Button
                      size="compact"
                      variant="ghost"
                      onClick={() =>
                        context.editModuleInput("sweep", undefined)
                      }
                    >
                      取消本次范围
                    </Button>
                  )}
                </div>
                <FieldDescription>{form.minimum.trim() && form.maximum.trim() && Number(form.step)>0 ? `共 ${Math.floor((Number(form.maximum)-Number(form.minimum))/Number(form.step)+1e-9)+1} 个采样点；应用后保存并运行。` : samples.length ? `已保存 ${samples.length} 个采样点；填写范围后可替换。` : '填写范围与步长，应用后保存并运行。'}</FieldDescription>
              </>
            )}
            {configuration && (
              <StudyMethodForm module="sweep" historical={false} />
            )}
          </>
        )}
      </div>
    );
  if (parsed.error)
    return (
      <ErrorState title="扫描结果不可用" description={message(parsed.error)} />
    );
  const data = parsed.view;
  if (!data)
    return (
      <EmptyState
        title="尚无扫描运行"
        description="先配置范围、保存并预检，再运行逐点计算。"
      />
    );
  const rows = data.points;
  const selected = data.metric;
  const valid = rows.filter((row) => row.value !== null);
  const variableUnit = rows[0]?.label.split(" ").slice(1).join(" ") || "";
  const variablePath = Object.keys(rows[0]?.changes || {})[0];
  const variable = domainInputChoices(run ? savedDomain(run) : undefined).find(
    (item) => item.value === variablePath,
  );
  const variableLabel = variable?.label.split(" · ").at(-1) || "采样变量";
  const singleAxis = !!variablePath && rows.every(row =>
    Object.keys(row.changes).length === 1 && numeric(row.changes[variablePath]) !== null);
  const overlayChoices = data.metrics.filter(item => item.key === selected?.key && item.unit === selected.unit && item.value !== selected.value);
  const plotted = [data, ...(parsed.overlay ? [parsed.overlay] : [])];
  // Only bracket changes in the plugin's saved verdict. Do not interpolate or
  // promote a chart line into an independently calculated critical value.
  const transitions = rows.flatMap((row, index) => {
    const previous = rows[index - 1];
    return singleAxis && previous && previous.x !== null && row.x !== null && previous.value !== null && row.value !== null &&
      ['satisfied','not_satisfied'].includes(previous.verdict) && ['satisfied','not_satisfied'].includes(row.verdict) && previous.verdict !== row.verdict
      ? [`${previous.x}–${row.x} ${displayUnit(variable?.unit || variableUnit)}`] : [];
  });
  const critical = transitions.length ? `插件判定改变的临界区间：${transitions.join('、')}（仅采样区间）`
    : rows.length && rows.every(row => row.verdict === 'satisfied') ? '所有已采样点均满足；临界值不在已采样点中'
      : rows.length && rows.every(row => row.verdict === 'not_satisfied') ? '所有已采样点均不满足；请调整负荷或扩展扫描范围' : '';
  const summary = sweepSummary(
    rows,
    variableLabel,
    variable?.unit || variableUnit,
    selected?.key || "",
    selected?.unit || "",
  );
  return (
    <div
      className="input-module study-sweep-results"
      data-module-state={
        run?.freshness === "historical" ? "historical" : "success"
      }
    >
      <section className="evidence-summary">
        <div className="sweep-summary-heading">
          <h2>{summary}</h2>
          {sweepSummarySourceLabel(summary) && (
            <small className="derived-source-label">{sweepSummarySourceLabel(summary)}</small>
          )}
        </div>
        <StatusMark
          kind={valid.length === rows.length ? "success" : "unknown"}
          label={`${valid.length} / ${rows.length} 点有效`}
        />
        {critical && <Alert variant="info" className="sweep-critical"><AlertDescription>{critical}</AlertDescription></Alert>}
      </section>
      <Toolbar>
        <Select
          label="结果量"
          value={selected?.value}
          onChange={value => { setSelectedQuantity(value); setOverlayMetric(''); }}
          options={data.metrics.map((value) => ({
            value: value.value,
            label: value.label,
            group: "输出物理量",
          }))}
        />
        {tab === 'curve' && overlayChoices.length > 0 && <Select label="叠加对照曲线"
          value={parsed.overlay?.metric?.value || 'none'} onChange={setOverlayMetric}
          options={[{ value: 'none', label: '单曲线' }, ...overlayChoices.map(item => ({ value: item.value, label: item.label }))]} />}
        <div className="spacer" />
        <Button
          size="compact"
          onClick={() =>
            downloadCsv(
              [
                [
                  "采样",
                  "变量",
                  "物理量",
                  "对象",
                  "结果",
                  "单位",
                  "状态",
                  "原因",
                  "判定",
                  "方法版本",
                  "来源",
                ],
                ...rows.map((row) => [
                  row.label,
                  `${variable?.label || variableLabel}：${engineeringQuantity('parameter',row.x,variable?.unit || variableUnit).text} ${displayUnit(variable?.unit || variableUnit)}`,
                  selected?.label || displayName(row.key),
                  entityLabel(run ? savedDomain(run) : undefined,row.entity),
                  engineeringQuantity(row.key,row.value,row.unit).text,
                  engineeringQuantity(row.key,row.value,row.unit).unit,
                  displayName(row.status),
                  row.reason,
                  ({satisfied:'满足',not_satisfied:'不满足',unavailable:'无法判断'} as Record<string,string>)[row.verdict] || '未提供',
                  displayName(text(optionalRecord(data.definition.method).plugin_id))+' '+text(optionalRecord(data.definition.method).version),
                  readableSource(row.source.reference),
                ]),
              ],
              "参数扫描结果.csv",
            )
          }
        >
          导出逐点 CSV
        </Button>
        <Button size="compact" variant="ghost" onClick={()=>downloadCsv([
          ['采样','变量路径与完整 SI 值','物理量键','对象标识','完整 SI 数值','SI 单位','方法发行摘要','运行标识','输入摘要','输出摘要','来源'],
          ...rows.map(row=>[row.label,JSON.stringify(row.changes),row.key,row.entity,row.value,row.unit,optionalRecord(data.definition.method).release_digest,run?.id,run?.input_digest,run?.output_digest,row.source.reference]),
        ],'参数扫描完整精度与追溯.csv')}>完整精度与追溯</Button>
      </Toolbar>
      {tab === "curve" && (
        <Suspense fallback={<LoadingState title="正在加载视图" />}><SeriesChart
          xLabel={singleAxis ? variableLabel + " / " + displayUnit(variable?.unit || variableUnit) : "采样序号"}
          yLabel={selected?.label || "结果"}
          quantity={selected?.key || ""}
          unit={selected?.unit || ""}
          controls={plotted.length > 1}
          series={plotted.map(view => ({
              id: view.metric?.value || "saved",
              label: view.metric?.label || "保存结果",
              points: view.points.map((row, index) => ({
                x: singleAxis ? Number(row.changes[variablePath]) : index + 1,
                y: row.value,
                label: displayUnit(row.label),
                failed: row.value === null || row.status !== "succeeded",
                reason:
                  row.reason ||
                  (row.value === null ? "该采样点未生成有效结果" : undefined),
                status: row.status,
              })),
            }))}
        /></Suspense>
      )}
      {tab !== 'curve' && <EngineeringGrid
        label="扫描点结果"
        rowLabel={(row) => displayUnit(row.label)}
        rows={rows}
        historical={run?.freshness === "historical"}
        onSelect={(row) =>
          onSelect({
            id: row.id,
            title: displayUnit(row.label),
            groups: [
              {
                label: "固定输入与结果",
                items: [
                  ...Object.entries(row.changes).map(([path, value]) => {
                    const input = domainInputChoices(
                      run ? savedDomain(run) : undefined,
                    ).find((item) => item.value === path);
                    return {
                      label: input?.label || "采样输入",
                      value: (
                        <EngineeringValue
                          quantity="parameter"
                          value={numeric(value)}
                          unit={input?.unit || variableUnit}
                          withUnit
                        />
                      ),
                    };
                  }),
                  {
                    label: "结果",
                    value: (
                      <EngineeringValue
                        quantity={row.key}
                        value={row.value}
                        unit={row.unit}
                        withUnit
                      />
                    ),
                    source: "calculation",
                  },
                  { label: "状态", value: displayName(row.status) },
                  { label: "失败原因", value: row.reason || "—" },
                  {
                    label: "来源",
                    value: (() => {
                      const reference = text(row.source.reference);
                      try {
                        return reference.startsWith("扫描设置：")
                          ? text(JSON.parse(reference.slice(5)).source)
                          : reference;
                      } catch {
                        return reference;
                      }
                    })(),
                  },
                ],
              },
            ],
          })
        }
        columns={[
          {
            id: "sample",
            label: variableLabel || "采样",
            unit: displayUnit(variable?.unit || variableUnit),
            numeric: true,
            flex: 1,
            minWidth: 120,
            sortValue: (row) => row.x,
            render: (row) =>
              row.x !== null
                ? engineeringQuantity("parameter", row.x, variable?.unit || variableUnit).text
                : displayUnit(row.label),
          },
          {
            id: "value",
            label: selected?.label ? selected.label.split(" · ")[0] : "保存结果",
            unit: selected ? engineeringQuantity(selected.key, 0, selected.unit).unit : undefined,
            numeric: true,
            flex: 1,
            minWidth: 128,
            sortValue: (row) => engineeringQuantity(row.key, row.value, row.unit).value,
            render: (row) => (
              <EngineeringValue
                quantity={row.key}
                value={row.value}
                unit={row.unit}
              />
            ),
          },
          {
            id: "status",
            label: "状态",
            width: 112,
            minWidth: 96,
            sortValue: (row) => (row.status === "succeeded" ? "成功" : "未成功"),
            render: (row) => (
              <StatusMark
                kind={row.status === "succeeded" ? "success" : "error"}
                label={row.status === "succeeded" ? "成功" : "未成功"}
              />
            ),
          },
          // 插件给出判定或原因时才显示这两列；全部为空时不占位
          ...(rows.some((row) => row.verdict) ? [{
            id: "verdict",
            label: "插件判定",
            width: 116,
            minWidth: 96,
            sortValue: (row: (typeof rows)[number]) =>
              ({
                satisfied: "满足",
                not_satisfied: "不满足",
                unavailable: "无法判断",
              } as Record<string, string>)[row.verdict] || "未提供",
            render: (row: (typeof rows)[number]) =>
              ({
                satisfied: "满足",
                not_satisfied: "不满足",
                unavailable: "无法判断",
              } as Record<string, string>)[row.verdict] || "未提供",
          }] : []),
          ...(rows.some((row) => row.reason) ? [{
            id: "reason",
            label: "原因",
            flex: 1.6,
            minWidth: 180,
            sortValue: (row: (typeof rows)[number]) => row.reason || "",
            render: (row: (typeof rows)[number]) => <span title={row.reason || undefined}>{row.reason || "—"}</span>,
          }] : []),
        ]}
      />}
    </div>
  );
}
