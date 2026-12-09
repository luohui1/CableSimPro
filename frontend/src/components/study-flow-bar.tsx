import { Icon } from "./icon";
import { TraceDisclosure } from "./trace-disclosure";
import { Button } from "./ui/button";
import { FieldDescription } from "./ui/field";
import { Tooltip } from "./ui/tooltip";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Badge } from "./ui/badge";
import { Toolbar } from "./toolbar";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card";
import { Table, TableBody, TableCell, TableRow } from "./ui/table";
import { EmptyState } from "./states";
import type { RunSnapshotSummary } from "@/lib/study-active-run";
import type { StudyFlowStep } from "@/lib/study-flow-steps";
import "./study-flow-bar.css";

export function StudyFlowBar({
  steps,
  mode = "result",
  onModeChange,
  reportDisabledReason,
  onSelectStep,
  onFocusMissing,
}: {
  steps: readonly StudyFlowStep[];
  mode?: "input" | "result" | "report";
  onModeChange?: (mode: "input" | "result" | "report") => void;
  reportDisabledReason?: string;
  onSelectStep: (step: StudyFlowStep) => void;
  onFocusMissing?: (path: string, calculationModule?: string) => void;
}) {
  const missingSteps = steps.filter((step) => step.missingCount > 0);
  const totalMissing = missingSteps.reduce(
    (sum, step) => sum + step.missingCount,
    0,
  );
  const firstMissingStep = missingSteps.find((step) => step.firstMissingPath);
  const firstMissingPath = firstMissingStep?.firstMissingPath;
  const firstMissingModule = firstMissingStep?.firstMissingModule;

  return (
    <Toolbar className="study-flow-bar" label="研究流程步骤">
      <Tabs value={mode} onValueChange={next => onModeChange?.(next as typeof mode)}>
        <TabsList aria-label="研究工作模式">
          <TabsTrigger value="input">输入建模</TabsTrigger>
          <TabsTrigger value="result">计算结果</TabsTrigger>
          <TabsTrigger value="report" disabled={!!reportDisabledReason} title={reportDisabledReason}>正式计算书</TabsTrigger>
        </TabsList>
      </Tabs>
      {mode === 'input' && <Toolbar label="输入对象">
        {steps.filter(step => ['cable', 'section', 'conditions'].includes(step.id)).map(step =>
          <Button key={step.id} data-step={step.id} size="compact" variant={step.active ? 'outline' : 'ghost'}
            aria-current={step.active ? 'step' : undefined} onClick={() => onSelectStep(step)}>{step.label}</Button>)}
      </Toolbar>}
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button size="compact" variant="ghost" className="ml-auto">
          研究流程 <Icon name="action/chevron-down" />
        </Button></DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {steps.map(step => <DropdownMenuItem key={step.id} data-step={step.id} onSelect={() => onSelectStep(step)}>
            {step.label}<Badge variant={step.missingCount ? 'warning' : 'outline'} className="ml-auto">
              {step.missingCount ? '缺 ' + step.missingCount + ' 项' : step.statusText}
            </Badge>
          </DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>
      {totalMissing > 0 && firstMissingPath && onFocusMissing &&
        <Button size="compact" variant="outline" onClick={() => onFocusMissing(firstMissingPath, firstMissingModule)}>
          前往填写（缺 {totalMissing} 项）
        </Button>}
    </Toolbar>
  );
}

export function RunSnapshotSummaryCard({
  summary,
  onReturnToLatest,
}: {
  summary: RunSnapshotSummary;
  onReturnToLatest?: () => void;
}) {
  return (
    <Card aria-label="历史运行输入快照">
      <CardHeader>
        <CardTitle>{summary.sequence !== null ? `第 ${summary.sequence} 次运行输入快照` : "该运行当时的输入快照"}
          {summary.caseLabel && ' · ' + summary.caseLabel}</CardTitle>
        <CardDescription>{[summary.createdText, summary.methodName, summary.methodVersion].filter(Boolean).join(' · ')}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3">
        {summary.inputStatus === "loading" || summary.inputStatus === "unavailable"
          ? <FieldDescription role="status">{summary.inputStatus === "loading" ? "正在读取该工况保存输入…" : "该工况输入未取得"}</FieldDescription>
          : summary.items.length ? <Table aria-label="运行快照输入"><TableBody>{summary.items.map(item =>
            <TableRow key={item.label}><TableCell>{item.label}</TableCell><TableCell>{item.value}</TableCell></TableRow>
          )}</TableBody></Table> : <FieldDescription>可在运行记录核对完整快照。</FieldDescription>}
        {summary.inputDigest && <TraceDisclosure rows={[{label: "输入校验码", value: summary.inputDigest, mono: true}]} />}
        {onReturnToLatest && <Button size="compact" variant="outline" className="w-fit" onClick={onReturnToLatest}>回到最新</Button>}
      </CardContent>
    </Card>
  );
}

export function StudyNextSteps({
  reportDisabledReason,
  onReport,
  onSweep,
  onCompare,
}: {
  reportDisabledReason?: string;
  onReport: () => void;
  onSweep?: () => void;
  onCompare?: () => void;
}) {
  const reportBtn = (
    <Button
      size="compact"
      variant="outline"
      disabled={!!reportDisabledReason}
      onClick={onReport}
    >
      <Icon name="result/report" />
      出计算书
    </Button>
  );
  return (
    <Toolbar label="下一步操作" className="flex-wrap">
      <FieldDescription>下一步</FieldDescription>
        {reportDisabledReason ? (
          <Tooltip content={reportDisabledReason}>
            <span className="command-disabled">{reportBtn}</span>
          </Tooltip>
        ) : (
          reportBtn
        )}
        {onSweep && (
          <Button size="compact" variant="outline" onClick={onSweep}>
            <Icon name="calc/sweep" />
            参数扫描
          </Button>
        )}
        {onCompare && (
          <Button size="compact" variant="outline" onClick={onCompare}>
            <Icon name="module/method-compare" />
            对比运行
          </Button>
        )}
    </Toolbar>
  );
}

export function StudyStartGuide({
  title = "尚无载流量运行",
  guideEnabled,
  steps,
  onInspectSection,
  onInspectConditions,
  onInspectMethod,
  onDismissGuide,
}: {
  title?: string;
  guideEnabled: boolean;
  steps: readonly StudyFlowStep[];
  onInspectSection: () => void;
  onInspectConditions: () => void;
  onInspectMethod: () => void;
  onDismissGuide: () => void;
}) {
  if (!guideEnabled) {
    return (
      <EmptyState title={title} description="核对输入后点击顶栏“预检并运行”。" />
    );
  }
  const byId = new Map(steps.map((step) => [step.id, step]));
  const modelMissing =
    (byId.get("cable")?.missingCount || 0) +
    (byId.get("section")?.missingCount || 0);
  const condMissing = byId.get("conditions")?.missingCount || 0;
  const calcMissing = byId.get("calculation")?.missingCount || 0;
  const actions = [
    {label: "核对型号与敷设", detail: modelMissing ? `待补齐 ${modelMissing} 项电缆或截面几何参数。` : "确认电缆分层尺寸、埋深与回路排布。", action: "查看敷设截面", select: onInspectSection},
    {label: "确认环境与负荷工况", detail: condMissing ? `待补齐 ${condMissing} 项环境或负荷条件。` : "核对介质热阻率、环境温度与回路电流。", action: "填写工况", select: onInspectConditions},
    {label: "预检并计算交付", detail: calcMissing ? `方法参数缺 ${calcMissing} 项。` : "核对方法参数后预检并运行。", action: "核对方法参数", select: onInspectMethod},
  ];
  return <Card aria-label="开始研究引导">
    <CardHeader><Toolbar label="研究引导">
      <CardTitle>{title}</CardTitle><Button className="ml-auto" size="compact" variant="ghost" onClick={onDismissGuide}>关闭引导</Button>
    </Toolbar></CardHeader>
    <CardContent><Table aria-label="研究准备"><TableBody>{actions.map(item => <TableRow key={item.label}>
      <TableCell>{item.label}</TableCell><TableCell>{item.detail}</TableCell>
      <TableCell><Button size="compact" variant="outline" onClick={item.select}>{item.action}</Button></TableCell>
    </TableRow>)}</TableBody></Table></CardContent>
  </Card>;
}
