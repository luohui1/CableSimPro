import { usePageTheme } from '@/components/catalog-shell';
import {
  AgentEmbed,
  type AgentActiveRunMeta,
  type AgentExplainRequest,
} from './agent-embed';

/** The workbench uses the same pi conversation and approval flow as Agent mode. */
export function AgentPanel({
  workspaceId,
  studyId,
  context,
  activeRun,
  activeSummary,
  explainRequest,
  onClearExplain,
}: {
  workspaceId: string;
  studyId?: string;
  context: string;
  suggestions?: string[];
  activeRun?: AgentActiveRunMeta;
  activeSummary?: string;
  explainRequest?: AgentExplainRequest | null;
  onClearExplain?: () => void;
}) {
  const { theme } = usePageTheme();
  const dotClass = activeRun?.isHistorical
    ? 'is-running'
    : activeRun?.runId
      ? 'is-ok'
      : 'is-off';
  const summaryText = activeSummary || context;
  return (
    <section
      className="agent-panel"
      aria-label="Agent"
      data-active-run-id={activeRun?.runId || undefined}
      data-active-case-id={activeRun?.caseId || undefined}
      data-active-module={activeRun?.module || undefined}
      data-active-historical={activeRun?.isHistorical ? 'true' : undefined}
    >
      <header className="agent-panel-context" role="status">
        <span className={`status-dot ${dotClass}`} aria-hidden="true" />
        <span className="agent-panel-model">{summaryText}</span>
      </header>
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
      />
    </section>
  );
}
