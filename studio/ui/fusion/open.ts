// The Agent page lives in a frame inside the old platform's page. A card cannot open the old workbench itself: it tells the page around it
// where to go, in the address form the sidecar gave (cablesim:study/<id>?workspace=…), and the old page turns that into its own route.
export const MESSAGE_SOURCE = 'cablesim-agent';

export interface HostActiveContext {
  workspaceId?: string;
  studyId?: string;
  label?: string;
  module?: string;
  runId?: string;
  caseId?: string;
  isHistorical?: boolean;
}

export interface FusionChatContext {
  workspace_id: string;
  study_id?: string;
  label?: string;
  run_id?: string;
  case_id?: string;
}

export function hostContextFromSearch(search: string): HostActiveContext {
  const query = new URLSearchParams(search);
  return {
    workspaceId: query.get('workspace') || undefined,
    studyId: query.get('study') || undefined,
    label: query.get('context') || undefined,
    module: query.get('module') || undefined,
    runId: query.get('run') || undefined,
    caseId: query.get('case') || undefined,
    isHistorical: query.get('historical') === '1',
  };
}

export function hostContextFromMessage(
  previous: HostActiveContext,
  message: Record<string, unknown>,
): HostActiveContext | undefined {
  if (message?.source !== MESSAGE_SOURCE || message.type !== 'active-run') return undefined;
  const activeRun =
    message.activeRun && typeof message.activeRun === 'object'
      ? (message.activeRun as Record<string, unknown>)
      : undefined;
  return {
    workspaceId:
      typeof message.workspaceId === 'string'
        ? message.workspaceId || undefined
        : previous.workspaceId,
    studyId:
      typeof message.studyId === 'string'
        ? message.studyId || undefined
        : previous.studyId,
    label:
      typeof message.context === 'string'
        ? message.context || undefined
        : previous.label,
    module:
      typeof activeRun?.module === 'string'
        ? activeRun.module || undefined
        : undefined,
    runId:
      typeof activeRun?.runId === 'string'
        ? activeRun.runId || undefined
        : undefined,
    caseId:
      typeof activeRun?.caseId === 'string'
        ? activeRun.caseId || undefined
        : undefined,
    isHistorical: activeRun?.isHistorical === true,
  };
}

export function toFusionChatContext(host: HostActiveContext): FusionChatContext | undefined {
  if (!host.workspaceId) return undefined;
  return {
    workspace_id: host.workspaceId,
    ...(host.studyId ? { study_id: host.studyId } : {}),
    ...(host.label ? { label: host.label } : {}),
    ...(host.runId ? { run_id: host.runId } : {}),
    ...(host.caseId ? { case_id: host.caseId } : {}),
  };
}

let currentHostContext: HostActiveContext = hostContextFromSearch(
  typeof window !== 'undefined' ? window.location.search : '',
);
const hostContextListeners = new Set<() => void>();

export const hostContextStore = {
  getState: (): HostActiveContext => currentHostContext,
  setState: (next: HostActiveContext): void => {
    currentHostContext = next;
    for (const listener of hostContextListeners) listener();
  },
  subscribe: (listener: () => void): (() => void) => {
    hostContextListeners.add(listener);
    return () => {
      hostContextListeners.delete(listener);
    };
  },
};

export function applyHostMessage(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const next = hostContextFromMessage(hostContextStore.getState(), raw as Record<string, unknown>);
  if (!next) return false;
  hostContextStore.setState(next);
  return true;
}

/** Reread saved platform facts after a human decision settles, including a lost or failed reply. */
export function notifyPlatformChanged(workspace?: string): void {
  window.parent.postMessage({ source: MESSAGE_SOURCE, type: 'changed', workspace }, window.location.origin);
}

export function useOpen(): (href: string) => void {
  return href => window.parent.postMessage({ source: MESSAGE_SOURCE, type: 'open', href }, window.location.origin);
}
