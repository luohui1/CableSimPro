import { Sources, type Source } from '@/components/ui/assistant-ui/elements/sources';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import type { CardRef, ChatMessage, ChatStep, Proposal } from '@shared/types';
import { repeatedOpens } from './repeated-opens';
import { useOpen } from './open';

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
  if (proposal.status === 'pending') return (proposal as Proposal & { decisionSent?: boolean }).decisionSent
    ? { label: '待核对', tone: 'attention' } : { label: '待审', tone: 'agent' };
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

export function EvidenceSources({messages, saved}: {messages:ChatMessage[]; saved?: {ordinal:number; runId:string;
  version?: string | null; run:{workspace:string;study:string;integrity:string;snapshot:{definition:{method:{plugin_id:string}}}}} | null}) {
  const open = useOpen();
  const rows: Source[] = [];
  if (saved) {
    const href = 'cablesim:study/' + encodeURIComponent(saved.run.study) + '?workspace=' + encodeURIComponent(saved.run.workspace) + '&run=' + encodeURIComponent(saved.runId);
    rows.push({title:'保存运行 #' + saved.ordinal,snippet:saved.run.integrity === 'verified' ? '输入与输出已核验' : '待核验',onClick:() => open(href)});
    if (saved.version) rows.push({title:saved.run.snapshot.definition.method.plugin_id + ' · ' + saved.version,snippet:'保存快照的方法版本',onClick:() => open(href)});
  }
  for (const ref of referenceRows(messages)) rows.push({title:ref.object,snippet:ref.status,onClick:ref.href ? () => open(ref.href!) : undefined});
  if (!rows.length) return null;
  return <Popover><PopoverTrigger render={<Button variant="ghost" size="xs" />}>证据源 ({rows.length})</PopoverTrigger>
    <PopoverContent align="end" className="max-h-80 w-80 overflow-auto"><Sources sources={rows} layout="list" hideTrigger open locale="zh-CN" onOpenChange={() => {}} /></PopoverContent></Popover>;
}
