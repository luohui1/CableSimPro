import { usePageTheme } from '@/components/catalog-shell';
import { StatusMark, type StatusKind } from '@/components/status-mark';
import {
  AgentEmbed,
  useAgentSidecarStatus,
  type AgentActiveRunMeta,
  type AgentExplainRequest,
  type AgentObjectKind,
} from './agent-embed';

/**
 * The workbench uses the same conversation and approval flow as Agent mode. The narrow panel keeps the
 * bound object and the model state in one visible line, then gives the rest to the conversation.
 */
export function AgentPanel({
  workspaceId,
  studyId,
  context,
  activeRun,
  activeSummary,
  explainRequest,
  onClearExplain,
  objectKind,
  objectTitle,
}: {
  workspaceId: string;
  studyId?: string;
  context: string;
  activeRun?: AgentActiveRunMeta;
  activeSummary?: string;
  explainRequest?: AgentExplainRequest | null;
  onClearExplain?: () => void;
  objectKind?: AgentObjectKind;
  objectTitle?: string;
}) {
  const { theme } = usePageTheme();
  const status = useAgentSidecarStatus();
  const agent = status.data?.agent;
  const mark: StatusKind = status.isPending ? 'running' : status.isError ? 'error' : agent?.configured ? 'current' : 'draft';
  const modelLabel = mark === 'running' ? '正在连接 Agent'
    : mark === 'error' ? 'Agent 对话服务未连接'
      : agent?.configured ? `模型 ${agent.model || '未声明'}` : '模型未配置';
  const summary = activeSummary || objectTitle || context;
  return (
    <section
      className="agent-panel"
      aria-label="Agent"
      data-active-run-id={activeRun?.runId || undefined}
      data-active-case-id={activeRun?.caseId || undefined}
      data-active-module={activeRun?.module || undefined}
      data-active-historical={activeRun?.isHistorical ? 'true' : undefined}
    >
      <div className="agent-panel-head">
        <StatusMark kind={mark} label={modelLabel} />
        <span className="agent-panel-model" title={summary}>{summary}</span>
      </div>
      <AgentEmbed
        key={`${workspaceId}/${studyId || ''}`}
        theme={theme}
        workspaceId={workspaceId}
        studyId={studyId}
        context={context}
        compact
        activeRun={activeRun}
        explainRequest={explainRequest}
        onClearExplain={onClearExplain}
        objectKind={objectKind}
        objectTitle={objectTitle}
      />
    </section>
  );
}
