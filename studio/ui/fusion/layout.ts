/** Breakpoints use the available iframe width after the host navigation. */
export function resolveAgentLayout({width, compact = false}: {width:number; compact?:boolean}) {
  const available = Number.isFinite(width) ? width : 0;
  return {stageDrawer: compact || available < 1100, narrow: compact || available < 640};
}
