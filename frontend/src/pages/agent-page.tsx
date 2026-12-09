import { Link, useSearch } from '@tanstack/react-router';
import { CatalogShell, usePageTheme } from '@/components/catalog-shell';
import { PageHeader } from '@/components/page-layout';
import { StatusMark, type StatusKind } from '@/components/status-mark';
import { Button } from '@/components/ui/button';
import { AgentEmbed, useAgentSidecarStatus, type AgentObjectKind } from '@/features/agent/agent-embed';

const asObjectKind = (value: string | null): AgentObjectKind | undefined =>
  value === 'project' || value === 'type' || value === 'study' ? value : undefined;

/**
 * The Agent workspace: a compact page header carrying the single entry to the model settings, and the
 * conversation itself in the frame below it. The platform's own navigation stays where it is.
 */
export function AgentPage() {
  const { theme } = usePageTheme();
  const search = useSearch({ strict: false }) as { workspace?: string; study?: string; task?: string };
  const status = useAgentSidecarStatus();
  const agent = status.data?.agent;
  // The object kind and label come from the entry that opened the page; nothing here guesses them.
  const entry = new URLSearchParams(window.location.search);
  const objectKind = asObjectKind(entry.get('kind'));
  const objectTitle = entry.get('context') || undefined;

  const modelState: StatusKind = status.isPending ? 'running' : status.isError ? 'error' : agent?.configured ? 'current' : 'draft';
  const modelLabel = modelState === 'running' ? '正在连接 Agent'
    : modelState === 'error' ? 'Agent 对话服务未连接'
      : agent?.configured ? `模型 ${agent.model || '未声明'}` : '模型未配置';

  return (
    <CatalogShell title="Agent" hideTopbar>
      <div className="agent-page" data-page="agent">
        <PageHeader
          topbar
          headingAs="h1"
          title="Agent"
          description="交办任务、阅读结论、审阅改动。对话绑定当前工程、型号或研究；只读查询自动执行，写入、重算与批准一律由你确认。"
          status={<StatusMark kind={modelState} label={modelLabel} detail={status.isError ? status.error.message : agent?.configured ? undefined : agent?.hint} />}
          actions={
            <Button asChild variant="outline" size="compact">
              <Link to="/settings" search={{ theme, section: 'ai' }}>AI 模型设置</Link>
            </Button>
          }
        />
        <AgentEmbed
          key={`${search.workspace || 'all'}/${search.study || ''}/${search.task || ''}`}
          theme={theme}
          workspaceId={search.workspace}
          studyId={search.study}
          sessionId={search.task}
          objectKind={objectKind}
          objectTitle={objectTitle}
        />
      </div>
    </CatalogShell>
  );
}
