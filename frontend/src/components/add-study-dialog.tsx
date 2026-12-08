import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { api, ApiError, message, numeric, optionalRecord, record, responseData, text } from "@/api/client";
import type { components } from "@/api/generated/schema";
import { inputContractQuery } from "@/api/input-contracts";
import { studyIndex, type StudyDefinition } from "@/api/research";
import { methodCardsQuery } from '@/lib/study-queries';
import { displayName, displayText } from "@/lib/display-names";
import { committedParameter, rootModule, studyEntryTab, type ParameterDraft } from "@/lib/study-config";
import { workspaceQuery } from "@/lib/study-queries";
import { Icon } from "./icon";
import { ErrorState, LoadingState } from "./states";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Select } from "./ui/select";
import { Input } from "./ui/input";
import { Badge } from "./ui/badge";
import { Alert } from "./ui/alert";
import { Field, FieldDescription, FieldError, FieldLabel, FieldLegend, FieldSet } from "./ui/field";
import { Separator } from "./ui/separator";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group";
import { hostTasks } from './study-workbench-config';
import { MethodParameterFields } from './method-parameter-fields';
import { SolverLocation } from './solver-location';
import type { SolverCapability } from '@/lib/solver-location';
import { declaredParameterDefaults, focusParameterField, parameterErrors, parameterReferences, parameterSchema, setParameterValue } from '@/lib/study-parameter-form';
import { entityLabel, type DomainDocument } from '@/lib/domain-fields';

type Method = components["schemas"]["Method"];
type Task = NonNullable<components["schemas"]["CreateStudy"]["task"]>;
type Choice = { id: string; task: Task; taskKey?: string; taskTitle?: string; method: Method; label: string; description?: string; capability?: SolverCapability; limitations?: string[] };

/** 载流量类任务按插件声明的输出判断；仿真任务由宿主的任务清单给出方法。 */
const AMPACITY_TASKS: [Task, string, string, string][] = hostTasks.map(row => [row.task, row.label, row.icon, row.output]);

/**
 * 在当前工程里选择任务、准确方法版本并填写其契约参数，引用真实模型对象。
 * 仅采用已声明默认值；沿用保存参数必须明确选择，IEC 对照可引用已保存的 IEC 输入。
 * 本地字段反馈帮助修复缺项，正式宿主仍负责全部契约与工程适用性校验。
 */
export function AddStudyDialog({ open, onOpenChange, theme, workspaceId, projectName, workspacePicker, sourceStudyId }: {
  open: boolean; onOpenChange: (open: boolean) => void; theme: "light" | "dark"; workspaceId: string; projectName: string; workspacePicker?:ReactNode; sourceStudyId?:string;
}) {
  const navigate = useNavigate();
  const queries = useQueryClient();
  const [task, setTask] = useState<string>("rating");
  const [methodId, setMethodId] = useState("");
  const [title, setTitle] = useState("");
  const studyTitleId = useId();
  const [error, setError] = useState("");
  const [parameterSource, setParameterSource] = useState('defaults');
  const [parameters,setParameters]=useState<Record<string,unknown>>({});
  const [draftFields,setDraftFields]=useState<Record<string,ParameterDraft>>({});
  const [fieldErrors,setFieldErrors]=useState<Record<string,string>>({});
  const [editedPaths,setEditedPaths]=useState<string[]>([]);
  const form=useRef<HTMLFormElement>(null), firstError=useRef<string | undefined>(undefined);
  const workspace = useQuery({ ...workspaceQuery(workspaceId), enabled: open });
  const methods = useQuery({ ...methodCardsQuery(), enabled: open });
  const studies = useQuery({ queryKey: ["study-index"], queryFn: ({ signal }) => studyIndex(signal), enabled: open });
  const simulation = useQuery({
    queryKey: ["study-tasks"],
    queryFn: async () => {
      const value = await responseData(api.GET("/api/study-tasks"));
      if (!Array.isArray(value)) throw new ApiError(502, "仿真任务清单不完整");
      return value.map((item) => record(item, "仿真任务"));
    },
    enabled: open,
  });

  const catalog = methods.data || [];
  const capabilityOf = (method:Method) => (catalog.find(item=>text(optionalRecord(item.method).plugin_id)===method.plugin_id)?.capabilities as unknown[] | undefined)?.map(optionalRecord).find(cap=>cap.id===method.capability) as SolverCapability | undefined;
  const choices: Choice[] = [
    ...AMPACITY_TASKS.flatMap(([value, , , output]) => catalog.flatMap((item) => {
      const pin = optionalRecord(item.method);
      return (Array.isArray(item.capabilities) ? item.capabilities : []).map(optionalRecord)
        .filter((cap) => (Array.isArray(cap.outputs) ? cap.outputs : []).some((entry) => optionalRecord(entry).key === output) &&
          cap.analysis !== "crosscheck" && cap.input_schema === "cablesim.domain/1" &&
          (!Array.isArray(cap.study_tasks) || !cap.study_tasks.length || cap.study_tasks.includes(value)) &&
          pin.plugin_id !== 'cablesim.hybrid-rating' && !text(cap.id).includes('benchmark') && item.platform_supported !== false)
        .map((cap) => ({
          id: `${value}:${text(pin.plugin_id)}:${text(cap.id)}`, task: value,
          // Correction is a distinct question while reusing the host's rating
          // workflow. Its displayed task title comes from the capability.
          taskKey: cap.analysis === 'ampacity_correction' ? `${text(pin.plugin_id)}:${text(cap.id)}` : value,
          taskTitle: cap.analysis === 'ampacity_correction' ? text(cap.title) : undefined,
          limitations: cap.analysis === 'ampacity_correction' && Array.isArray(cap.limitations) ? cap.limitations.map(text) : undefined,
          method: { ...pin, capability: text(cap.id) } as Method,
          label: `${text(item.name)} · ${text(cap.title).replace(/\s*[（(][^（）()]*[）)]\s*$/, "")} ${text(pin.version)}`,
          description: text(cap.scope) || text(cap.description) || undefined,
          capability: cap as SolverCapability,
        }));
    })),
    ...(simulation.data || []).map((item) => {
      const pin = optionalRecord(item.method);
      const capability = capabilityOf(pin as Method);
      const metadata = optionalRecord(capability);
      return { id: `${text(item.task)}:${text(pin.plugin_id)}:${text(pin.capability)}`, task: text(item.task) as Task, method: pin as Method,
        label: `${text(catalog.find((entry) => text(optionalRecord(entry.method).plugin_id) === text(pin.plugin_id))?.name) || text(pin.plugin_id)} ${text(pin.version)}`,
        description: text(metadata.scope) || text(metadata.description) || undefined,
        capability,
        limitations: Array.isArray(item.limitations) ? item.limitations.map(text) : undefined };
    }),
  ];
  const tasks: [string, string, string][] = [
    ...AMPACITY_TASKS.filter(([value]) => choices.some((choice) => choice.task === value)).map(([value, label, icon]) => [value, label, icon] as [Task, string, string]),
    ...(simulation.data || []).map((item) => [text(item.task) as Task, text(item.label), "nav/simulation"] as [Task, string, string]),
    ...choices.filter(choice => choice.taskTitle).map(choice => [choice.taskKey!,choice.taskTitle!,"nav/study"] as [string,string,string]),
  ];
  const options = choices.filter((choice) => (choice.taskKey || choice.task) === task).sort((a,b) => Number(b.method.plugin_id === 'cablesim.iec60287') - Number(a.method.plugin_id === 'cablesim.iec60287'));
  const chosen = options.find((choice) => choice.id === methodId) || options[0];
  const chosenKey=chosen ? [chosen.method.plugin_id,chosen.method.capability,chosen.method.version,chosen.method.release_digest].join(':') : '';
  const contract=useQuery({...inputContractQuery(chosen?.method || {} as Method),enabled:open && !!chosen});

  // 同方法仅用于工程师主动选择沿用；不把旧研究边界冒充当前插件默认值。
  const same = (studies.data || []).filter((row) => row.workspace === workspaceId && chosen &&
    row.definition.method?.plugin_id === chosen.method.plugin_id && row.definition.method?.capability === chosen.method.capability && row.definition.method.version===chosen.method.version && row.definition.method.release_digest===chosen.method.release_digest)
    .sort((a, b) => b.updated.localeCompare(a.updated))[0];
  const inherit = parameterSource === 'recent' && !!same;
  const iecSources=(studies.data || []).filter(row=>row.workspace===workspaceId && row.definition.method.plugin_id==='cablesim.iec60287' && row.definition.driver?.kind==='single').sort((a,b)=>Number(b.id===sourceStudyId)-Number(a.id===sourceStudyId));
  const iecSource=chosen?.method.capability==='iec-fem-comparison' ? iecSources.find(row=>parameterSource==='iec:'+row.id) : undefined;
  const origin = inherit ? `沿用本工程研究「${same.title}」修订 ${same.revision} 的已保存同版本方法参数（包含显式边界）` : iecSource ? `IEC 输入来自「${iecSource.title}」修订 ${iecSource.revision}；有限元边界与控制参数仍需逐项填写` : "采用当前插件契约声明的默认值；没有默认值的工程输入需填写";
  useEffect(()=>{
    if(!open || !contract.data)return;
    const schema=contract.data.parameter_schema;
    let initial=declaredParameterDefaults(schema);
    if(inherit)initial=structuredClone(optionalRecord(same.definition.parameters));
    else if(iecSource){
      const fields=optionalRecord(parameterSchema(optionalRecord(schema.properties).iec,schema).properties), saved=optionalRecord(iecSource.definition.parameters);
      initial={...initial,iec:{...declaredParameterDefaults(optionalRecord(schema.properties).iec,schema),...Object.fromEntries(Object.keys(fields).filter(key=>key in saved).map(key=>[key,structuredClone(saved[key])]))}};
    }
    setParameters(initial);setDraftFields({});setEditedPaths([]);setFieldErrors({});setError('');
  },[open,chosenKey,contract.data,parameterSource,same?.revision,iecSource?.revision]);
  const domain=workspace.data?.domain as DomainDocument | undefined;
  const reference=optionalRecord(workspace.data?.study_cable_reference);
  const boundCable=domain?.cable_types.find(item=>item.id===text(reference.bound_cable_type_id)) || domain?.cable_types[0];
  const referenceLabel=[text(reference.name)|| (domain && boundCable ? entityLabel(domain,boundCable.id) : "当前工程模型"),text(reference.version)].filter(Boolean).join(" · ");
  const referenceValue=text(reference.id)||"workspace-model";
  const taskLabel=tasks.find(([value])=>value===task)?.[1]||task;
  const selectionSummary=chosen?`将用 ${chosen.label} 计算 ${referenceLabel} 的 ${taskLabel}`:undefined;
  const references=useMemo(()=>domain ? parameterReferences(domain,id=>entityLabel(domain,id)) : {},[domain]);

  const create = useMutation({
    retry: false,
    mutationFn: async () => {
      if (!title.trim()) throw new ApiError(422, "请填写研究名称");
      if (!chosen) throw new ApiError(422, "所选任务没有可用方法");
      const revision = numeric(workspace.data?.revision);
      if (revision === null) throw new ApiError(409, "工程修订不可用，请刷新后重试");
      if(!contract.data)throw new ApiError(422,'请先读取所选方法的准确输入契约');
      let committed=parameters;
      for(const field of Object.values(draftFields))try{committed=setParameterValue(committed,field.path,committedParameter(field));}catch(problem){firstError.current=field.path;setFieldErrors({[field.path]:message(problem)});throw problem;}
      const problems=parameterErrors(contract.data.parameter_schema,committed);setFieldErrors(problems);
      if(Object.keys(problems).length){firstError.current=Object.keys(problems)[0];throw new ApiError(422,`请补齐方法输入：${Object.values(problems).slice(0,3).join('；')}`);}
      const body: components["schemas"]["CreateStudy"] = {
        title: title.trim(), task: chosen.task, expected_revision: revision, method: chosen.method, input_source: "domain",
        parameters: committed as components["schemas"]["CreateStudy"]["parameters"], driver: { kind: "single" },
        input_sources: {
          "/title": { kind: "user", reference: "工程师填写研究名称", reviewed: false },
          "/parameters": { kind: "derived", reference: origin, reviewed: false },
          ...Object.fromEntries(editedPaths.map(path=>['/parameters'+path,{kind:'user' as const,reference:'工程师按匹配的方法契约逐项填写',reviewed:false}])),
        },
      };
      const saved = record(await responseData(api.POST("/api/workspaces/{wid}/studies", { params: { path: { wid: workspaceId } }, body })), "新研究");
      return { sid: text(saved.id), module: rootModule(body as unknown as StudyDefinition) };
    },
    onSuccess: async ({ sid, module }) => {
      await Promise.all([queries.invalidateQueries({ queryKey: ["study-index"] }), queries.invalidateQueries({ queryKey: ["workspace", workspaceId] })]);
      onOpenChange(false);
      setTitle("");
      await navigate({ to: "/studies/$sid/$module/$tab", params: { sid, module, tab: studyEntryTab(module) }, search: { workspace: workspaceId, theme, run: "", delivery: "", inspector: "method" } });
    },
    onError: (problem) => {
      // 宿主按方法契约逐项拒绝缺失的必填参数；翻成中文并说明为什么没有默认值
      const missing = [...message(problem).matchAll(/parameters\.([\w.]+)：Field required/g)].map((match) => displayName(match[1]));
      setError(missing.length ? `请补齐没有插件默认值的参数：${missing.join("、")}；可选择沿用已保存的同方法研究参数。` : message(problem));
    },
  });
  useEffect(() => {
    // onError runs before the mutation settles. Wait for React to enable the
    // real form controls before moving keyboard focus to the rejected input.
    if (!open || !error || create.isPending) return;
    const frame = requestAnimationFrame(() => focusParameterField(form.current, firstError.current));
    return () => cancelAnimationFrame(frame);
  }, [open, error, create.isPending]);

  const loading = workspace.isPending || methods.isPending || studies.isPending;
  const failure = workspace.error || methods.error || studies.error;
  return <Dialog open={open} onOpenChange={(value) => { if (!create.isPending) { onOpenChange(value); setError(""); } }}
    title="新建研究" description={`在「${projectName}」中提出一个新问题；工程模型自动带入。`} className="create-study-dialog" initialFocus="form"
    actions={
      <>
        {selectionSummary && (
          <Badge variant="outline" className="create-study-summary max-w-full truncate font-normal">
            {selectionSummary}
          </Badge>
        )}
        <Button variant="primary" loading={create.isPending} disabled={loading || !!failure || !chosen || contract.isPending || !!contract.error} title={contract.isPending ? '正在读取所选方法的输入契约' : contract.error ? '输入契约读取失败，请重新读取' : undefined} onClick={() => { setError(""); firstError.current=undefined; create.mutate(); }}>建立研究</Button>
      </>
    }>
    {loading ? <LoadingState title="正在读取工程与方法" />
      : failure ? <ErrorState description={message(failure)} />
        : <form ref={form} className="create-study-form add-study-form" onSubmit={(event) => { event.preventDefault(); setError(""); firstError.current=undefined; create.mutate(); }}>
          <FieldSet className="gap-3">
            <FieldLegend variant="label" className="mb-0 text-muted-foreground">① 所属工程与引用型号</FieldLegend>
            <div className="create-study-grid">
              {workspacePicker || <FieldDescription>所属工程：{projectName}</FieldDescription>}
              <Select
                label="引用型号版本"
                value={referenceValue}
                disabled
                options={[{ value: referenceValue, label: referenceLabel, tooltip: referenceLabel, group: "当前工程锁定版本" }]}
                trailingAction={<Button type="button" size="compact" variant="outline" onClick={() => { onOpenChange(false); void navigate({ to: '/types', search: { theme, create: true } }); }}>新建型号</Button>}
                description="保存型号后，可在型号工作区“建立研究”。"
              />
            </div>
          </FieldSet>

          <Separator />

          <FieldSet className="gap-3">
            <FieldLegend variant="label" className="mb-0 text-muted-foreground">② 研究任务与名称</FieldLegend>
            <ToggleGroup
              type="single"
              spacing={1}
              aria-label="研究任务"
              value={task}
              onValueChange={(next) => {
                if (next) {
                  setTask(next);
                  setMethodId("");
                  setParameterSource('defaults');
                  setError("");
                }
              }}
              className="w-full flex-wrap gap-1.5"
            >
              {tasks.map(([value, label, icon]) => (
                <ToggleGroupItem
                  key={value}
                  value={value}
                  className="h-9 gap-1.5 rounded-ui-item border border-border bg-card px-3 text-ui-note data-[state=on]:border-primary data-[state=on]:bg-primary data-[state=on]:text-primary-foreground"
                >
                  <Icon name={icon} />
                  <span>{label}</span>
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            {simulation.isError && <Alert variant="warning">仿真任务清单读取失败：{message(simulation.error)}</Alert>}
            <Field className="gap-1" data-invalid={!!error && !title.trim() ? "true" : undefined}>
              <FieldLabel htmlFor={studyTitleId}>研究名称</FieldLabel>
              <Input
                id={studyTitleId}
                value={title}
                maxLength={120}
                aria-invalid={!!error && !title.trim()}
                placeholder="如：排管段 · 夏季高温工况"
                onChange={(event) => setTitle(event.target.value)}
              />
            </Field>
          </FieldSet>

          <Separator />

          <FieldSet className="gap-3">
            <FieldLegend variant="label" className="mb-0 text-muted-foreground">③ 计算方法与参数契约</FieldLegend>
            {options.length > 1 && (
              <Select
                label="计算方法"
                value={chosen?.id}
                onChange={value => { setMethodId(value); setParameterSource('defaults'); }}
                side="bottom"
                avoidCollisions
                collisionPadding={12}
                options={options.map((choice) => ({
                  value: choice.id,
                  label: choice.label,
                  tooltip: choice.label,
                  description: choice.description,
                  group: choice.method.plugin_id.includes("simulation")
                    ? "有限元数值仿真"
                    : choice.method.plugin_id.includes("iec")
                      ? "IEC 标准解析方法"
                      : "工程校核方法",
                }))}
              />
            )}
            {chosen && (
              <div className="add-study-method flex flex-wrap items-center gap-2 rounded-ui-item border border-border bg-fill px-3 py-2 text-ui-note">
                <Badge variant="outline">计算方法</Badge>
                <strong className="font-medium">{chosen.label}</strong>
                <SolverLocation pluginId={chosen.method.plugin_id} capability={chosen.capability} />
              </div>
            )}
            {chosen && (
              <>
                <Select
                  label="方法参数来源"
                  value={parameterSource}
                  onChange={setParameterSource}
                  options={[
                    { value: 'defaults', label: '插件声明的默认值（缺项需填写）', group: '契约默认' },
                    ...(same ? [{ value: 'recent', label: `沿用最近同版本研究 · ${same.title}`, group: '本工程已保存研究' }] : []),
                    ...(chosen.method.capability === 'iec-fem-comparison'
                      ? iecSources.map(row => ({ value: 'iec:' + row.id, label: `沿用已保存 IEC 参数 · ${row.title}`, group: '本工程已保存研究' }))
                      : []),
                  ]}
                  description={`${origin}；旧研究与运行保持原值。`}
                />
              </>
            )}
            {!!chosen?.limitations?.length && (
              <Alert variant="info" aria-label="方法适用范围">
                <strong className="block font-medium">先核对基准与敷设条件</strong>
                <ul className="mt-1 list-disc pl-4 text-muted-foreground">
                  {chosen.limitations.map((limit, index) => <li key={index}>{displayText(limit)}</li>)}
                </ul>
              </Alert>
            )}
            {chosen && <MethodParameterFields key={chosenKey + ':' + parameterSource} method={chosen.method} namespace="create-study" values={parameters} references={references} fieldErrors={fieldErrors} draftFields={draftFields} readOnly={create.isPending}
              onDraftChange={(field, key) => setDraftFields(current => { const next = { ...current }; if (field) next[key] = field; else delete next[key]; return next; })}
              onChange={(path, value) => { setParameters(current => setParameterValue(current, path, value)); setEditedPaths(current => current.includes(path) ? current : [...current, path]); setFieldErrors(current => Object.fromEntries(Object.entries(current).filter(([key]) => key !== path && !key.startsWith(path + '/')))); setError(''); }} />}
          </FieldSet>
          {error && <FieldError className="field-error">{error}</FieldError>}
          <Button type="submit" variant="ghost" className="visually-hidden" tabIndex={-1} aria-hidden="true">建立研究</Button>
        </form>}
  </Dialog>;
}
