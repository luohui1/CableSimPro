import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { cloudAccountStatus } from '@/api/cloud-account';
import { typeIndex, workspaces } from '@/api/research';
import { indexAll, indexInbox } from '@/api/object-index';
import { useIdleStart } from '@/lib/use-deferred-start';
import { text } from '@/api/client';
import { Icon } from './icon';
import { BrandLogo } from './brand';
import { Button } from './ui/button';
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupLabel,
  SidebarHeader, SidebarMenu, SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem,
  SidebarMenuSub, SidebarMenuSubButton, SidebarMenuSubItem, SidebarSeparator, SidebarTrigger, useSidebar,
} from './ui/sidebar';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from './ui/dropdown-menu';
import { LazyCreateStudyDialog as CreateStudyDialog } from './lazy-create-study-dialog';

type Slot = (element: HTMLElement | null) => void;

/**
 * 常驻侧栏，按对象类别排（FRONTEND_REQUIREMENTS §2.3）：首页 · 工作（工程、型号设计）· 资源 · 记录 · 方法。
 * <1440 px 视口默认折叠、手动偏好优先；工程内部的模型、研究、交付在工作窗口左侧的工程浏览器中。
 */
const LAST_KEY = 'cablesim.last-workbench';
const rememberWorkbench = (href: string) => { try { window.sessionStorage.setItem(LAST_KEY, href); } catch { /* 无痕窗口：不记 */ } };
const lastWorkbench = () => { try { return window.sessionStorage.getItem(LAST_KEY); } catch { return null; } };
const SHOWN = 3;
/** 侧栏里每类只列前几个；当前打开的那个不在前几个里时替换最后一个。 */
function recent<T>(rows: T[], active: (row: T) => boolean): T[] {
  const head = rows.slice(0, SHOWN), current = rows.find(active);
  if (current && !head.includes(current)) head[head.length - 1] = current;
  return head;
}

export function WorkbenchSidebar({ theme, onTheme, onSlot }: { theme: 'light' | 'dark'; onTheme: () => void; onSlot: Slot }) {
  const [create, setCreate] = useState(false);
  const { state, isMobile, setOpenMobile } = useSidebar();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { workspace?: string };
  const pathname = useLocation({ select: location => location.pathname });
  const mode = pathname.startsWith('/agent') ? 'agent' : 'workbench';
  // 从 Agent 切回工作台时回到离开前的页面，而不是每次落到研究列表
  const href = useLocation({ select: location => location.href });
  useEffect(() => { if (mode === 'workbench') rememberWorkbench(href); }, [mode, href]);
  const setMode = (next: string) => {
    if (next === mode) return;
    const back = next === 'workbench' ? lastWorkbench() : null;
    if (back) void navigate({ href: back });
    else void navigate({ to: next === 'agent' ? '/agent' : '/studies', search: { theme } });
  };
  const idle = useIdleStart();
  const spaces = useQuery({ queryKey: ['workspace-index'], queryFn: ({ signal }) => workspaces(signal), enabled: idle, staleTime: 30_000 });
  const types = useQuery({ queryKey: ['type-index'], queryFn: ({ signal }) => typeIndex(signal), enabled: idle, staleTime: 30_000 });
  // A workspace index includes model workspaces. Publish the two real indexes
  // together so an initial/refresh response cannot temporarily classify a model
  // as a project. Keep the last complete pair while either index refreshes.
  const [navigationIndex, setNavigationIndex] = useState<{ spaces: Record<string, unknown>[]; types: Record<string, unknown>[] } | null>(null);
  useEffect(() => {
    if (!spaces.isSuccess || !types.isSuccess || spaces.isFetching || types.isFetching) return;
    setNavigationIndex(previous => previous?.spaces === spaces.data && previous?.types === types.data
      ? previous : { spaces: spaces.data, types: types.data });
  }, [spaces.data, spaces.isSuccess, spaces.isFetching, types.data, types.isSuccess, types.isFetching]);
  const indexError = spaces.isError || types.isError;
  const retryIndexes = () => void Promise.all([spaces.refetch(), types.refetch()]);
  // 研究名片（只用于各工程的研究数）和待办数在浏览器空闲后再读，不和页面首屏抢宿主；
  // 当前工程优先取地址里的 workspace，不必等研究列表
  const studies = useQuery({ queryKey: ['study-index', 'sidebar-cards'], queryFn: ({ signal }) => indexAll('study', signal), enabled: idle });
  // 待办数：需要人处理的审核、过期与缺项；进行中的作业不计入
  const inbox = useQuery({ queryKey: ['index-inbox'], queryFn: ({ signal }) => indexInbox(signal), refetchInterval: 60_000, retry: false, enabled: idle });
  const cloud = useQuery({ queryKey: ['cloud-account'], queryFn: ({ signal }) => cloudAccountStatus(signal), enabled: idle, retry: false, staleTime: 60_000 });
  const todo = inbox.data ? inbox.data.counts.review + inbox.data.counts.stale + inbox.data.counts.missing : 0;
  const activeStudy = pathname.match(/^\/studies\/([^/]+)/)?.[1] || '';
  const activeType = pathname.match(/^\/types\/([^/]+)/)?.[1] || '';
  const inGallery = pathname.startsWith('/gallery');
  const at = (prefix: string) => pathname === prefix || pathname.startsWith(prefix + '/') ? 'page' as const : undefined;
  const typeRows = navigationIndex?.types || [];
  const typeIds = new Set(typeRows.map(row => text(row.id)));
  const projects = (navigationIndex?.spaces || []).filter(space => !typeIds.has(text(space.id)));
  const activeProject = (typeof search.workspace === 'string' && search.workspace) || studies.data?.items.find(row => row.id === activeStudy)?.parent?.id || '';
  useEffect(() => {
    setOpenMobile(false);
  }, [pathname, href, setOpenMobile]);

  const sections = [
    { title: '工作', rows: [
      { to: '/studies', label: '工程', icon: 'object/folder', tone: 'project', active: !!at('/studies') },
      { to: '/types', label: '型号设计', icon: 'nav/cable-type', tone: 'type', active: !!at('/types') },
    ] },
    { title: '资源', rows: [
      { to: '/resources/cables', label: '电缆型号版本', icon: 'resource/cable-type', tone: 'type' },
      { to: '/resources/$group', group: 'materials', label: '材料与部件', icon: 'resource/material' },
      { to: '/resources/$group', group: 'templates', label: '模板与计算方案', icon: 'resource/section-template' },
      { to: '/resources/$group', group: 'standards', label: '标准与规则', icon: 'source/from-standard' },
    ] },
    { title: '记录', rows: [
      { to: '/runs', label: '运行与作业', icon: 'run/run', tone: 'run' },
      { to: '/deliveries', label: '交付', icon: 'object/delivery', tone: 'delivery' },
    ] },
    { title: '方法', rows: [
      { to: '/plugins', label: '插件', icon: 'nav/plugin', tone: 'plugin' },
      { to: '/validation', label: '验证算例', icon: 'result/evidence' },
    ] },
  ] as const;

  return <Sidebar collapsible="icon" className="workbench-sidebar border-sidebar-border" aria-label="导航">
    <SidebarHeader>
      <div className="flex items-center justify-between gap-1 px-1 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:px-0">
        <BrandLogo theme={theme} compact={state === 'collapsed' && !isMobile} />
        <SidebarTrigger aria-label={state === 'collapsed' ? '展开侧栏（Ctrl+B）' : '收起侧栏（Ctrl+B）'} />
      </div>
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton tooltip={mode === 'agent' ? '返回工作台' : '打开 Agent'} onClick={() => setMode(mode === 'agent' ? 'workbench' : 'agent')}>
            <Icon name={mode === 'agent' ? 'nav/home' : 'agent/agent'} /><span>{mode === 'agent' ? '返回工作台' : '打开 Agent'}</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
        <SidebarMenuItem>
          <DropdownMenu>
            <DropdownMenuTrigger asChild><SidebarMenuButton tooltip="新建" className="bg-sidebar-primary text-sidebar-primary-foreground hover:bg-sidebar-primary/90 hover:text-sidebar-primary-foreground"><Icon name="action/add" /><span>新建</span></SidebarMenuButton></DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={() => setCreate(true)}>新建研究</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void navigate({ to: '/types', search: { theme, create: true } })}>新建型号</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </SidebarMenuItem>
      </SidebarMenu>
    </SidebarHeader>
    <SidebarContent aria-label="对象" className="gap-0">
      <SidebarGroup>
        <SidebarMenu>
          <SidebarMenuItem><SidebarMenuButton asChild isActive={pathname === '/'} tooltip="首页"><Link to="/" search={{ theme }} activeOptions={{ exact: true }}><Icon name="nav/home" /><span>首页</span></Link></SidebarMenuButton></SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton asChild isActive={!!at('/inbox')} tooltip="待办"><Link to="/inbox" search={{ theme }}><span data-object-tone="approval" className="sidebar-object-icon"><Icon name="status/pending" /></span><span>待办</span></Link></SidebarMenuButton>
            {!!todo && <SidebarMenuBadge>{todo}</SidebarMenuBadge>}
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarGroup>
      {sections.map(section => <SidebarGroup key={section.title}>
        <SidebarGroupLabel>{section.title}</SidebarGroupLabel>
        <SidebarMenu>
          {section.rows.map(row => <SidebarMenuItem key={row.label}>
            <SidebarMenuButton asChild tooltip={row.label} isActive={'active' in row ? row.active : !!at('group' in row ? '/resources/' + row.group : row.to)}>
              <Link to={row.to} params={'group' in row ? { group: row.group } : undefined} search={{ theme }} activeOptions={{ exact: row.to === '/studies' || row.to === '/types' }}>
                <span className="sidebar-object-icon" data-object-tone={'tone' in row ? row.tone : undefined}><Icon name={row.icon} /></span>
                <span>{row.label}</span>
              </Link>
            </SidebarMenuButton>
            {row.to === '/studies' && <SidebarMenuSub>
              {indexError && <SidebarMenuSubItem><Button size="compact" variant="ghost" onClick={retryIndexes}>重新读取目录</Button></SidebarMenuSubItem>}
              {recent(projects, project => text(project.id) === activeProject).map(project => {
                const id = text(project.id), label = text(project.name) || '未命名工程';
                return <SidebarMenuSubItem key={id}><SidebarMenuSubButton asChild isActive={id === activeProject}>
                  <Link to="/studies" search={{ theme, workspace: id }} aria-current={id === activeProject ? 'page' : undefined} title={label}><span>{label}</span></Link>
                </SidebarMenuSubButton></SidebarMenuSubItem>;
              })}
              {projects.length > SHOWN && <SidebarMenuSubItem><SidebarMenuSubButton asChild><Link to="/studies" search={{ theme }}>全部 {projects.length} 个工程</Link></SidebarMenuSubButton></SidebarMenuSubItem>}
            </SidebarMenuSub>}
            {row.to === '/types' && <SidebarMenuSub>
              {recent(typeRows, item => text(item.id) === activeType).map(item => {
                const wid = text(item.id), label = text(item.name);
                return <SidebarMenuSubItem key={wid}><SidebarMenuSubButton asChild isActive={wid === activeType}>
                  <Link to="/types/$wid/$module/$tab" params={{ wid, module: 'structure', tab: 'table' }} search={{ theme }} title={label}><span>{label}</span></Link>
                </SidebarMenuSubButton></SidebarMenuSubItem>;
              })}
              {typeRows.length > SHOWN && <SidebarMenuSubItem><SidebarMenuSubButton asChild><Link to="/types" search={{ theme }}>全部 {typeRows.length} 个型号设计</Link></SidebarMenuSubButton></SidebarMenuSubItem>}
            </SidebarMenuSub>}
          </SidebarMenuItem>)}
        </SidebarMenu>
      </SidebarGroup>)}
      {inGallery && <nav ref={onSlot} className="sidebar-modules group-data-[collapsible=icon]:hidden" aria-label="陈列导航" />}
    </SidebarContent>
    <SidebarSeparator />
    <SidebarFooter>
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton asChild isActive={!!at('/settings')} tooltip="设置"><Link to="/settings" search={{ theme }}><Icon name="nav/settings" /><span>设置</span></Link></SidebarMenuButton>
        </SidebarMenuItem>
        <SidebarMenuItem>
          <DropdownMenu>
            <DropdownMenuTrigger asChild><SidebarMenuButton tooltip="账户与主题"><Icon name="nav/theme" /><span>{cloud.data?.status === 'signed_in' ? cloud.data.account?.display_name || '云端账户' : '本机用户'}</span></SidebarMenuButton></DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={() => void navigate({ to: '/account', search: { theme } })}>账户</DropdownMenuItem>
              <DropdownMenuItem onSelect={onTheme}>{theme === 'light' ? '切换深色模式' : '切换浅色模式'}</DropdownMenuItem>
              {import.meta.env.DEV && <DropdownMenuItem onSelect={() => void navigate({ to: '/gallery', search: { theme } })}>组件陈列（开发）</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        </SidebarMenuItem>
      </SidebarMenu>
    </SidebarFooter>
    <CreateStudyDialog open={create} onOpenChange={setCreate} theme={theme} />
  </Sidebar>;
}
