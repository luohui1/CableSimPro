import type { WorkbenchContext } from './backend.ts';

export const CONTEXT_ENTRY = 'cablesim.fusion.context';

type Entry = { type: string; customType?: string; data?: unknown; message?: { role: string } };

/** Message indexes match savedConversation and chatMessages, including after compaction. */
export function userTurnContexts(entries: readonly Entry[]): Map<string, WorkbenchContext | null> {
  const turns = new Map<string, WorkbenchContext | null>();
  let context: WorkbenchContext | null = null;
  let index = 0;
  for (const entry of entries) {
    if (entry.type === 'custom' && entry.customType === CONTEXT_ENTRY) context = entry.data as WorkbenchContext;
    if (entry.type !== 'message') continue;
    if (entry.message?.role === 'user') turns.set('u' + index, context);
    index++;
  }
  return turns;
}
