import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { StudyRow } from "@/api/research";
import { deliveries } from "@/api/delivery";
import { optionalRecord, text } from "@/api/client";
import { projectStudiesQuery, methodCardsQuery } from '@/lib/study-queries';
import { entityLabel, type DomainDocument } from "@/lib/domain-fields";
import { significantNumber, formatDateTime } from "@/lib/format";
import { rootModule, studyEntryTab } from "@/lib/study-config";
import { driverViews } from "./study-workbench-config";
import { Button } from "./ui/button";
import {studyPresentation, type StudyPresentation} from './study-status';
import { pinnedSolverCapability } from '@/lib/solver-location';
import { WorkspaceSidebarGroup, WorkspaceSidebarRow, WorkspaceSidebarRowContent, WorkspaceSidebarStatus } from './workspace-sidebar';
import './workbench-inspector.css';

type Theme = "light" | "dark";
type Plugin = Record<string, unknown>;

/** 计算的图标与类型名：驱动方式（选型、扫描、批量、对比）由宿主决定，单次计算按插件声明的分析类型与运行位置。 */
export function calculationKind(study: StudyRow, catalog: Plugin[]) {
  const kind = text(optionalRecord(study.definition.driver).kind);
  const pin = optionalRecord(study.definition.method);
  const plugin = catalog.find((row) => text(optionalRecord(row.method).plugin_id) === text(pin.plugin_id));
  const capability = pinnedSolverCapability(pin, catalog);
  const hpc = capability?.solver === 'slurm';
  const icon = driverViews[kind]?.icon || (hpc || text(capability?.analysis) === "transient" ? "calc/thermal-field" : text(capability?.analysis) === "geometry" ? "object/section" : "calc/ampacity");
  // 能力标题里的括注（标准条款、适用场景）留给方法页，列表只用主名
  return { icon, label: driverViews[kind]?.label || study.task,
    methodName: text(plugin?.name) || text(pin.plugin_id), hpc, capability };
}

/** 运行状态：来自运行摘要，不读结果正文。有插件声明的关键结论时直接显示答案（如允许电流），否则显示状态点。 */
function RunDot({ study, state }: { study: StudyRow; state?: StudyPresentation }) {
  const latest = optionalRecord(study.raw.latest_run);
  const shown = state || studyPresentation(study, latest.id ? latest : undefined);
  const kind = shown.code === 'current' ? 'current' : shown.code === 'outdated' ? 'stale' : shown.code === 'not_run' ? 'idle' : shown.mark;
  return <span className="explorer-state"><WorkspaceSidebarStatus kind={kind} label={shown.label} reason={shown.reason} /></span>;
}

/**
 * 单次计算：只有一个工况，单工况的试算才能代表这个研究。宿主的关键结论已按驱动方式投影
 * （选型取推荐候选，扫描、批量、对比不跨样本聚合），列表直接显示返回的结论。
 */
export const singleAnswer = (study: StudyRow) => !study.definition.driver?.kind || study.definition.driver.kind === "single";

/** 关键结论文字：数值 + 显示单位；多于一项时带名称（提示与表格）。 */
export function headlineText(value: unknown, limit = 3): string {
  return (Array.isArray(value) ? value : []).map(optionalRecord).filter((row) => typeof row.display_value === "number").slice(0, limit)
    .map((row) => `${limit > 1 ? text(row.title) + " " : ""}${significantNumber(row.display_value as number, 4)}${text(row.display_unit) ? " " + text(row.display_unit) : ""}`).join(" · ");
}

/**
 * 工程浏览器：侧栏右侧的第二层，只列本工程真实存在的对象。
 * 模型 = 工程模型里的敷设截面、电缆、负荷工况；研究 = 本工程的研究；交付 = 已封存的计算书。
 */
export function ProjectExplorer({ workspaceId, projectName, document, modelLabel = '模型', activeStudy, activeRow, activeState, activeModelSearch, view, theme, onCreate }: {
  workspaceId: string; projectName: string; document?: DomainDocument; modelLabel?: string; activeStudy: string; activeRow?: StudyRow; activeState?: StudyPresentation; activeModelSearch?: { run: string; case?: string }; view: string; theme: Theme; onCreate: () => void;
}) {
  const navigate = useNavigate();
  const [studiesExpanded,setStudiesExpanded] = useState(!activeRow);
  const [booksExpanded,setBooksExpanded] = useState(false);
  const studies = useQuery({...projectStudiesQuery(workspaceId),enabled:studiesExpanded || !activeRow});
  const catalog = useQuery(methodCardsQuery());
  const books = useQuery({ queryKey: ["deliveries", workspaceId], queryFn: ({ signal }) => deliveries(workspaceId, signal),enabled:booksExpanded });
  const rows = (studiesExpanded ? studies.data || (activeRow ? [activeRow] : []) : activeRow ? [activeRow] : studies.data || []).filter((row) => row.workspace === workspaceId);
  const current = activeRow || rows.find((row) => row.id === activeStudy) || rows[0];
  const plugins = (catalog.data || []).map(optionalRecord);
  const at = (study: StudyRow, module: string, tab: string, extra: Record<string, string> = {}) => ({
    to: "/studies/$sid/$module/$tab" as const, params: { sid: study.id, module, tab },
    search: { workspace: study.workspace, theme, run: "", delivery: "", ...extra },
  });
  const modelSearch = current?.id === activeStudy ? activeModelSearch : undefined;
  const calc = current ? rootModule(current.definition) : "";
  const head = projectName.split(" · ")[0];
  return <nav className="project-explorer" aria-label="工程浏览器">
    <header>
      <strong title={projectName}>{projectName}</strong>
    </header>
    {current && document && <WorkspaceSidebarGroup title={modelLabel}>
      {document.sections.map((section) => <WorkspaceSidebarRow key={section.id} asChild noStatus className="explorer-item" aria-current={view === "section" ? "true" : undefined} title={section.label || "敷设截面"}>
        <Link {...at(current, calc, studyEntryTab(calc), { view: "section", ...(modelSearch ? { run: modelSearch.run, ...(modelSearch.case ? { case: modelSearch.case } : {}) } : {}) })}>
          <WorkspaceSidebarRowContent icon="object/section" title={section.label || "敷设截面"} />
        </Link>
      </WorkspaceSidebarRow>)}
      {document.cable_types.map((cable) => <WorkspaceSidebarRow key={cable.id} asChild noStatus className="explorer-item" aria-current={view === "cable" ? "true" : undefined} title={cable.label}>
        <Link {...at(current, calc, studyEntryTab(calc), { view: "cable", ...(modelSearch ? { run: modelSearch.run, ...(modelSearch.case ? { case: modelSearch.case } : {}) } : {}) })}>
          <WorkspaceSidebarRowContent icon="object/cable" title={cable.label} />
        </Link>
      </WorkspaceSidebarRow>)}
      {document.load_cases.map((load) => {
        const label = entityLabel(document, load.id);
        return <WorkspaceSidebarRow key={load.id} asChild noStatus className="explorer-item" title={label}>
          <a href="#inspector-conditions"><WorkspaceSidebarRowContent icon="object/conditions" title={label} /></a>
        </WorkspaceSidebarRow>;
      })}
    </WorkspaceSidebarGroup>}
    <WorkspaceSidebarGroup title="研究" count={studies.data?.length} expanded={studiesExpanded} onToggle={()=>setStudiesExpanded(value=>!value)} action={{ label: '新建研究', onClick: onCreate }}>
      {studiesExpanded && studies.isFetching && <p className="workspace-sidebar-notice" role="status">正在读取本工程研究</p>}
      {studiesExpanded && studies.error && <p className="workspace-sidebar-notice">研究列表读取失败 <Button type="button" size="compact" variant="ghost" onClick={()=>void studies.refetch()}>重试</Button></p>}
      {rows.map((study) => {
        const module = rootModule(study.definition), kind = calculationKind(study, plugins);
        const name = head && study.title.startsWith(head + " · ") ? study.title.slice(head.length + 3) : study.title;
        return <WorkspaceSidebarRow key={study.id} asChild twoLine className="explorer-item explorer-calc" aria-current={study.id === activeStudy ? "page" : undefined} title={study.title}>
          <Link {...at(study, module, studyEntryTab(module))}>
            <WorkspaceSidebarRowContent icon={kind.icon} title={name} subtitle={`${kind.label}${kind.hpc ? " · 超算" : ""}`} status={<RunDot study={study} state={study.id===activeStudy ? activeState : undefined} />} />
          </Link>
        </WorkspaceSidebarRow>;
      })}
    </WorkspaceSidebarGroup>
    {current && <WorkspaceSidebarGroup title="交付" count={books.data?.length} expanded={booksExpanded} onToggle={()=>setBooksExpanded(value=>!value)}
      action={{ label: '新建交付', onClick: () => { void navigate(at(current, "report", "content")); } }}>
      {booksExpanded && books.isFetching && <p className="workspace-sidebar-notice" role="status">正在读取交付列表</p>}
      {booksExpanded && books.error && <p className="workspace-sidebar-notice">交付列表读取失败 <Button type="button" size="compact" variant="ghost" onClick={()=>void books.refetch()}>重试</Button></p>}
      {(booksExpanded ? books.data || [] : []).map((book) => {
        const title = `${book.kind === "specification" ? "规格书" : "计算书"} 第 ${book.version} 版`;
        return <WorkspaceSidebarRow key={book.id} asChild noStatus twoLine className="explorer-item" title={title}>
          <Link {...at(current, "report", "preview", { delivery: book.id })}>
            <WorkspaceSidebarRowContent icon="result/report" title={title} subtitle={formatDateTime(book.created)} />
          </Link>
        </WorkspaceSidebarRow>;
      })}
    </WorkspaceSidebarGroup>}
  </nav>;
}
