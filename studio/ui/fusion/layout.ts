/** shadcn sidebar-07 switches to its modal navigation at the iframe's md breakpoint. */
export const SIDEBAR_MOBILE_MAX = 767;
export function mobileSidebar(width: number) {
  return width <= SIDEBAR_MOBILE_MAX;
}
