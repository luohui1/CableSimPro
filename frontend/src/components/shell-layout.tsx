import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Outlet, useNavigate, useRouterState, useSearch } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { prefetchCatalogs } from '@/lib/study-queries';
import { preloadCommonChunks } from '@/lib/idle-preload';
import { useIdleStart } from '@/lib/use-deferred-start';
import { BrandIntro } from './brand';
import { WorkbenchSidebar } from './workbench-sidebar';

/** 当前页面模块导航应放入的侧栏位置；由常驻外壳提供，AppShell 以 portal 写入。 */
const ShellSlot = createContext<HTMLElement | null>(null);
export const useShellSlot = () => useContext(ShellSlot);

/**
 * 常驻应用外壳（布局路由组件）。侧栏只挂载一次，换页时只替换右侧内容面板，
 * 做法参考 Plane `(projects)/layout.tsx`、Twenty `DefaultLayout.tsx` 与 ZCode `WorkspaceShellLayout.tsx`。
 */
const COLLAPSED_KEY = 'cablesim:shell:sidebar-collapsed';
const WIDTH_KEY = 'cablesim:shell:sidebar-width-px';
const MIN_WIDTH = 220, MAX_WIDTH = 400, COMPACT_VIEWPORT = 1440;
// 没调过宽度时按屏幕给默认值：大屏宽一些，工程与型号名称少截断
const defaultWidth = () => (typeof window !== 'undefined' && window.innerWidth >= 1600 ? 280 : 240);
function readStored(key: string) { try { return typeof window !== 'undefined' ? window.localStorage.getItem(key) : null; } catch { return null; } }
function store(key: string, value: string) { try { if (typeof window !== 'undefined') window.localStorage.setItem(key, value); } catch { /* 隐私模式下只保留本次会话 */ } }
function readStoredCollapsed(): boolean | null {
  const stored = readStored(COLLAPSED_KEY);
  return stored === 'true' || stored === 'false' ? stored === 'true' : null;
}
const defaultCollapsed = () => {
  const stored = readStoredCollapsed();
  if (stored !== null) return stored;
  return typeof window !== 'undefined' && window.innerWidth < COMPACT_VIEWPORT;
};
const clampWidth = (value: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, value)) / 4) * 4;

/** 宽度以 4px 级距写 data 属性；样式与 tokens 保留在 CSS，拖拽不重渲染内容。 */
function applyWidth(element: HTMLElement | null, width: number) {
  if (element) element.dataset.sidebarWidth = String(width);
}

export function ShellLayout() {
  const shell = useRef<HTMLDivElement>(null);
  const search = useSearch({ strict: false }) as { theme?: string };
  const theme = search.theme === 'dark' ? 'dark' : 'light';
  const navigate = useNavigate();
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const onTheme = () => void navigate({ to: '.', search: ((previous: Record<string, unknown>) => ({ ...previous, theme: theme === 'light' ? 'dark' : 'light' })) as never, replace: true });
  const loading = useRouterState({ select: state => state.status === 'pending' });
  const queryClient = useQueryClient();
  const idle = useIdleStart(3000);
  useEffect(() => {
    if (idle) { prefetchCatalogs(queryClient); preloadCommonChunks(); }
  }, [queryClient, idle]);
  // 首帧同步读出收起状态和宽度（未手动指定时，<1440px 默认折叠全局侧栏），不在 effect 里跳帧。
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const manualCollapsed = useRef(readStoredCollapsed() !== null);
  const [animating, setAnimating] = useState(false);
  const width = useRef(clampWidth(Number(readStored(WIDTH_KEY)) || defaultWidth()));
  useLayoutEffect(() => applyWidth(shell.current, width.current), []);
  useEffect(() => {
    const media = window.matchMedia(`(max-width: ${COMPACT_VIEWPORT - 1}px)`);
    const syncViewport = () => {
      if (!manualCollapsed.current && readStoredCollapsed() === null) setCollapsed(media.matches);
    };
    media.addEventListener('change', syncViewport);
    window.addEventListener('resize', syncViewport);
    return () => {
      media.removeEventListener('change', syncViewport);
      window.removeEventListener('resize', syncViewport);
    };
  }, []);
  // 过渡只在用户主动开合的那一次加上，平时不挂，窗口缩放不会触发一串中间尺寸。
  const toggle = useCallback(() => {
    manualCollapsed.current = true;
    setAnimating(true);
    setCollapsed(value => { store(COLLAPSED_KEY, String(!value)); return !value; });
    window.setTimeout(() => setAnimating(false), 260);
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'b') { event.preventDefault(); toggle(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggle]);
  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const startX = event.clientX, start = width.current, target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    document.documentElement.dataset.resizing = 'true';
    const move = (next: PointerEvent) => { width.current = clampWidth(start + next.clientX - startX); applyWidth(shell.current, width.current); target.setAttribute('aria-valuenow', String(width.current)); };
    const end = () => {
      target.removeEventListener('pointermove', move);
      delete document.documentElement.dataset.resizing;
      store(WIDTH_KEY, String(width.current));
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', end, { once: true });
    target.addEventListener('pointercancel', end, { once: true });
  };
  const resizeByKey = (event: React.KeyboardEvent) => {
    const step = event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0;
    if (!step) return;
    event.preventDefault();
    width.current = clampWidth(width.current + step); applyWidth(shell.current, width.current); store(WIDTH_KEY, String(width.current));
    event.currentTarget.setAttribute('aria-valuenow', String(width.current));
  };
  return <div ref={shell} className="app-shell shell-workbench" data-collapsed={collapsed || undefined} data-animating={animating || undefined}>
    {/* 换页时旧页面保留到新页面就绪；顶部细进度条给出即时反馈（延迟 150 ms 出现，快的跳转看不到）。 */}
    <div className="route-progress" data-active={loading || undefined} aria-hidden="true" />
    <BrandIntro theme={theme} />
    <WorkbenchSidebar theme={theme} onTheme={onTheme} onSlot={setSlot} collapsed={collapsed} onCollapse={toggle} />
    {!collapsed && <div className="sidebar-resizer" role="separator" aria-orientation="vertical" aria-label="调整侧栏宽度" aria-valuemin={MIN_WIDTH} aria-valuemax={MAX_WIDTH} aria-valuenow={width.current} tabIndex={0} onPointerDown={startResize} onKeyDown={resizeByKey} onDoubleClick={(event) => { const reset = defaultWidth(); width.current = reset; applyWidth(shell.current, reset); store(WIDTH_KEY, String(reset)); event.currentTarget.setAttribute('aria-valuenow', String(reset)); }} />}
    <ShellSlot.Provider value={slot}><Outlet /></ShellSlot.Provider>
  </div>;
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
