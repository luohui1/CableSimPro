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
  return (
    <section
      className="agent-panel"
      aria-label="Agent"
      data-active-run-id={activeRun?.runId || undefined}
      data-active-case-id={activeRun?.caseId || undefined}
      data-active-module={activeRun?.module || undefined}
      data-active-historical={activeRun?.isHistorical ? 'true' : undefined}
    >
      <span className="sr-only" role="status">{activeSummary || context}</span>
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
