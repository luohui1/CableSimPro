// The Agent page lives in a frame inside the old platform's page. A card cannot open the old workbench itself: it tells the page around it
// where to go, in the address form the sidecar gave (cablesim:study/<id>?workspace=…), and the old page turns that into its own route.
export const MESSAGE_SOURCE = 'cablesim-agent';

/** The object kinds the host can open the Agent on. A kind the host did not state stays unknown and is shown as such, never guessed. */
export type ActiveObjectKind = 'project' | 'type' | 'study';

const OBJECT_KINDS: readonly string[] = ['project', 'type', 'study'];

function asObjectKind(value: unknown): ActiveObjectKind | undefined {
  return typeof value === 'string' && OBJECT_KINDS.includes(value) ? (value as ActiveObjectKind) : undefined;
}

export interface HostActiveContext {
  workspaceId?: string;
  studyId?: string;
  label?: string;
  studyTitle?: string;
  modelLabel?: string;
  module?: string;
  moduleLabel?: string;
  runId?: string;
  sequence?: number;
  caseId?: string;
  caseLabel?: string;
  isHistorical?: boolean;
  /** Which object the host opened this page on: 工程, 型号设计 or 研究. */
  objectKind?: ActiveObjectKind;
  /** That object's own name, as the host names it (工程名, 型号名, 研究名). */
  objectTitle?: string;
}

/** What a saved run is called on screen. A record that gives no sequence is named as such; none is ever inferred. */
export interface SavedRunIdentity {
  runId?: string;
  sequence?: number;
  isHistorical?: boolean;
}

/**
 * The run's name in one line. Defined here, beside the context fields it reads, so the label can be checked without a browser;
 * the chat kit re-exports it for the parts that already import the chip bar.
 */
export function formatContextRunLabel(context?: SavedRunIdentity): string {
  if (context?.sequence && context.sequence > 0) {
    return `第 ${context.sequence} 次运行${context.isHistorical ? '（历史）' : ''}`;
  }
  if (context?.runId) return '运行序号未提供';
  return '尚无保存运行';
}

export interface FusionChatContext {
  objectKind?: ActiveObjectKind;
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
    label: query.get('context') || query.get('objectTitle') || undefined,
    module: query.get('module') || undefined,
    runId: query.get('run') || undefined,
    caseId: query.get('case') || undefined,
    isHistorical: query.get('historical') === '1',
    objectKind: asObjectKind(query.get('objectKind') || query.get('kind')),
    objectTitle: query.get('objectTitle') || query.get('context') || undefined,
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
    studyTitle:
      typeof message.studyTitle === 'string'
        ? message.studyTitle || undefined
        : undefined,
    modelLabel:
      typeof message.modelLabel === 'string'
        ? message.modelLabel || undefined
        : undefined,
    module:
      typeof activeRun?.module === 'string'
        ? activeRun.module || undefined
        : undefined,
    moduleLabel:
      typeof activeRun?.moduleLabel === 'string'
        ? activeRun.moduleLabel || undefined
        : undefined,
    runId:
      typeof activeRun?.runId === 'string'
        ? activeRun.runId || undefined
        : undefined,
    sequence:
      typeof activeRun?.sequence === 'number' && Number.isFinite(activeRun.sequence)
        ? activeRun.sequence
        : undefined,
    caseId:
      typeof activeRun?.caseId === 'string'
        ? activeRun.caseId || undefined
        : undefined,
    caseLabel:
      typeof activeRun?.caseLabel === 'string'
        ? activeRun.caseLabel || undefined
        : undefined,
    isHistorical: activeRun?.isHistorical === true,
    // The bound object's kind and name are sticky like the workspace: a message that does not state one keeps the last the host
    // stated. A kind outside the closed set is dropped (undefined), never passed on as if it named an object.
    objectKind:
      typeof message.objectKind === 'string'
        ? asObjectKind(message.objectKind)
        : previous.objectKind,
    objectTitle:
      typeof message.objectTitle === 'string'
        ? message.objectTitle || undefined
        : previous.objectTitle,
  };
}

export function toFusionChatContext(host: HostActiveContext): FusionChatContext | undefined {
  if (!host.workspaceId) return undefined;
  return {
    workspace_id: host.workspaceId,
    ...(host.objectKind ? { objectKind: host.objectKind } : {}),
    ...(host.studyId ? { study_id: host.studyId } : {}),
    ...(host.label ? { label: host.label } : {}),
    ...(host.runId ? { run_id: host.runId } : {}),
    ...(host.caseId ? { case_id: host.caseId } : {}),
  };
}

// Full-page navigation belongs to the same-origin 8100 parent. The compact panel owns its active-run message.
function fullPageSearch(): string | undefined {
  if (typeof window === 'undefined' || window.parent === window) return;
  try {
    if (window.parent.location.pathname === '/agent') return window.parent.location.search;
  } catch { /* A cross-origin parent cannot supply engineering context. */ }
}
let currentHostContext: HostActiveContext = hostContextFromSearch(
  fullPageSearch() ?? (
  typeof window !== 'undefined' ? window.location.search : ''),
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
  const full = fullPageSearch();
  hostContextStore.setState(full === undefined ? next : { ...next, ...hostContextFromSearch(full) });
  return true;
}

/** Reread saved platform facts after a human decision settles, including a lost or failed reply. */
export function notifyPlatformChanged(workspace?: string): void {
  window.parent.postMessage({ source: MESSAGE_SOURCE, type: 'changed', workspace }, window.location.origin);
}

export function useOpen(): (href: string) => void {
  return href => window.parent.postMessage({ source: MESSAGE_SOURCE, type: 'open', href }, window.location.origin);
}
