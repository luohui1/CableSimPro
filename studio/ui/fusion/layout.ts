// How much room the Agent page has, decided from the frame's own width plus the workbench's explicit `compact` flag.
// Pure so the three width tiers, the compact override and the drawer fallback are testable without a browser.
// The host's navigation keeps its own width preference; only the frame's usable width counts here.

/** Three columns start here; below it the inspector becomes a right-hand sheet. */
export const AGENT_THREE_COLUMN_MIN = 1240;
/** The wider tier: a roomier sidebar and inspector. */
export const AGENT_WIDE_MIN = 1480;
/** Below this the whole page is one column and the conversation list moves into a left sheet. */
export const AGENT_SINGLE_COLUMN_MAX = 800;
/** The conversation and its composer share this centred column. */
export const AGENT_THREAD_MAX = 840;

export type AgentTier = 'compact' | 'sheet' | 'three' | 'wide';
export type AgentPanePlacement = 'column' | 'sheet';

export interface AgentLayout {
  /** The workbench's contextual panel asked for the narrow layout. */
  compact: boolean;
  /** Usable width of the frame in CSS pixels. */
  width: number;
  tier: AgentTier;
  sidebar: AgentPanePlacement;
  inspector: AgentPanePlacement;
  sidebarWidth: number;
  inspectorWidth: number;
  /** Space beside the conversation column: 24 px normally, 12 px when compact. */
  gutter: number;
  threadMax: number;
  /** A sheet that fills the frame instead of the usual sheet width. */
  sheetFillsWidth: boolean;
}

const isFiniteWidth = (width: number): boolean => Number.isFinite(width) && width > 0;

/**
 * `compact` wins over width: the workbench panel is narrow by construction, so a wide outer window must not
 * turn it into three columns. A frame below `AGENT_SINGLE_COLUMN_MAX` gets the same single column.
 */
export function resolveAgentLayout({ width, compact = false }: { width: number; compact?: boolean }): AgentLayout {
  const usable = isFiniteWidth(width) ? Math.round(width) : 0;
  const single = compact || usable < AGENT_SINGLE_COLUMN_MAX;
  if (single) {
    return {
      compact, width: usable, tier: 'compact',
      sidebar: 'sheet', inspector: 'sheet',
      sidebarWidth: 0, inspectorWidth: 0,
      gutter: 12, threadMax: AGENT_THREAD_MAX,
      // A narrow panel has no room for a fixed drawer beside the text: the sheet uses what there is.
      sheetFillsWidth: true,
    };
  }
  const wide = usable >= AGENT_WIDE_MIN;
  const three = usable >= AGENT_THREE_COLUMN_MIN;
  return {
    compact, width: usable, tier: three ? (wide ? 'wide' : 'three') : 'sheet',
    sidebar: 'column', inspector: three ? 'column' : 'sheet',
    sidebarWidth: wide ? 240 : 208, inspectorWidth: wide ? 384 : 320,
    gutter: 24, threadMax: AGENT_THREAD_MAX,
    sheetFillsWidth: false,
  };
}

/** Which pane a keyboard/`aria-expanded` toggle should drive in this layout. */
export function agentPanePlacement(layout: AgentLayout, pane: 'sidebar' | 'inspector'): AgentPanePlacement {
  return pane === 'sidebar' ? layout.sidebar : layout.inspector;
}

/** A pane that lives in a column is always on screen; only sheet panes are toggled. */
export function agentPaneIsDrawer(layout: AgentLayout, pane: 'sidebar' | 'inspector'): boolean {
  return agentPanePlacement(layout, pane) === 'sheet';
}
