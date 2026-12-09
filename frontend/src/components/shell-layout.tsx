import { createContext, useContext, useEffect, useState } from 'react';
import { Outlet, useNavigate, useRouterState, useSearch } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { prefetchCatalogs } from '@/lib/study-queries';
import { preloadCommonChunks } from '@/lib/idle-preload';
import { useIdleStart } from '@/lib/use-deferred-start';
import { BrandIntro } from './brand';
import { WorkbenchSidebar } from './workbench-sidebar';
import { SidebarInset, SidebarProvider, SidebarTrigger } from './ui/sidebar';
import { Toaster } from './ui/sonner';

/** 当前页面模块导航应放入的侧栏位置；由常驻外壳提供，AppShell 以 portal 写入。 */
const ShellSlot = createContext<HTMLElement | null>(null);
export const useShellSlot = () => useContext(ShellSlot);

const COLLAPSED_KEY = 'cablesim:shell:sidebar-collapsed';
const WIDE_VIEWPORT = '(min-width: 1440px)';
function sidebarPreference() {
  try {
    const collapsed = window.localStorage.getItem(COLLAPSED_KEY);
    return collapsed === null ? null : collapsed === 'false';
  } catch { return null; }
}

export function ShellLayout() {
  const search = useSearch({ strict: false }) as { theme?: string };
  const theme = search.theme === 'dark' ? 'dark' : 'light';
  const navigate = useNavigate();
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const onTheme = () => void navigate({ to: '.', search: ((previous: Record<string, unknown>) => ({ ...previous, theme: theme === 'light' ? 'dark' : 'light' })) as never, replace: true });
  const loading = useRouterState({ select: state => state.status === 'pending' });
  const queryClient = useQueryClient();
  const idle = useIdleStart(3000);
  const [preference, setPreference] = useState(sidebarPreference);
  const [wide, setWide] = useState(() => window.matchMedia(WIDE_VIEWPORT).matches);
  useEffect(() => {
    if (idle) { prefetchCatalogs(queryClient); preloadCommonChunks(); }
  }, [queryClient, idle]);
  useEffect(() => {
    const media = window.matchMedia(WIDE_VIEWPORT);
    const syncViewport = () => setWide(media.matches);
    media.addEventListener('change', syncViewport);
    return () => media.removeEventListener('change', syncViewport);
  }, []);
  const setOpen = (open: boolean) => {
    setPreference(open);
    try { window.localStorage.setItem(COLLAPSED_KEY, String(!open)); } catch { /* Session preference is retained. */ }
  };
  return <SidebarProvider className="shell-workbench" open={preference ?? wide} onOpenChange={setOpen}>
    <div className="route-progress" data-active={loading || undefined} aria-hidden="true" />
    <BrandIntro theme={theme} />
    <WorkbenchSidebar theme={theme} onTheme={onTheme} onSlot={setSlot} />
    <SidebarInset className="min-h-0 min-w-0 w-auto overflow-hidden">
      <div className="border-b px-2 py-1 md:hidden"><SidebarTrigger aria-label="打开工作台导航" /></div>
      <ShellSlot.Provider value={slot}><Outlet /></ShellSlot.Provider>
    </SidebarInset>
    <Toaster theme={theme} richColors />
  </SidebarProvider>;
}

/** 路由等待骨架：形状与内容面板一致（顶栏 + 结论 + 表格行），加载完成时不跳版面。 */
export function RouteSkeleton() {
  return <section className="work-panel route-skeleton" aria-busy="true" aria-label="正在打开">
    <header className="topbar"><span className="skeleton-bar skeleton-title" /></header>
    <div className="main-content">
      <span className="skeleton-bar skeleton-heading" />
      <span className="skeleton-bar skeleton-line" />
      <div className="skeleton-rows">{Array.from({ length: 6 }, (_, i) => <span key={i} className="skeleton-bar" />)}</div>
    </div>
  </section>;
}
