import { Suspense, useEffect, useState, type ReactNode } from "react";
import { useLocation, useSearch } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { methodCardsQuery } from '@/lib/study-queries';
import { optionalRecord, text } from '@/api/client';
import { moduleConfiguration, rootModule } from '@/lib/study-config';
import type { SolverCapability } from '@/lib/solver-location';
import { useStudy } from './study-provider';
import { SolverLocation } from './solver-location';
import { displayText } from "@/lib/display-names";
import { entityLabel, pointer, type DomainDocument } from "@/lib/domain-fields";
import { Icon } from "./icon";
import { SourceBadge } from "./source-badge";
import type { PropertyGroup } from "./property-panel";
import { CableInputs, ConditionsInputs, SectionInputs, DomainNumber, type InputSelection } from "./study-inputs";
import { StudyCrossingInputs } from './study-crossing-inputs';
import { inspectorViews } from './study-workbench-config';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from './ui/accordion';
import { Dialog } from './ui/dialog';
import { Disclosure } from './ui/disclosure';
import { Button } from './ui/button';
import { Tabs, TabsList, TabsTrigger } from './ui/tabs';
import { FieldDescription, FieldError } from './ui/field';
import { LoadingState } from './states';
import { StudyErrorState as ErrorState } from './study-error-state';
import type { RunSnapshotSummary, SavedCaseInputState } from '@/lib/study-active-run';
import './workbench-inspector.css';

/** 输入字段按路径归类，决定保存时的说明（电缆 / 敷设 / 工况）。 */
const scopeOf = (path: string) => path.startsWith("/cable_types") ? "cable" : path.startsWith("/load_cases") ? "conditions" : "section";

function StudySolverLocation({ activeRun }: { activeRun?: Record<string, unknown> }) {
  const { study, runs, loadingRuns, runError } = useStudy();
  const module = useLocation({ select: location => location.pathname.split('/')[3] });
  const search = useSearch({ strict: false }) as { run?: string };
  const saved = activeRun ?? (search.run ? runs.find(run => run.id === search.run) : runs[runs.length - 1]);
  const catalog = useQuery({ ...methodCardsQuery(), enabled: !saved && !loadingRuns });
  if (loadingRuns) return <span className="muted">读取执行来源中</span>;
  if (runError) return <FieldError>执行来源读取失败</FieldError>;
  if (search.run && !saved) return <span className="muted">{runError ? '执行来源读取失败' : loadingRuns ? '读取执行来源中' : '执行来源未记录'}</span>;
  const configuration = moduleConfiguration(study.definition, module || rootModule(study.definition)) || study.definition;
  const pin = saved ? optionalRecord(saved.method || optionalRecord(optionalRecord(saved.snapshot).definition).method) : configuration.method;
  const plugin = catalog.data?.find(row => text(optionalRecord(row.method).plugin_id) === pin?.plugin_id);
  const capability = (Array.isArray(plugin?.capabilities) ? plugin.capabilities : []).map(optionalRecord).find(cap => cap.id === pin?.capability);
  if (!saved && catalog.isError) return <FieldError>能力声明读取失败</FieldError>;
  return <SolverLocation pluginId={text(pin?.plugin_id)} capability={capability as SolverCapability | undefined} savedRun={saved} prefix={false} />;
}

/** 检查器的一节：图标 + 标题，内容紧随其后。 */
function Block({ icon, title, aside, children, id }: { icon: string; title: string; aside?: ReactNode; children: ReactNode; id?: string }) {
  return <section className="inspector-block" aria-label={title} id={id}>
    <header><Icon name={icon} /><h2>{title}</h2>{aside}</header>
    {children}
  </section>;
}

function Groups({ groups }: { groups: PropertyGroup[] }) {
  return <>{groups.map((group) => <dl key={group.label} className="inspector-list" aria-label={group.label}>
    {group.items.map((item) => <div key={item.label}>
      <dt>{item.label}</dt>
      <dd>{typeof item.value === "string" ? displayText(item.value) : item.value}{item.unit && <span className="unit">{item.unit}</span>}{item.source && <SourceBadge kind={item.source} detail={item.sourceDetail} />}</dd>
    </div>)}
  </dl>)}</>;
}

/**
 * 工作窗口右侧检查器：所选对象（截面中的电缆、排管、介质，或结果表中的候选）在上，
 * 工况始终可改，计算方法在最下。字段直接编辑，进入同一份模型草稿。
 */
export function WorkbenchInspector({ view = "input", onView, methodPanel, agentPanel, relationPanel, document, historical, inputStatus = "ready", onRetryInput, selection, candidate, method, activeRun, inputWorkspace, runInputSummary, runInputSummaryTitle = "本次运行输入快照", runInputSummaryTabLabel = "运行快照", runInputSummaryActionLabel = "修改输入", onModifyInputs }: {
  /** 右侧“改输入”分两页：输入（所选对象、工况）与方法（方法参数、问询条件、扫描设置）。 */
  view?: "input" | "method" | "agent";
  onView?: (view: "input" | "method" | "agent") => void;
  methodPanel?: ReactNode;
  /** Agent 与“改输入”同处右侧：它只提出方案，批准由人完成。 */
  agentPanel?: ReactNode;
  relationPanel?: ReactNode;
  document?: DomainDocument;
  historical: boolean;
  inputStatus?: SavedCaseInputState;
  onRetryInput?: () => void;
  selection?: InputSelection;
  candidate?: { title: string; groups: PropertyGroup[] };
  method: { name: string; version: string; hpc: boolean; kind: string; run: string };
  demo: boolean;
  activeRun?: Record<string, unknown>;
  inputWorkspace?: { module: string; tab: string };
  runInputSummary?: RunSnapshotSummary | null;
  runInputSummaryTitle?: string;
  runInputSummaryTabLabel?: string;
  runInputSummaryActionLabel?: string;
  onModifyInputs?: () => void;
}) {
  const [layers, setLayers] = useState(false);
  const [relations,setRelations]=useState(false);
  const [openGroups, setOpenGroups] = useState<string[]>(["conditions"]);
  const hash=useLocation({select:location=>location.hash});
  const [section,setSection]=useState(false);
  const [sectionTab,setSectionTab]=useState('coordinates');
  useEffect(()=>{if(hash==='edit-model' && document && !historical)setSection(true);},[hash,!!document,historical]);
  useEffect(() => {
    const onFocusField = (event: Event) => {
      const path = text(optionalRecord((event as CustomEvent).detail).path);
      if (!path) return;
      if (/(?:\/load_cases\/|load_cases\.|materials[/.][^\s]*soil|\/sections\/[^/]+\/medium\/|\/criteria\/)/i.test(path)) {
        setOpenGroups(prev => prev.includes("conditions") ? prev : [...prev, "conditions"]);
      } else if (/(?:\/cable_types\/[^/]+\/rating\/|cable_types\.[^.]+\.rating\.)/.test(path)) {
        setOpenGroups(prev => prev.includes("cable-rating") ? prev : [...prev, "cable-rating"]);
      } else if (/(?:\/cable_types\/|cable_types\.|\/materials\/|materials\.)/.test(path)) {
        setOpenGroups(prev => prev.includes("cable-rating") ? prev : [...prev, "cable-rating"]);
        setLayers(true);
      }
    };
    window.addEventListener("cablesim:focus-field", onFocusField);
    return () => window.removeEventListener("cablesim:focus-field", onFocusField);
  }, []);
  return <aside className="workbench-inspector study-inspector" aria-label="属性">
    {(methodPanel || agentPanel) && <Tabs className="inspector-header" value={view} onValueChange={next => onView?.(next as typeof view)}>
      <TabsList aria-label="属性分页">
        {inspectorViews.filter(item => item.id === 'input' || item.id === 'method' && methodPanel || item.id === 'agent' && agentPanel).map(item =>
          <TabsTrigger key={item.id} value={item.id}><Icon name={item.icon} />{item.id === 'input' && runInputSummary !== undefined ? runInputSummaryTabLabel : item.label}</TabsTrigger>)}
      </TabsList>
    </Tabs>}
    {agentPanel && view === "agent" ? <div className="inspector-agent"><Suspense fallback={<LoadingState title="正在读取 Agent" />}>{agentPanel}</Suspense></div> : methodPanel && view === "method" ? <div className="inspector-method">{methodPanel}</div> : inputWorkspace ? <div className="inspector-input-workspace" aria-label="输入">
      {inputWorkspace.module === "conditions" ? <ConditionsInputs document={document} historical={historical} tab={inputWorkspace.tab} onSelect={() => {}} />
        : inputWorkspace.module === "section" ? <SectionInputs tab={inputWorkspace.tab === "media" ? "media" : "coordinates"} document={document} historical={historical} onSelect={() => {}} />
          : <>
            {inputWorkspace.tab !== "section" && <CableInputs tab={inputWorkspace.tab} document={document} historical={historical} onSelect={() => {}} />}
            {inputWorkspace.tab === "section" && document && <Block icon="object/cable" title="额定参数">
              <div className="inspector-fields">
                {document.cable_types.flatMap(cable => [
                  <DomainNumber key={cable.id + "/u0"} document={document} scope="cable" readOnly={historical} spec={{
                    path: pointer("cable_types", cable.id, "rating", "u0"),
                    label: entityLabel(document, cable.id) + " · U₀",
                    unit: "kV",
                    scale: 0.001,
                    precision: 1,
                    min: 0,
                    required: true,
                  }} />,
                  <DomainNumber key={cable.id + "/temperature"} document={document} scope="cable" readOnly={historical} spec={{
                    path: pointer("cable_types", cable.id, "rating", "max_conductor_temperature", "normal"),
                    label: "导体正常温限",
                    unit: "°C",
                    offset: -273.15,
                    precision: 1,
                    min: -273.15,
                    minExclusive: true,
                    required: true,
                  }} />,
                ])}
              </div>
            </Block>}
          </>}
    </div> : runInputSummary !== undefined ? <div className="inspector-run-input-summary">
      <Block icon="object/conditions" title={runInputSummaryTitle} aside={onModifyInputs ? <Button size="compact" variant="outline" onClick={onModifyInputs}>{runInputSummaryActionLabel}</Button> : undefined}>
        {runInputSummary ? <>
          {(runInputSummary.sequence !== null || runInputSummary.caseLabel) && <FieldDescription>{runInputSummary.sequence !== null ? `第 ${runInputSummary.sequence} 次运行${runInputSummary.caseLabel ? ` · ${runInputSummary.caseLabel}` : ""}` : runInputSummary.caseLabel || "保存运行"}</FieldDescription>}
          {runInputSummary.inputStatus === "loading" ? <FieldDescription>正在读取保存输入…</FieldDescription>
            : runInputSummary.inputStatus === "unavailable" ? <FieldDescription>输入摘要不可用，完整快照仍可在记录中核对。</FieldDescription>
              : runInputSummary.items.length ? <dl className="inspector-list">{runInputSummary.items.map(item => <div key={item.label}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}</dl>
                : <FieldDescription>未提供可摘要的输入项。</FieldDescription>}
        </> : <FieldDescription>{runInputSummaryTitle === "所选数据集基准快照" ? "尚无批量数据集快照；可先配置批量参数并提交。" : "尚无保存运行输入；可先补充工况并预检。"}</FieldDescription>}
      </Block>
    </div> : <>
    {candidate ? <Block icon="calc/selection" title={candidate.title}><Groups groups={candidate.groups} /></Block>
      : selection ? <Block icon="object/section" title={selection.title}>
        {selection.fields?.length && document
          ? <div className="inspector-fields">{selection.fields.map((spec) => <DomainNumber key={spec.path} spec={spec} document={document} scope={scopeOf(spec.path)} readOnly={historical} />)}</div>
          : <Groups groups={selection.groups} />}
      </Block> : null}
    <Disclosure className="inspector-calculation-meta" title={<span>{method.kind || '本次计算'} · 方法信息</span>}>
      <dl className="inspector-list">
        <div title={`${method.name} ${method.version} · ${method.run}`}><dt>方法</dt><dd>{method.name} {method.version}</dd></div>
        <div><dt>状态</dt><dd>{method.run}</dd></div>
        <div><dt>运行位置</dt><dd><StudySolverLocation activeRun={activeRun} /></dd></div>
      </dl>
    </Disclosure>
    {document && (
      <Accordion
        type="multiple"
        value={openGroups}
        onValueChange={setOpenGroups}
        className="inspector-input-accordion"
      >
        <AccordionItem value="conditions" id="inspector-conditions">
          <AccordionTrigger className="inspector-accordion-trigger">工况</AccordionTrigger>
          <AccordionContent forceMount aria-label="工况">
            <div className="inspector-conditions">
              <ConditionsInputs document={document} historical={historical} tab="inputs" onSelect={() => {}} />
            </div>
          </AccordionContent>
        </AccordionItem>
        {document.cable_types.length > 0 && (
          <AccordionItem value="cable-rating" id="inspector-cable-rating">
            <AccordionTrigger className="inspector-accordion-trigger">型号额定参数</AccordionTrigger>
            <AccordionContent forceMount aria-label="型号额定参数">
              <div className="inspector-fields inspector-cable-fields">
                {document.cable_types.flatMap((cable) => [
                  <DomainNumber
                    key={cable.id + "/u0"}
                    document={document}
                    scope="cable"
                    readOnly={historical}
                    spec={{
                      path: pointer("cable_types", cable.id, "rating", "u0"),
                      label: entityLabel(document, cable.id) + " · U₀",
                      unit: "kV",
                      scale: 0.001,
                      precision: 1,
                      min: 0,
                      required: true,
                    }}
                  />,
                  <DomainNumber
                    key={cable.id + "/temperature"}
                    document={document}
                    scope="cable"
                    readOnly={historical}
                    spec={{
                      path: pointer(
                        "cable_types",
                        cable.id,
                        "rating",
                        "max_conductor_temperature",
                        "normal",
                      ),
                      label: "导体正常温限",
                      unit: "°C",
                      offset: -273.15,
                      precision: 1,
                      min: -273.15,
                      minExclusive: true,
                      required: true,
                    }}
                  />,
                ])}
              </div>
            </AccordionContent>
          </AccordionItem>
        )}
      </Accordion>
    )}
    {/* 历史工况输入按需核验：读取中或核验失败时明确呈现状态，绝不回退基础模型；仅无领域模型的研究渲染方法工况。 */}
    {!document && historical && inputStatus === "loading" && (
      <LoadingState title="正在读取该工况保存输入" />
    )}
    {!document && historical && inputStatus === "unavailable" && (
      <ErrorState
        title="该工况输入未取得"
        description="保存工况输入缺失或未通过摘要核验，不显示基础模型替代。"
        action={onRetryInput && <Button variant="outline" size="compact" onClick={onRetryInput}>重新读取</Button>}
      />
    )}
    {!document && (!historical || inputStatus === "no_domain") && (
      <div className="inspector-conditions"><StudyCrossingInputs historical={historical} /></div>
    )}
    {document && <div className="inspector-layers"><span>敷设参数</span><Button size="compact" variant="ghost" onClick={() => setSection(true)}>{historical?'查看':'编辑'}</Button></div>}
    <Dialog open={section} onOpenChange={setSection} title="编辑工程模型" description="坐标与介质修改进入输入草稿；独立研究只保存到本研究，工程共用输入保存后影响相关研究。" initialFocus="form">
      <div role="tablist" aria-label="模型参数"><Button variant={sectionTab==='coordinates'?'primary':'ghost'} onClick={()=>setSectionTab('coordinates')}>坐标与尺寸</Button><Button variant={sectionTab==='media'?'primary':'ghost'} onClick={()=>setSectionTab('media')}>介质参数</Button></div>
      {section && <SectionInputs tab={sectionTab} document={document} historical={historical} onSelect={()=>{}} />}
    </Dialog>
    {document && <div className="inspector-layers"><span>分层参数</span><Button size="compact" variant="ghost" onClick={() => setLayers(true)}>{historical?'查看':'编辑'}</Button></div>}
    <Dialog open={layers} onOpenChange={setLayers} title="电缆分层" initialFocus="form">
      {layers && <CableInputs tab="layers" document={document} historical={historical} onSelect={() => {}} />}
    </Dialog>
    {relationPanel && <Block icon="object/study" title="关联" aside={<Button size="compact" variant="ghost" aria-expanded={relations} onClick={()=>setRelations(value=>!value)}>{relations ? '收起' : '查看关联'}</Button>}>{relations && relationPanel}</Block>}
    </>}
  </aside>;
}
