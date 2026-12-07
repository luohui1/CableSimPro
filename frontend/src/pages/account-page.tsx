import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { cloudAccountLogout, cloudAccountStatus } from '@/api/cloud-account';
import { message } from '@/api/client';
import { CatalogShell, usePageTheme } from '@/components/catalog-shell';
import { ErrorState, LoadingState } from '@/components/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Progress } from '@/components/ui/progress';
import { Separator } from '@/components/ui/separator';
import { accountViewState } from '@/lib/account-state.mjs';

const date = (value?: string | null) => value ? new Date(value).toLocaleString('zh-CN') : '未提供';
const percent = (used: number, limit: number) => limit > 0 ? Math.min(100, Math.max(0, used / limit * 100)) : 0;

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
    {status.isPending ? <LoadingState title="正在读取云端账户" /> : status.isError && !data
      ? <ErrorState title="云端账户状态读取失败" description={message(status.error)} action={<Button onClick={() => void status.refetch()}>重试</Button>} />
      : <div className="settings-card">
        <section aria-labelledby="account-identity"><h2 id="account-identity">账户</h2>
          <div className="settings-row"><span>显示名称</span><strong>{account?.display_name || '未登录'}</strong></div>
          <div className="settings-row"><span>组织 / 单位</span><strong>网关未提供</strong></div>
          <div className="settings-row"><span>账户状态</span><Badge variant={signedIn ? 'secondary' : state === 'expired' ? 'destructive' : 'outline'}>{signedIn ? '已登录' : state === 'expired' ? '已过期' : state === 'unreachable' ? '网关不可达' : '未登录'}</Badge></div>
          <div className="settings-row"><span>账户到期</span><span>{date(account?.expires_at)}</span></div>
          <div className="settings-row"><span>会话到期</span><span>{date(data?.session_expires_at)}</span></div>
        </section>
        <Separator />
        <section aria-labelledby="account-quota"><h2 id="account-quota">额度</h2>
          {signedIn ? <>
            <p>AI 调用：已用 {account?.ai_used_calls ?? 0} / {aiLimit} 次，剩余 {account?.ai_remaining_calls ?? 0} 次</p>
            <Progress value={percent(aiUsed, aiLimit)} aria-label="AI 调用额度使用率" />
            {account?.ai_total_tokens != null && <p>累计 Token：{account.ai_total_tokens}</p>}
            {capabilities?.hpc_available ? <><p>超算核时：已用 {hpcUsed} / {hpcLimit}，剩余 {account?.hpc_remaining_core_hours ?? 0} 核时</p><Progress value={percent(hpcUsed, hpcLimit)} aria-label="超算额度使用率" /></> : <p>超算额度：未开通</p>}
          </> : <p>登录后查看云端额度。</p>}
        </section>
        <Separator />
        <section aria-labelledby="account-gateway"><h2 id="account-gateway">云网关</h2>
          <div className="settings-row"><span>地址</span><span>{data?.gateway_url || '未配置'}</span></div>
          <div className="settings-row"><span>连通状态</span><span>{data?.gateway_reachable === true ? '可连接' : data?.gateway_reachable === false || state === 'unreachable' ? '不可连接' : '未检查'}</span></div>
          <div className="settings-row"><span>服务商 / 模型</span><span>{[capabilities?.ai_provider_name, capabilities?.provider_model].filter(Boolean).join(' · ') || '未提供'}</span></div>
        </section>
        {!signedIn && <><Separator /><p>本机计算、型号和计算书不受影响。</p><Button asChild variant="link"><Link to="/settings" search={{ theme, section: 'ai' }}>前往 AI 模型设置与登录</Link></Button></>}
        {signedIn && <Button variant="ghost" onClick={() => setConfirm(true)} loading={logout.isPending}>退出登录</Button>}
        {logout.error && <p role="alert">{message(logout.error)}</p>}
        <Dialog open={confirm} onOpenChange={setConfirm} title="退出云端账户？"
          actions={<><Button onClick={() => setConfirm(false)}>取消</Button><Button variant="primary" loading={logout.isPending} onClick={() => logout.mutate()}>退出登录</Button></>}>
          本机计算、型号和计算书不受影响。
        </Dialog>
      </div>}
  </CatalogShell>;
}
