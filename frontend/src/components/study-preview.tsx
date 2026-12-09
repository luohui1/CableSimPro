import { useCallback, useEffect, useRef, useState } from "react";
import { message, numeric, optionalRecord, text } from "@/api/client";
import { at, commitFields, type DomainDocument } from "@/lib/domain-fields";
import { formatNumber, significantNumber } from "@/lib/format";
import { moduleConfiguration, commitParameters } from "@/lib/study-config";
import { Icon } from "./icon";
import { useStudy } from "./study-provider";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Field, FieldDescription, FieldLabel } from "./ui/field";
import { StudyErrorState } from './study-error-state';
import { Toolbar } from './toolbar';
import { Badge } from './ui/badge';

/** 宿主从插件声明的关键结论里投影出的答案（值来自已校验工件，带显示单位）。 */
export type Headline = { key: string; title: string; value: number; unit: string; display_unit?: string | null; display_value: number; entity?: string; condition?: string | null; case_id?: string };
type PreviewResult = { status: string; elapsed_ms: number; headlines: Headline[]; input_digest: string; cases: Record<string, unknown>[]; view: Record<string,unknown>; fieldReason: string };

const headlinesOf = (value: unknown): Headline[] => (Array.isArray(value) ? value : []).map(optionalRecord)
  .filter((row) => numeric(row.display_value) !== null && !!text(row.key))
  .map((row) => row as unknown as Headline);

/** 差值只显示到工程精度；不把数值求解噪声呈现为工程变化。 */
export function previewDifference(delta: number, unit: string) {
  const physical = ['A', '°C', 'K'].includes(unit);
  const rounded = physical ? Math.abs(delta) < 0.1 ? 0 : Number(delta.toFixed(1)) : delta;
  return { rounded, label: rounded === 0 ? '无变化' : physical ? formatNumber(rounded, 1) : significantNumber(rounded, 3) };
}

/**
 * 快速试算（Explore）：用当前未保存的模型草稿和方法参数调用同一插件执行器，结果只显示、不入库、
 * 不生成运行记录与交付。只有插件声明了 preview 且在本机运行的能力才开放；“实时”在草稿变化后自动重算。
 */
export function useStudyPreview({ module, available }: { module: string; available: boolean }) {
  const context = useStudy();
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  const [live, setLive] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const { study, workspace, domainDraft, draft } = context;
  const inputKey = JSON.stringify([module, available, study.id, study.revision, workspace.revision, domainDraft, draft?.definition, draft?.parameterFields]);
  // 每个试算只属于当时草稿；撤销、恢复或继续编辑后先清除旧值，不能冒充当前结果。
  useEffect(()=>{controller.current?.abort();setResult(null);setError('');setRunning(false);},[inputKey]);

  const requestPreview = useCallback(async (signal: AbortSignal, geometry?: DomainDocument, temperatureField = false) => {
    if (!available) throw Error('当前方法不支持本机试算。');
    const saved = moduleConfiguration(study.definition, module) || study.definition;
    const edited = draft ? commitParameters(draft.definition || study.definition, draft.parameterFields || {}) : study.definition;
    const configuration = moduleConfiguration(edited, module) || edited;
    const method = configuration.method;
    if (method.plugin_id !== saved.method.plugin_id || method.version !== saved.method.version
      || method.release_digest !== saved.method.release_digest || method.capability !== saved.method.capability
      || configuration.input_source !== saved.input_source)
      throw Error('方法或输入来源已更换，请保存研究配置后试算。');

    const independentDomain = saved.input_source === 'study' && saved.method_input?.schema_version === 'cablesim.domain/1';
    if (geometry && saved.input_source !== 'domain' && !independentDomain) throw Error('当前方法使用独立输入，不能覆盖为敷设截面。');
    let domain = geometry;
    if (domainDraft && (saved.input_source === 'domain' || independentDomain)) {
      const fields = geometry ? Object.fromEntries(Object.entries(domainDraft.fields)
        .filter(([path]) => at(geometry, path) === at(domainDraft.document, path))) : domainDraft.fields;
      domain = commitFields({ ...domainDraft, document: geometry || domainDraft.document, fields });
    }
    const methodInput = saved.input_source === 'study' ? domain || configuration.method_input : undefined;
    const response = await fetch(`/api/workspaces/${encodeURIComponent(study.workspace)}/studies/${encodeURIComponent(study.id)}/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({
        expected_revision: domainDraft?.revision ?? numeric(workspace.revision),
        expected_study_revision: study.revision,
        ...(study.definition.modules?.[module] ? { module } : {}),
        ...(saved.input_source === 'domain' && domain ? { domain } : {}),
        ...(methodInput ? { method_input: methodInput } : {}),
        parameters: configuration.parameters,
        temperature_field: temperatureField,
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(text(optionalRecord(optionalRecord(body).detail).message) || text(optionalRecord(body).detail) || `试算失败（${response.status}）`);
    const value = optionalRecord(body);
    if (value.persisted !== false || value.preview !== true) throw new Error('宿主未返回未保存的试算结果');
    return value;
  }, [available, domainDraft, draft?.definition, draft?.parameterFields, module, study.definition, study.id, study.revision, study.workspace, workspace.revision]);

  const run = useCallback(async (temperatureField = false) => {
    if (!available) return;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setRunning(true); setError("");
    try {
      const value = await requestPreview(abort.signal, undefined, temperatureField);
      if(abort.signal.aborted)return;
      const result = { status: text(value.status), elapsed_ms: numeric(value.elapsed_ms) ?? 0, headlines: headlinesOf(value.headlines), input_digest: text(value.input_digest), cases: (Array.isArray(value.cases) ? value.cases : []).map(optionalRecord), fieldReason: text(value.field_reason),
        view:{id:value.execution_id,status:value.status,integrity:'verified',snapshot:value.snapshot,artifact_status:value.artifact_status,headlines:value.headlines,output:{cases:value.cases},preview:true} };
      setResult(result);
      return result;
    } catch (problem) {
      if (!abort.signal.aborted) setError(message(problem));
    } finally {
      if (controller.current === abort) setRunning(false);
    }
  }, [available, requestPreview]);

  // 实时：草稿变化后 600 ms 自动试算；关闭时不再请求
  useEffect(() => {
    if (!live || !available) return;
    const timer = window.setTimeout(() => void run(), 600);
    return () => window.clearTimeout(timer);
  }, [live, available, run]);
  useEffect(() => () => controller.current?.abort(), []);

  function clear() {
    controller.current?.abort();
    setLive(false);
    setRunning(false);
    setResult(null);
    setError("");
  }
  return { available, result, error, running, live, setLive, run, requestPreview, clear };
}

/** 命令栏里的试算按钮与实时开关。 */
export function PreviewControls({ preview }: { preview: ReturnType<typeof useStudyPreview> }) {
  if (!preview.available) return null;
  return <>
    <Button size="compact" variant="ghost" loading={preview.running} onClick={() => void preview.run()}><Icon name="result/scalar" />试算</Button>
    <Field orientation="horizontal" className="command-toggle w-auto">
      <Checkbox
        id="study-live-preview-toggle"
        checked={preview.live}
        onCheckedChange={(checked) => preview.setLive(checked === true)}
      />
      <FieldLabel htmlFor="study-live-preview-toggle">实时</FieldLabel>
    </Field>
  </>;
}

/** 结论栏下的试算结果：关键结论、与已保存结果的差值、耗时；明确标注未保存。 */
export function PreviewStrip({ preview, saved, singleCaseId }: { preview: ReturnType<typeof useStudyPreview>; saved?: unknown; singleCaseId?: string }) {
  if (!preview.result && !preview.error) return null;
  const savedRows = headlinesOf(saved);
  return <Toolbar className="preview-strip" label="试算结果">
    <Badge variant="outline">试算 · 未保存</Badge>
    {preview.error ? <StudyErrorState title="试算未完成" description={preview.error} />
      : preview.result!.headlines.length ? preview.result!.headlines.slice(0, 4).map((row) => {
        const before = savedRows.find((item) => item.key === row.key && item.condition === row.condition
          && item.entity === row.entity && (item.case_id === row.case_id || row.case_id === 'preview' && item.case_id === singleCaseId)
          && (item.display_unit || item.unit) === (row.display_unit || row.unit));
        const delta = before ? row.display_value - before.display_value : null;
        const physical = ['A', '°C', 'K'].includes(row.display_unit || row.unit);
        const shown = physical ? formatNumber(row.display_value, 1) : significantNumber(row.display_value, 4);
        const difference = delta === null ? null : previewDifference(delta, row.display_unit || row.unit);
        return <Field key={[row.key, row.entity, row.case_id, row.condition].join('/')} className="preview-value w-auto">
          <FieldDescription>{row.title}</FieldDescription>
          <strong>{shown} {row.display_unit || row.unit}</strong>
          {difference && <FieldDescription>较保存值 {difference.rounded > 0 ? "+" : ""}{difference.label}{difference.rounded === 0 ? '' : row.key.includes('temperature') ? ' K' : ' ' + (row.display_unit || row.unit)}</FieldDescription>}
        </Field>;
      }) : <FieldDescription>{preview.result!.status === "failed" ? "插件未得出结果，见运行明细。" : "插件没有声明关键结论。"}</FieldDescription>}
    {preview.result && <FieldDescription>{formatNumber(preview.result.elapsed_ms)} ms</FieldDescription>}
    <Button size="compact" variant="ghost" onClick={preview.clear}>清除</Button>
  </Toolbar>;
}
