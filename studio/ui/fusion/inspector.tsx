// The inspector beside the conversation: what this conversation is bound to, which decisions wait, and where its cards lead.
// Everything here is read from facts the page already holds — the host's context and the loaded conversation — so the panel
// never asks the sidecar for anything of its own, and never decides anything: approving stays on the card in the conversation.
import { useMemo, useState } from 'react';
import type { CardRef, ChatMessage, ChatStep, Proposal } from '@shared/types';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from '@/components/ui/item';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { CardAction } from '@/kit/chat/cards';
import { formatContextRunLabel, formatObjectKind } from '@/kit/chat/context-chip-bar';
import { Icon } from '@/kit/icon';
import { PropertyGroup, PropertyList, type Property } from '@/kit/properties';
import { Panel } from '@/kit/workbench/page';
import { cn } from '@/lib/utils';
import type { HostActiveContext } from './open';
import { useOpen } from './open';
import { repeatedOpens } from './repeated-opens';

// ---- What the conversation asked a person to decide ----

export interface ProposalState {
  label: string;
  tone: 'agent' | 'success' | 'attention' | 'error' | 'secondary';
}

export interface ProposalRow {
  /** The saved proposal's identity, the same one the card in the conversation carries. */
  id: string;
  stepId: string;
  /** The operation, in the words the card's own header uses. */
  action: string;
  /** What it acts on; empty when the saved step names nothing. */
  subject: string;
  status: Proposal['status'];
  state: ProposalState;
}

/**
 * The decision and its execution are two saved fields, and "已批准" alone must not read as done: the step says whether the
 * accepted write finished. Nothing is inferred beyond what the record holds.
 */
function proposalState(proposal: Proposal, step: ChatStep): ProposalState {
  if (proposal.status === 'pending') return { label: '待审', tone: 'agent' };
  if (proposal.status === 'rejected') return { label: '已拒绝', tone: 'secondary' };
  if (step.status === 'failed' || step.status === 'rejected' || step.status === 'interrupted') {
    return { label: '已批准 · 执行未完成', tone: 'error' };
  }
  if (step.status === 'running') return { label: '已批准 · 执行中', tone: 'attention' };
  if (step.status === 'done') return { label: '已批准 · 执行完成', tone: 'success' };
  return { label: '已批准', tone: 'secondary' };
}

/** The proposals of the loaded conversation, in the order they were made: only a step that saved one is listed. */
export function proposalRows(messages: ChatMessage[]): ProposalRow[] {
  return messages.flatMap(message => message.parts.flatMap(part => {
    if (part.type !== 'step' || !part.proposal) return [];
    const { proposal } = part;
    const [action, ...rest] = proposal.title.split(' · ');
    return [{
      id: proposal.id,
      stepId: part.id,
      // The card's header splits the saved title the same way; an empty title falls back to the service's operation name.
      action: action || proposal.operation,
      subject: rest.join(' · ') || part.target || '',
      status: proposal.status,
      state: proposalState(proposal, part),
    }];
  }));
}

/**
 * Bring the card a proposal was made on into view. The card keeps the decision buttons; this only goes to it, and a card the
 * conversation is not showing stays where it is instead of the inspector claiming a place it does not have.
 */
export function scrollToProposal(proposalId: string): boolean {
  const card = document.querySelector<HTMLElement>(`[data-proposal-id=${JSON.stringify(proposalId)}]`);
  if (!card) return false;
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  card.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' });
  return true;
}

// ---- The saved cards of the conversation ----

type ReferenceKind =
  | 'saved_run'
  | 'saved_rating_table'
  | 'saved_type'
  | 'saved_file'
  | 'structure_preview'
  | 'structure_import'
  | 'structure_check'
  | 'open';

export interface ReferenceRow {
  stepId: string;
  kind: ReferenceKind;
  /** The saved object's own name, as the card titles it. */
  object: string;
  /** What the saved record states about itself; empty when it states nothing. */
  status: string;
  /** The address the card itself opens, when that card offers one. */
  href?: string;
}

const REFERENCE_ICON: Record<ReferenceKind, string> = {
  saved_run: 'calc/ampacity',
  saved_rating_table: 'module/rating-table',
  saved_type: 'resource/cable-type',
  saved_file: 'object/file',
  structure_preview: 'result/table',
  structure_import: 'resource/cable-type',
  structure_check: 'module/standard-check',
  open: 'action/external',
};

/** The words the saved-record cards use for a record's standing against the project's present inputs. */
const FRESHNESS: Record<'current' | 'historical' | 'unknown', string> = {
  current: '读取时与输入一致',
  historical: '历史输入',
  unknown: '时效未确认',
};

/** A saved state the platform gave in its own vocabulary; only where a name is established does one appear. */
const stateWord = (state: string): string => (state === 'draft' ? '草稿' : state);

/** Same rule as cards.tsx: a card is on screen when its step finished, or when an accepted batch check is still unfinished. */
function shownCard(step: ChatStep): CardRef | undefined {
  const unfinishedCheck = step.proposal?.status === 'accepted' && step.card?.kind === 'structure_check'
    && ['running', 'interrupted'].includes(step.card.view.status);
  return step.status === 'done' || unfinishedCheck ? step.card : undefined;
}

/**
 * The card's own facts, in the card's own words. Only kinds the conversation draws a card for are listed: a kind nothing
 * renders is not something the reader could find. The address is the card's address, never one derived again here.
 */
function cardReference(card: CardRef): Omit<ReferenceRow, 'stepId'> | undefined {
  switch (card.kind) {
    case 'saved_run':
    case 'saved_rating_table':
      return { kind: card.kind, object: card.view.title, status: FRESHNESS[card.view.freshness], href: card.href };
    case 'saved_type':
      return { kind: card.kind, object: card.view.title, status: card.view.complete ? '结构已完整读取' : '只读取了部分字段', href: card.href };
    case 'saved_file':
      return { kind: card.kind, object: card.title, status: `${card.document_kind} · ${card.format === 'pdf' ? 'PDF' : 'HTML'}`, href: card.href };
    // The preview, import and batch cards carry no single workbench address: their cards offer per-row actions instead,
    // and the inspector does not invent an address of its own.
    case 'structure_preview':
      return { kind: card.kind, object: card.view.file, status: `可保存 ${card.view.valid_count} / ${card.view.row_count} 行` };
    case 'structure_import':
      return { kind: card.kind, object: `已保存 ${card.view.created} 个型号草稿`,
        status: `${card.view.specs.length} 个型号 · ${stateWord(card.view.state)}${card.view.skipped_rows.length ? ` · 跳过 ${card.view.skipped_rows.length} 行` : ''}` };
    case 'structure_check':
      return { kind: card.kind, object: '批量核对', status: `已读取 ${card.view.items.length} / ${card.view.total} 项` };
    case 'open':
      return { kind: card.kind, object: card.label, status: '工作台对象', href: card.href };
    default:
      return undefined;
  }
}

/** The cards actually on screen in the loaded conversation, in time order. */
export function referenceRows(messages: ChatMessage[]): ReferenceRow[] {
  return messages.flatMap(message => {
    // steps.tsx collapses a repeated navigation card; the inspector follows the same rule so it lists what is on screen.
    const repeated = repeatedOpens(message.parts.map(part => ({ result: part })));
    return message.parts.flatMap(part => {
      if (part.type !== 'step' || repeated.has(part.id)) return [];
      const card = shownCard(part);
      const reference = card && cardReference(card);
      return reference ? [{ stepId: part.id, ...reference }] : [];
    });
  });
}

// ---- The panel ----

const TABS = ['context', 'proposals', 'references'] as const;

/** The permission line, the same two badges the context popover carries. */
function PermissionBadges() {
  return <div className="flex flex-wrap gap-1" aria-label="Agent 权限">
    <Badge variant="outline">只读查询：自动执行</Badge>
    <Badge variant="secondary">写入 / 重算 / 批准：需你确认</Badge>
  </div>;
}

function ContextTab({ context }: { context: HostActiveContext }) {
  const bound = Boolean(context.workspaceId || context.studyId);
  const hasRun = Boolean(context.runId || context.sequence);
  // Without a run or a history flag there is no history identity to state; the parsers carry `false` for a frame that has none.
  const historyKnown = hasRun || context.isHistorical === true;
  const objectRows: Property[] = [
    { label: '对象类型', value: formatObjectKind(context.objectKind), tone: context.objectKind ? undefined : 'attention' },
    { label: '名称', value: context.objectTitle, missing: !context.objectTitle },
    { label: '工程', value: context.workspaceId, missing: !context.workspaceId },
    // A name is shown when the host gave one; otherwise the saved identifier, which is a fact and not a stand-in name.
    { label: '研究', value: context.studyTitle || context.studyId, missing: !(context.studyTitle || context.studyId) },
    { label: '型号', value: context.modelLabel, missing: !context.modelLabel },
    { label: '模块', value: context.moduleLabel || context.module, missing: !(context.moduleLabel || context.module) },
  ];
  const runRows: Property[] = [
    { label: '运行', value: formatContextRunLabel(context) },
    { label: '工况', value: context.caseLabel || context.caseId, missing: !(context.caseLabel || context.caseId) },
    // Without a run there is no history identity to state; the parsers carry `false` for a frame that has none.
    { label: '是否历史', value: historyKnown ? (context.isHistorical ? '是 · 历史运行' : '否 · 当前运行') : undefined, missing: !historyKnown },
  ];
  return <>
    <PropertyGroup title="对象">
      {!bound && <Alert>
        <Icon name="status/warning" />
        <AlertTitle>会话绑定待核对</AlertTitle>
        <AlertDescription>当前界面没有给出这场会话绑定的工作对象；下面各项以 — 表示未提供。</AlertDescription>
      </Alert>}
      <PropertyList rows={objectRows} />
    </PropertyGroup>
    <PropertyGroup title="运行"><PropertyList rows={runRows} /></PropertyGroup>
    <PropertyGroup title="权限"><PermissionBadges /></PropertyGroup>
  </>;
}

function ProposalTab({ rows }: { rows: ProposalRow[] }) {
  if (rows.length === 0) return <Empty>
    <EmptyHeader>
      <EmptyMedia variant="icon"><Icon name="agent/proposal" /></EmptyMedia>
      <EmptyTitle>还没有提案</EmptyTitle>
      <EmptyDescription>这场会话还没有要你决定的改动。一旦有提案，它会列在这里，点一行回到正文原卡。</EmptyDescription>
    </EmptyHeader>
  </Empty>;
  return <ItemGroup className="p-2">
    {rows.map(row => <Item key={row.id} variant="outline" size="sm" className="items-stretch gap-1">
      <Button type="button" variant="ghost" size="sm"
        className="h-auto min-w-0 shrink grow items-start justify-start gap-2 px-1 py-1 text-left whitespace-normal"
        title="定位到正文原卡" onClick={() => scrollToProposal(row.id)}>
        <Icon name="agent/proposal" className="mt-1 text-ink-2" />
        <span className="flex min-w-0 flex-col gap-1">
          <span className="line-clamp-2 break-words font-medium text-ink">{row.action}</span>
          <span className="line-clamp-2 break-words text-ink-2">{row.subject || '—'}</span>
        </span>
      </Button>
      <ItemActions className="shrink-0 self-center">
        <Badge variant={row.state.tone}>{row.state.label}</Badge>
        <Icon name="action/chevron-right" className="text-ink-3" />
      </ItemActions>
    </Item>)}
  </ItemGroup>;
}

function ReferenceTab({ rows, onOpen }: { rows: ReferenceRow[]; onOpen: (href: string) => void }) {
  if (rows.length === 0) return <Empty>
    <EmptyHeader>
      <EmptyMedia variant="icon"><Icon name="result/evidence" /></EmptyMedia>
      <EmptyTitle>还没有引用</EmptyTitle>
      <EmptyDescription>这场会话读到的保存运行、比较、型号与交付记录会列在这里。</EmptyDescription>
    </EmptyHeader>
  </Empty>;
  return <ItemGroup className="p-2">
    {rows.map(row => {
      const href = row.href;
      return <Item key={row.stepId} variant="outline" size="sm">
        <ItemMedia variant="icon"><Icon name={REFERENCE_ICON[row.kind]} /></ItemMedia>
        <ItemContent>
          <ItemTitle className="w-full line-clamp-2 break-words">{row.object}</ItemTitle>
          <ItemDescription>{row.status || '—'}</ItemDescription>
        </ItemContent>
        {href && <ItemActions>
          <CardAction icon="action/external" onClick={() => onOpen(href)}>在工作台打开</CardAction>
        </ItemActions>}
      </Item>;
    })}
  </ItemGroup>;
}

export function Inspector({ context, messages, className }: {
  context: HostActiveContext;
  /** The loaded conversation. The inspector reads no other source and asks for nothing. */
  messages: ChatMessage[];
  /** Sizing for the panel as a whole: its fixed width as a column, or how it fills a drawer. */
  className?: string;
}) {
  const open = useOpen();
  const [tab, setTab] = useState<string>(TABS[0]);
  const proposals = useMemo(() => proposalRows(messages), [messages]);
  const references = useMemo(() => referenceRows(messages), [messages]);
  return <Tabs value={tab} onValueChange={next => setTab(String(next))} className={cn('flex min-h-0 flex-col gap-0', className)}>
    <Panel
      bodyClassName="flex min-h-0 flex-col"
      title={<TabsList className="max-w-full overflow-x-auto scrollbar-none">
        <TabsTrigger value="context">上下文</TabsTrigger>
        <TabsTrigger value="proposals">
          提案{proposals.length > 0 && <span className="text-xs text-ink-2 tabular-nums">{proposals.length}</span>}
        </TabsTrigger>
        <TabsTrigger value="references">
          引用{references.length > 0 && <span className="text-xs text-ink-2 tabular-nums">{references.length}</span>}
        </TabsTrigger>
      </TabsList>}
    >
      <TabsContent value="context" className="flex flex-col"><ContextTab context={context} /></TabsContent>
      <TabsContent value="proposals" className="flex flex-col"><ProposalTab rows={proposals} /></TabsContent>
      <TabsContent value="references" className="flex flex-col"><ReferenceTab rows={references} onOpen={open} /></TabsContent>
    </Panel>
  </Tabs>;
}
