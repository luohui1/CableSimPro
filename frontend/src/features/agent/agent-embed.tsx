import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { InlineEmpty } from '@/components/states';
import { Icon } from '@/components/icon';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { FieldDescription, FieldError } from '@/components/ui/field';
import { AGENT_MESSAGE_SOURCE as SOURCE, readAgentMessage, refreshAgentFacts } from '@/lib/agent-cache';
import { message as errorMessage } from '@/api/client';
import plotModule from 'uplot/dist/uPlot.esm.js?url';
import plotStyles from 'uplot/dist/uPlot.min.css?url&no-inline';
import './agent.css';

const PAGE = '/agent-app/fusion.html';
type Theme = 'light' | 'dark';
interface SidecarStatus { agent: { configured: boolean; model?: string; provider?: string; hint?: string } }
interface SidecarError extends Error { starting?: boolean }

/** Which saved object the conversation is anchored to. Never guessed: the page that opens the panel says so. */
export type AgentObjectKind = 'project' | 'type' | 'study';

export type AgentActiveRunMeta = {
  studyTitle?: string;
  modelLabel?: string;
  module: string;
  moduleLabel: string;
  runId: string;
  sequence: number | null;
  caseId: string;
  caseLabel?: string;
  isHistorical: boolean;
};

export type AgentExplainRequest = {
  id: string;
  runId: string;
  sequence: number | null;
  isHistorical: boolean;
  caseId: string;
  caseLabel: string;
  metricName: string;
  valueText: string;
  unit: string;
  prompt: string;
};

async function sidecarStatus(signal?: AbortSignal): Promise<SidecarStatus> {
  const response = await fetch('/agent-sidecar/api/status', { signal }).catch(() => null);
  if (!response) throw new Error('连不上本平台的服务，请确认它仍在运行，再重试。');
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const raw = typeof body?.error?.message === 'string' ? body.error.message : '';
    const clean = !raw || /studio\/README\.md|release\.toml|enabled\s*=/.test(raw)
      ? 'Agent 对话服务尚未启用，启动对话服务后即可直接对话。'
      : raw;
    const error: SidecarError = new Error(clean);
    error.starting = body?.error?.code === 'SIDECAR_STARTING';
    throw error;
  }
  const page = await fetch(PAGE, { method: 'HEAD', signal }).catch(() => null);
  if (!page?.ok) throw new Error('Agent 对话界面尚未准备好。请重新运行启动器，完成界面构建后重试。');
  return body as SidecarStatus;
}

export const useAgentSidecarStatus = () => useQuery({
  queryKey: ['agent-sidecar-status'],
  queryFn: ({ signal }) => sidecarStatus(signal),
  retry: (failureCount, error) => Boolean((error as SidecarError)?.starting) && failureCount < 60,
  retryDelay: 500,
  // A cheap local probe: a model configured in the settings page must not read as "未配置" for half a minute.
  staleTime: 5_000,
  refetchOnMount: 'always',
});

export type AgentChatContext = {
  workspace_id: string;
  study_id?: string;
  label?: string;
  run_id?: string;
  case_id?: string;
};

export function buildAgentChatContext({
  workspaceId,
  studyId,
  context,
  runId,
  caseId,
}: {
  workspaceId?: string;
  studyId?: string;
  context?: string;
  runId?: string;
  caseId?: string;
}): AgentChatContext | undefined {
  if (!workspaceId) return undefined;
  return {
    workspace_id: workspaceId,
    ...(studyId ? { study_id: studyId } : {}),
    ...(context ? { label: context } : {}),
    ...(runId ? { run_id: runId } : {}),
    ...(caseId ? { case_id: caseId } : {}),
  };
}

export function buildAgentEmbedQuery({
  theme,
  workspaceId,
  studyId,
  context,
  compact = false,
  activeRun,
  objectKind,
  objectTitle,
}: {
  theme: Theme;
  workspaceId?: string;
  studyId?: string;
  context?: string;
  compact?: boolean;
  activeRun?: AgentActiveRunMeta;
  objectKind?: AgentObjectKind;
  objectTitle?: string;
}): URLSearchParams {
  const query = new URLSearchParams({ theme, plotModule, plotStyles });
  if (workspaceId) query.set('workspace', workspaceId);
  if (studyId) query.set('study', studyId);
  if (context) query.set('context', context);
  if (compact) query.set('compact', '1');
  if (objectKind) query.set('objectKind', objectKind);
  if (objectTitle) query.set('objectTitle', objectTitle);
  if (activeRun?.module) query.set('module', activeRun.module);
  if (activeRun?.runId) query.set('run', activeRun.runId);
  if (activeRun?.caseId) query.set('case', activeRun.caseId);
  if (activeRun?.isHistorical) query.set('historical', '1');
  return query;
}

/** One conversation implementation, used both by Agent mode and by the workbench's contextual panel. */
export function AgentEmbed({
  theme,
  workspaceId,
  studyId,
  context,
  compact = false,
  sessionId,
  activeRun,
  explainRequest,
  onClearExplain,
  objectKind,
  objectTitle,
}: {
  theme: Theme;
  workspaceId?: string;
  studyId?: string;
  context?: string;
  compact?: boolean;
  sessionId?: string;
  activeRun?: AgentActiveRunMeta;
  explainRequest?: AgentExplainRequest | null;
  onClearExplain?: () => void;
  objectKind?: AgentObjectKind;
  objectTitle?: string;
}) {
  const navigate = useNavigate();
  const queries = useQueryClient();
  const frame = useRef<HTMLIFrameElement>(null);
  const status = useAgentSidecarStatus();
  const [copiedId, setCopiedId] = useState('');
  const [copyFailedId, setCopyFailedId] = useState('');
  const storageKey = `cablesim.agent.navigation:${workspaceId || 'all'}:${studyId || ''}`;
  const [activeSession, setActiveSession] = useState<string | undefined>(() => {
    let last = sessionId;
    try { last ||= sessionStorage.getItem(storageKey) || undefined; } catch { /* Navigation preferences are optional. */ }
    return last;
  });
  // Theme and active-run updates travel as messages, so a running conversation is never reloaded unnecessarily.
  const [src, setSrc] = useState(() => {
    const query = buildAgentEmbedQuery({ theme, workspaceId, studyId, context, compact, activeRun, objectKind, objectTitle });
    return `${PAGE}?${query}${activeSession ? `#/chat/${encodeURIComponent(activeSession)}` : ''}`;
  });
  const syncFrameState = () => {
    const win = frame.current?.contentWindow;
    if (!win) return;
    win.postMessage({ source: SOURCE, type: 'theme', theme }, window.location.origin);
    win.postMessage({
      source: SOURCE,
      type: 'active-run',
      workspaceId,
      studyId,
      context,
      objectKind,
      objectTitle,
      studyTitle: activeRun?.studyTitle,
      modelLabel: activeRun?.modelLabel,
      activeRun,
    }, window.location.origin);
  };
  useEffect(syncFrameState, [
    theme,
    status.isSuccess,
    workspaceId,
    studyId,
    context,
    objectKind,
    objectTitle,
    activeRun?.studyTitle,
    activeRun?.modelLabel,
    activeRun?.module,
    activeRun?.moduleLabel,
    activeRun?.runId,
    activeRun?.sequence,
    activeRun?.caseId,
    activeRun?.caseLabel,
    activeRun?.isHistorical,
  ]);

  const sendExplain = useMutation({
    retry: false,
    mutationFn: async (request: AgentExplainRequest) => {
      // The card shows one saved run; the request must answer THAT run even if the workbench has since
      // selected another one. Never fall back to the currently selected run.
      const chatContext = buildAgentChatContext({
        workspaceId,
        studyId,
        context,
        runId: request.runId,
        caseId: request.caseId,
      });
      const response = await fetch('/agent-sidecar/api/chat/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          session: activeSession,
          text: request.prompt,
          context: chatContext,
        }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(body?.error?.message || `发送未成功（${response.status}）`);
      }
      return body as { session: string; accepted: string };
    },
    onSuccess: (reply) => {
      if (reply?.session) {
        setActiveSession(reply.session);
        try { sessionStorage.setItem(storageKey, reply.session); } catch { /* Optional storage. */ }
        const query = buildAgentEmbedQuery({ theme, workspaceId, studyId, context, compact, activeRun, objectKind, objectTitle });
        setSrc(`${PAGE}?${query}#/chat/${encodeURIComponent(reply.session)}`);
      }
      onClearExplain?.();
    },
  });

  useEffect(() => {
    const listen = (event: MessageEvent) => {
      const message = readAgentMessage(event, frame.current?.contentWindow || null, window.location.origin);
      if (!message) return;
      if (message.type === 'session') {
        setActiveSession(message.session || undefined);
        try {
          if (message.session) sessionStorage.setItem(storageKey, message.session);
          else sessionStorage.removeItem(storageKey);
        } catch { /* Navigation preferences are optional. */ }
        return;
      }
      if (message.type === 'changed') { void refreshAgentFacts(queries, message.workspace); return; }
      const match = /^cablesim:([a-z_]+)\/([^?]+)(?:\?(.*))?$/.exec(message.href);
      if (!match) return;
      let id: string;
      try { id = decodeURIComponent(match[2]); } catch { return; }
      const query = new URLSearchParams(match[3] || '');
      if (['study', 'study_comparison', 'project', 'type', 'type_rating', 'delivery'].includes(match[1]))
        void refreshAgentFacts(queries, ['project', 'type', 'type_rating'].includes(match[1]) ? id : query.get('workspace') || undefined);
      if (match[1] === 'agent') {
        const kind = query.get('kind');
        if (kind === 'project' || kind === 'type' || kind === 'study') void navigate({to:'/agent',
          search:{theme, workspace:id, kind, context:query.get('context') || undefined, study:query.get('study') || undefined}});
      }
      else if (match[1] === 'study') void navigate({ to: '/studies/$sid', params: { sid: id }, search: { theme, workspace: query.get('workspace') || '', run: query.get('run') || '', delivery: '' } });
      else if (match[1] === 'study_comparison') void navigate({ to: '/studies/$sid/$module/$tab', params: { sid: id, module: 'method-compare', tab: 'results' }, search: { theme, workspace: query.get('workspace') || '', compare: query.get('compare') || '', run: '', delivery: '' } });
      else if (match[1] === 'project') void navigate({ to: '/studies', search: { theme, workspace: id } });
      else if (match[1] === 'type') void navigate({ to: '/types/$wid/$module/$tab', params: { wid: id, module: 'structure', tab: 'section' }, search: { theme } });
      else if (match[1] === 'type_rating') void navigate({ to: '/types/$wid/$module/$tab', params: { wid: id, module: 'rating-table', tab: 'results' }, search: { theme, run: query.get('run') || undefined } });
      else if (match[1] === 'cable_version') void navigate({ to: '/resources/cables', search: { theme, item: id } });
      else if (match[1] === 'asset') {
        const group = query.get('group');
        if (group === 'materials' || group === 'templates' || group === 'standards')
          void navigate({ to: '/resources/$group', params: { group }, search: { theme, item: id } });
      }
      else if (match[1] === 'document') void navigate({ to: '/resources/cables/imports', search: { theme, document: id } });
      else if (match[1] === 'delivery') void navigate({ to: '/deliveries', search: { theme, workspace: query.get('workspace') || '', delivery: id } });
      else if (match[1] === 'settings') void navigate({ to: '/settings', search: { theme, section: match[2] === 'model' ? 'ai' : undefined } });
      else if (match[1] === 'inbox') void navigate({ to: '/inbox', search: { theme } });
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, [navigate, queries, theme, storageKey]);

  const sidecarReady = status.isSuccess && status.data?.agent.configured === true;
  // Copying reports success only once the clipboard promise has settled.
  async function copyExplain(request: AgentExplainRequest) {
    setCopyFailedId('');
    try {
      await navigator.clipboard.writeText(request.prompt);
      setCopiedId(request.id);
    } catch {
      setCopyFailedId(request.id);
    }
  }

  return (
    <>
      {explainRequest && (
        <Card
          className="agent-explain-card"
          aria-label="Agent 解释请求"
          data-run-id={explainRequest.runId || undefined}
          data-case-id={explainRequest.caseId || undefined}
        >
          <CardHeader>
            <CardTitle>{explainRequest.metricName}</CardTitle>
            <CardDescription>
              {explainRequest.sequence !== null
                ? `第 ${explainRequest.sequence} 次运行${explainRequest.isHistorical ? '（历史）' : ''}`
                : explainRequest.isHistorical
                  ? '历史运行（序号未提供）'
                  : '当前运行'}
              {explainRequest.caseLabel ? ` · ${explainRequest.caseLabel}` : ''}
            </CardDescription>
          </CardHeader>
          <CardContent className="agent-explain-body">
            <p className="agent-explain-value">
              {explainRequest.valueText}
              {explainRequest.unit && explainRequest.unit !== '—' ? ` ${explainRequest.unit}` : ''}
            </p>
            {sendExplain.error && (
              <FieldError className="field-error">
                {errorMessage(sendExplain.error)}
              </FieldError>
            )}
            {!sidecarReady && !status.isPending && (
              <FieldDescription className="agent-explain-status">
                Agent 对话服务未就绪；本机计算、型号和报告不受影响。
              </FieldDescription>
            )}
          </CardContent>
          <CardFooter className="agent-explain-actions">
            {sidecarReady && (
              <Button
                size="compact"
                variant="outline"
                loading={sendExplain.isPending}
                onClick={() => sendExplain.mutate(explainRequest)}
              >
                发送给 Agent
              </Button>
            )}
            <Button
              size="compact"
              variant="ghost"
              disabled={copiedId === explainRequest.id}
              onClick={() => void copyExplain(explainRequest)}
            >
              {copiedId === explainRequest.id ? '已复制提问' : copyFailedId === explainRequest.id ? '复制失败，请手动选择' : '复制提问'}
            </Button>
            {onClearExplain && (
              <Button size="compact" variant="ghost" onClick={onClearExplain}>
                收起
              </Button>
            )}
          </CardFooter>
        </Card>
      )}
      {status.isPending ? (
        <InlineEmpty title="正在连接 Agent" />
      ) : status.isError ? (
        <Alert variant="destructive" role="alert" icon={<Icon name="status/error" />}
          action={<Button size="compact" variant="outline" onClick={() => void status.refetch()}>重新连接</Button>}>
          <AlertDescription>
            <strong className="agent-connection-title">Agent 对话服务未连接</strong>
            <span className="agent-connection-detail">{status.error.message}</span>
          </AlertDescription>
        </Alert>
      ) : (
        <iframe
          ref={frame}
          className="agent-embed"
          title={compact ? '当前对象的 Agent 对话' : 'Agent 对话'}
          src={src}
          onLoad={syncFrameState}
        />
      )}
    </>
  );
}
