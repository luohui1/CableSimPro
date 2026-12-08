import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { cloudAccountLogout, cloudAccountStatus } from '@/api/cloud-account';
import { message } from '@/api/client';
import { CatalogShell, usePageTheme } from '@/components/catalog-shell';
import { LoadingState } from '@/components/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { FieldDescription, FieldError } from '@/components/ui/field';
import { Progress } from '@/components/ui/progress';
import { accountViewState } from '@/lib/account-state.mjs';

const date = (value?: string | null) => value ? new Date(value).toLocaleString('zh-CN') : '未提供';
const percent = (used: number, limit: number) => limit > 0 ? Math.min(100, Math.max(0, used / limit * 100)) : 0;
const quotaNumber = (value: number) => new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(value);

export function AccountPage() {
  const { theme } = usePageTheme();
  const queries = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const status = useQuery({ queryKey: ['cloud-account', 'refresh'], queryFn: ({ signal }) => cloudAccountStatus(signal, true), retry: false });
  const logout = useMutation({ mutationFn: cloudAccountLogout, onSuccess: async data => {
    queries.setQueryData(['cloud-account'], data);
    await queries.invalidateQueries({ queryKey: ['cloud-account'] });
    setConfirm(false);
  } });
  const data = status.data;
  const account = data?.account;
  const capabilities = data?.capabilities;
  const state = accountViewState(data, status.error);
  const signedIn = state === 'signed_in';
  const aiUsed = account?.ai_used_calls ?? 0, aiLimit = account?.ai_limit_calls ?? 0;
  const hpcUsed = account?.hpc_used_core_hours ?? 0, hpcLimit = account?.hpc_limit_core_hours ?? 0;

  return <CatalogShell title="账户" actions={null}>
    {status.isPending ? <LoadingState title="正在读取云端账户" /> : <div className="settings-content" data-page="account">
      <section className="settings-card" aria-labelledby="account-identity">
        <div className="settings-card-head"><b id="account-identity">账户</b></div>
        <div className="settings-row"><div className="settings-row-label"><span>显示名称</span></div><div className="settings-row-control"><strong>{account?.display_name || '未登录'}</strong></div></div>
        <div className="settings-row"><div className="settings-row-label"><span>组织 / 单位</span></div><div className="settings-row-control">网关未提供</div></div>
        <div className="settings-row"><div className="settings-row-label"><span>账户状态</span></div><div className="settings-row-control"><Badge variant={signedIn ? 'default' : state === 'expired' || state === 'unreachable' ? 'destructive' : 'outline'}>{signedIn ? '已登录' : state === 'expired' ? '已过期' : state === 'unreachable' ? '网关不可达' : '未登录'}</Badge></div></div>
        <div className="settings-row"><div className="settings-row-label"><span>账户到期</span></div><div className="settings-row-control">{date(account?.expires_at)}</div></div>
        <div className="settings-row"><div className="settings-row-label"><span>会话到期</span></div><div className="settings-row-control">{date(data?.session_expires_at)}</div></div>
        <footer className="settings-row settings-row-actions">
          {signedIn
            ? <Button variant="destructive" onClick={() => setConfirm(true)} loading={logout.isPending}>退出登录</Button>
            : <>
              <FieldDescription className="flex-1">{state === 'expired' ? '云端会话已过期' : state === 'unreachable' ? '云网关暂时不可达' : '当前未登录'}；本机计算、型号和计算书不受影响。</FieldDescription>
              <Button asChild variant="outline"><Link to="/settings" search={{ theme, section: 'ai' }}>前往 AI 模型设置与登录</Link></Button>
            </>}
        </footer>
      </section>

      <section className="settings-card" aria-labelledby="account-quota">
        <div className="settings-card-head"><b id="account-quota">额度</b></div>
        {signedIn ? <>
          <div className="settings-row"><div className="settings-row-label"><span>AI 调用</span></div><div className="settings-row-control">已用 {aiUsed} / {aiLimit} 次 · 剩余 {account?.ai_remaining_calls ?? 0} 次</div></div>
          <div className="px-4 pb-3"><Progress className="!h-2.5" value={percent(aiUsed, aiLimit)} aria-label="AI 调用额度使用率" /></div>
          {account?.ai_total_tokens != null && <div className="settings-row"><div className="settings-row-label"><span>累计 Token</span></div><div className="settings-row-control">{quotaNumber(account.ai_total_tokens)}</div></div>}
          {capabilities?.hpc_available ? <>
            <div className="settings-row"><div className="settings-row-label"><span>超算核时</span></div><div className="settings-row-control">已用 {quotaNumber(hpcUsed)} / {quotaNumber(hpcLimit)} 核时 · 剩余 {quotaNumber(account?.hpc_remaining_core_hours ?? 0)} 核时</div></div>
            <div className="px-4 pb-3"><Progress className="!h-2.5" value={percent(hpcUsed, hpcLimit)} aria-label="超算额度使用率" /></div>
          </> : <div className="settings-row"><div className="settings-row-label"><span>超算额度</span></div><div className="settings-row-control">未开通</div></div>}
        </> : <div className="settings-row"><div className="settings-row-label"><span>云端额度</span></div><div className="settings-row-control">登录后查看</div></div>}
      </section>

      <section className="settings-card" aria-labelledby="account-gateway">
        <div className="settings-card-head"><b id="account-gateway">云网关</b></div>
        <div className="settings-row"><div className="settings-row-label"><span>地址</span></div><div className="settings-row-control">{data?.gateway_url || '未配置'}</div></div>
        <div className="settings-row"><div className="settings-row-label"><span>连通状态</span></div><div className="settings-row-control">{data?.gateway_reachable === true ? '可连接' : data?.gateway_reachable === false || state === 'unreachable' ? '不可连接' : '未检查'}</div></div>
        <div className="settings-row"><div className="settings-row-label"><span>服务商 / 模型</span></div><div className="settings-row-control">{[capabilities?.ai_provider_name, capabilities?.provider_model].filter(Boolean).join(' · ') || '未提供'}</div></div>
        {status.isError && !data && <div className="settings-row"><div className="settings-row-label"><span>状态读取失败</span><small>{message(status.error)}</small></div><div className="settings-row-control"><Button size="compact" onClick={() => void status.refetch()}>重试</Button></div></div>}
      </section>

      {logout.error && <FieldError>{message(logout.error)}</FieldError>}
      <Dialog open={confirm} onOpenChange={setConfirm} title="退出云端账户？"
        actions={<><Button onClick={() => setConfirm(false)}>取消</Button><Button variant="primary" loading={logout.isPending} onClick={() => logout.mutate()}>退出登录</Button></>}>
        本机计算、型号和计算书不受影响。
      </Dialog>
    </div>}
  </CatalogShell>;
}
