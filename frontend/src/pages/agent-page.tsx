import { useSearch } from '@tanstack/react-router';
import { usePageTheme } from '@/components/catalog-shell';
import { AgentEmbed } from '@/features/agent/agent-embed';

export function AgentPage() {
  const { theme } = usePageTheme();
  const search = useSearch({ from: '/agent' });

  return (
    <main className="agent-page" data-page="agent" aria-label="Agent">
      <AgentEmbed
        key={`${search.workspace || 'all'}/${search.study || ''}/${search.task || ''}`}
        theme={theme}
        workspaceId={search.workspace}
        studyId={search.study}
        sessionId={search.task}
        objectKind={search.kind}
        objectTitle={search.context}
      />
    </main>
  );
}
