import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, message, optionalRecord, record, responseData, text } from "@/api/client";
import { cloudAccountLogin, cloudAccountStatus } from "@/api/cloud-account";
import { methodCatalog } from "@/api/research";
import { usePageTheme } from "@/components/catalog-shell";
import { preferences, savePreferences } from "@/lib/preferences";
import { WorkbenchPage } from '@/components/workbench-page';
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from '@/components/ui/item';
import { Empty, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Icon } from "@/components/icon";
import { Button } from "@/components/ui/button";
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel } from '@/components/ui/form';
import { Separator } from '@/components/ui/separator';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { deliveryDefaults, saveDeliveryDefaults } from '@/lib/delivery-defaults';
import { Dialog } from "@/components/ui/dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Disclosure } from "@/components/ui/disclosure";
import { TraceDisclosure } from "@/components/trace-disclosure";
import { StatusMark } from "@/components/status-mark";
import { Link, useLocation } from "@tanstack/react-router";
import { useHpcProfile } from '@/lib/solver-location-query';
import { solverLocation, type SolverCapability } from '@/lib/solver-location';
import { SolverLocation } from '@/components/solver-location';
import { ErrorState, LoadingState } from '@/components/states';
import { formatDateTime } from '@/lib/format';
import { agentSettings, agentStatus, resetAgentSettings, saveAgentSettings, testAgentSettings, type AgentProbe, type AgentSettings } from "@/features/agent/agent-api";
import { AgentMemorySettings } from '@/features/agent/memory-settings';
import { HpcConnectionSettings } from '@/components/hpc-connection-settings';

type Backup = { id: string; sha256: string; size_bytes: number; created: string; download_url: string; schema_version: number };

const SECTIONS = [
  { id: "general", title: "常规", icon: "nav/theme", lead: "显示偏好只影响这台电脑；保存与计算一律使用 SI。" },
  { id: "ai", title: "AI 模型", icon: "agent/agent", lead: "Agent 用哪家模型、怎么说话。它只能提出方案，批准仍由人完成。" },
  { id: "compute", title: "计算位置", icon: "nav/simulation", lead: "配置超算连接，查看各方法在哪运行。" },
  { id: "data", title: "数据与备份", icon: "object/file", lead: "备份包含整个工程数据库：原件、输入版本、运行结果与计算书。" },
  { id: "report", title: "交付设置", icon: "result/report", lead: "正式导出时预填单位、页眉和页脚。" },
  { id: "about", title: "关于", icon: "status/info", lead: "平台版本、输入格式与快捷键。" },
] as const;
type SectionId = (typeof SECTIONS)[number]["id"];

/** OpenAI 兼容服务的常用地址；只是代填，模型名可改。Agent 需要模型支持函数调用。 */
const PRESETS = [
  { key: "deepseek", name: "DeepSeek", base: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { key: "qwen", name: "通义千问", base: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" },
  { key: "glm", name: "智谱 GLM", base: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4-plus" },
  { key: "kimi", name: "Kimi", base: "https://api.moonshot.cn/v1", model: "moonshot-v1-32k" },
  { key: "ollama", name: "本机 Ollama", base: "http://127.0.0.1:11434/v1", model: "" },
];
const INSTRUCTIONS_LIMIT = 2000;
const SOURCE: Record<AgentSettings["source"], string> = { settings: "本页设置", environment: "宿主环境变量", none: "未配置" };
const KEY_PLACE: Record<string, string> = { system: "系统凭据库（Windows 凭据管理器 / 钥匙串）", memory: "本次运行的内存里（这台机器没有可用的系统凭据库，重启宿主后要重新填写）", environment: "宿主环境变量" };

function SectionHead({ id }: { id: SectionId }) {
  const section = SECTIONS.find((item) => item.id === id)!;
  return <CardHeader><CardTitle className="flex items-center gap-2"><Icon name={section.icon} />{section.title}</CardTitle><CardDescription>{section.lead}</CardDescription></CardHeader>;
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <Item variant="outline"><ItemContent><ItemTitle>{label}</ItemTitle>{hint && <ItemDescription>{hint}</ItemDescription>}</ItemContent><ItemActions>{children}</ItemActions></Item>;
}

/** AI 模型：连接、自定义指令、上下文额度与超时。密钥只写不读。 */
type AiEditState = 'loading' | 'error' | 'dirty' | 'saving' | 'saved' | 'unconfigured' | 'environment' | 'cloud';
const tokenText = (value: number | null | undefined) => value == null ? '' : String(value);
const modelForm = (data: AgentSettings) => ({ base_url: data.base_url, model: data.model, key: '',
  instructions: data.instructions, timeout: tokenText(data.model_timeout_s),
  context_window: tokenText(data.context_window), max_output_tokens: tokenText(data.max_output_tokens) });
function AiSettings({ onState }: { onState: (state: AiEditState) => void }) {
  const formElement = useRef<HTMLFormElement>(null);
  const queries = useQueryClient();
  const settings = useQuery({ queryKey: ["agent-settings"], queryFn: ({ signal }) => agentSettings(signal), retry: false });
  const status = useQuery({ queryKey: ["agent-status"], queryFn: ({ signal }) => agentStatus(signal), retry: false, staleTime: 60_000 });
  const cloud = useQuery({ queryKey: ["cloud-account"], queryFn: ({ signal }) => cloudAccountStatus(signal), retry: false });
  const [showLogin, setShowLogin] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [gatewayUrl, setGatewayUrl] = useState("");
  const [form, setForm] = useState({ base_url: "", model: "", key: "", instructions: "", timeout: "", context_window: "", max_output_tokens: "" });
  const [clearKey, setClearKey] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [probe, setProbe] = useState<AgentProbe | null>(null);
  useEffect(() => {
    if (!settings.data || loaded) return;
    setForm(modelForm(settings.data));
    setLoaded(true);
  }, [settings.data, loaded]);
  const set = (name: keyof typeof form) => (value: string) => { setForm((current) => ({ ...current, [name]: value })); setProbe(null); };
  const refresh = (data: AgentSettings) => {
    queries.setQueryData(["agent-settings"], data);
    void queries.invalidateQueries({ queryKey: ["agent-status"] });
    setForm(modelForm(data)); setClearKey(false);
  };
  const timeout = form.timeout.trim() ? Number(form.timeout) : null;
  const contextWindow = form.context_window.trim() ? Number(form.context_window) : null;
  const maxOutputTokens = form.max_output_tokens.trim() ? Number(form.max_output_tokens) : null;
  const effectiveContext = contextWindow ?? 64000;
  const defaultOutput = Math.min(16384, effectiveContext - 8192);
  const contextInvalid = contextWindow !== null && (!Number.isInteger(contextWindow) || contextWindow < 16384 || contextWindow > 2000000);
  const outputInvalid = maxOutputTokens !== null && (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 256 || maxOutputTokens > 131072 || maxOutputTokens > effectiveContext - 8192);
  const save = useMutation({
    mutationFn: () => saveAgentSettings({ base_url: form.base_url.trim(), model: form.model.trim(), instructions: form.instructions, model_timeout_s: timeout,
      context_window: contextWindow, max_output_tokens: maxOutputTokens,
      ...(form.key.trim() ? { api_key: form.key.trim() } : clearKey ? { api_key: "" } : {}) }),
    onSuccess: data => { refresh(data); toast.success('AI 模型设置已保存'); },
  });
  const reset = useMutation({ mutationFn: resetAgentSettings, onSuccess: refresh });
  const test = useMutation({ mutationFn: () => testAgentSettings({ base_url: form.base_url.trim(), model: form.model.trim(), ...(form.key.trim() ? { api_key: form.key.trim() } : {}) }), onSuccess: setProbe });
  const data = settings.data;
  const preset = PRESETS.find((item) => item.base === form.base_url.trim());
  const dirty = !!data && (form.base_url !== data.base_url || form.model !== data.model || !!form.key.trim() || clearKey || form.instructions !== data.instructions || form.timeout !== tokenText(data.model_timeout_s)
    || form.context_window !== tokenText(data.context_window) || form.max_output_tokens !== tokenText(data.max_output_tokens));
  const signedIn = cloud.data?.status === "signed_in";
  const cloudAi = signedIn && !!cloud.data?.capabilities?.ai_available;
  const cloudModel = cloud.data?.capabilities?.provider_model || cloud.data?.capabilities?.ai_provider_name;
  const usingCloud = cloudAi && data?.source === "environment";
  const activeModel = usingCloud ? data?.model || cloudModel : cloudModel || data?.model;
  const bundledGateway = cloud.data?.gateway_url;
  const login = useMutation({
    mutationFn: () => cloudAccountLogin({ username: username.trim(), password, gateway_url: bundledGateway || gatewayUrl.trim() }),
    onSuccess: async (account) => {
      queries.setQueryData(["cloud-account"], account);
      setShowLogin(false);
      setPassword("");
      await Promise.all([
        queries.invalidateQueries({ queryKey: ["agent-settings"] }),
        queries.invalidateQueries({ queryKey: ["agent-status"] }),
        queries.invalidateQueries({ queryKey: ["agent-sidecar-status"] }),
      ]);
      if (!dirty) setLoaded(false);
    },
  });
  // 环境变量的密钥只在地址不变时沿用
  const keyNeeded = !!data && data.key_source === "environment" && form.base_url.trim().replace(/\/$/, "") !== data.base_url.replace(/\/$/, "") && !form.key.trim();
  const timeoutInvalid = timeout !== null && (!Number.isInteger(timeout) || timeout < 10 || timeout > 180);
  const baseInvalid = !!form.base_url.trim() && (() => { try { return !['http:', 'https:'].includes(new URL(form.base_url.trim()).protocol); } catch { return true; } })();
  const busy = save.isPending || reset.isPending;
  const canSave = dirty && !busy && !timeoutInvalid && !contextInvalid && !outputInvalid && !baseInvalid && !keyNeeded && !!form.base_url.trim() && !!form.model.trim();
  const editState: AiEditState = settings.isError || save.error || reset.error ? 'error' : settings.isPending || !loaded ? 'loading' : busy ? 'saving' : dirty ? 'dirty' : !data?.configured ? 'unconfigured' : usingCloud ? 'cloud' : data.source === 'environment' ? 'environment' : 'saved';
  useEffect(() => onState(editState), [onState, editState]);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); if (canSave) formElement.current?.requestSubmit(); }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [canSave]);

  return <FieldGroup className="settings-ai">
    <Card className="settings-cloud-ai">
      <CardHeader>
        <CardTitle>云端账户提供 AI</CardTitle>
        <CardDescription>{cloudAi ? "当前云端账户可为 Agent 提供模型服务。" : signedIn ? cloud.data?.notice || "当前账户的云端 AI 不可用。" : cloud.isPending ? "正在读取云端账户状态。" : "登录云端账户后可使用云端 AI；也可在高级设置自定义模型服务。"}</CardDescription>
        {!signedIn && !cloud.isPending && <CardAction><Button size="compact" onClick={() => { login.reset(); setShowLogin(true); }}>登录云端账户</Button></CardAction>}
      </CardHeader>
      <CardContent className="settings-ai-facts">
        <Badge variant="secondary">{activeModel || "模型未提供"}</Badge>
        {cloud.data?.account?.ai_remaining_calls != null && <Badge variant="outline">剩余 AI 调用次数 {cloud.data.account.ai_remaining_calls}</Badge>}
        {status.data?.tools != null && <Badge variant="outline">可调用工具数 {status.data.tools}</Badge>}
        <Badge variant={usingCloud ? "success" : "outline"}>来源 · {usingCloud ? "云端账户" : data?.configured ? SOURCE[data.source] : "未配置"}</Badge>
        {cloud.isError && <FieldError>{message(cloud.error)}</FieldError>}
      </CardContent>
    </Card>
    <Dialog open={showLogin} onOpenChange={(open) => {
      if (login.isPending) return;
      setShowLogin(open);
      if (!open) setPassword("");
    }} title="登录云端账户" initialFocus="form"
      actions={<Button type="submit" form="cloud-account-login" variant="primary" loading={login.isPending}>登录</Button>}>
      <form id="cloud-account-login" onSubmit={(event) => { event.preventDefault(); if (!login.isPending) login.mutate(); }}>
        <FieldGroup>
          {!bundledGateway && <Field>
            <FieldLabel htmlFor="cloud-gateway">云端网关地址</FieldLabel>
            <Input id="cloud-gateway" type="url" required value={gatewayUrl} onChange={(event) => setGatewayUrl(event.target.value)} />
          </Field>}
          <Field>
            <FieldLabel htmlFor="cloud-username">账户</FieldLabel>
            <Input id="cloud-username" required minLength={2} maxLength={64} autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} />
          </Field>
          <Field>
            <FieldLabel htmlFor="cloud-password">密码</FieldLabel>
            <Input id="cloud-password" type="password" required maxLength={256} autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
          </Field>
          {login.error && <FieldError>{message(login.error)}</FieldError>}
        </FieldGroup>
      </form>
    </Dialog>
    <Disclosure className="settings-help settings-custom-service" title="高级：自定义模型服务" defaultOpen={false}>
      {settings.isPending ? <LoadingState title="正在读取模型设置" />
        : settings.isError || !data ? <ErrorState title="模型设置读取失败" description={message(settings.error)} action={<Button onClick={() => void settings.refetch()}>重新读取</Button>} />
        : <form ref={formElement} className="settings-ai" data-edit-state={editState} onSubmit={(event) => { event.preventDefault(); if (canSave) save.mutate(); }}>
    <fieldset className="settings-fields" disabled={busy || !loaded}>
    <FieldGroup className="settings-form">
      <Field>
        <FieldLabel>服务商</FieldLabel>
        <ToggleGroup type="single" value={preset?.key || "custom"} className="settings-presets" aria-label="服务商"
          onValueChange={(value) => {
            if (!value) return;
            const item = PRESETS.find((entry) => entry.key === value);
            setForm((current) => item ? { ...current, base_url: item.base, model: item.model || current.model } : { ...current, base_url: preset ? "" : current.base_url });
            setProbe(null);
          }}>
          {PRESETS.map((item) => <ToggleGroupItem key={item.key} value={item.key}>{item.name}</ToggleGroupItem>)}
          <ToggleGroupItem value="custom">其他兼容服务</ToggleGroupItem>
        </ToggleGroup>
      </Field>
      <FieldGroup className="settings-form-pair">
        <Field>
          <FieldLabel htmlFor="ai-base">服务地址</FieldLabel>
          <Input id="ai-base" type="url" required aria-invalid={baseInvalid} value={form.base_url} onChange={(event) => set("base_url")(event.target.value)} placeholder="https://api.example.com/v1" spellCheck={false} autoComplete="off" />
          {baseInvalid && <FieldError>填写以 http:// 或 https:// 开头的完整服务地址。</FieldError>}
        </Field>
        <Field>
          <FieldLabel htmlFor="ai-model">模型名</FieldLabel>
          <Input id="ai-model" required value={form.model} onChange={(event) => set("model")(event.target.value)} placeholder="例如 deepseek-chat" spellCheck={false} autoComplete="off" />
        </Field>
      </FieldGroup>
      <Field>
        <FieldLabel htmlFor="ai-key">API 密钥</FieldLabel>
        <Input id="ai-key" type="password" value={form.key} onChange={(event) => { set("key")(event.target.value); setClearKey(false); }} autoComplete="new-password" spellCheck={false}
          placeholder={clearKey ? "保存后清除已保存的密钥" : !data.has_key || keyNeeded ? "sk-…" : usingCloud ? "沿用云端账户凭证" : data.key_source === "environment" ? `沿用环境变量里的密钥 ${data.key_hint || ""}，留空表示不修改` : `已保存 ${data.key_hint || ""}，留空表示不修改`} />
        {keyNeeded && <FieldError>服务地址已更改，请填写该服务的密钥。</FieldError>}
        <FieldDescription>
          留空保留现有密钥。
          {data.has_key && data.key_source !== "environment" && !clearKey && <> <Button type="button" variant="link" size="compact" onClick={() => { setClearKey(true); setProbe(null); setForm((current) => ({ ...current, key: "" })); }}>清除已保存的密钥</Button></>}
        </FieldDescription>
      </Field>
      <ItemActions className="settings-test">
        <Button type="button" size="compact" loading={test.isPending} disabled={test.isPending || !form.base_url.trim() || !form.model.trim() || keyNeeded} onClick={() => test.mutate()}><Icon name="run/preflight" />测试连接</Button>
        {probe && <span className={probe.ok ? "settings-test-ok" : "settings-test-fail"} role="status">
          <Icon name={probe.ok ? "agent/approve" : "status/warning"} />
          {probe.ok ? `连接正常 · ${probe.model} · ${probe.latency_ms} ms` : probe.message}
        </span>}
        {test.error && <span className="settings-test-fail">{message(test.error)}</span>}
      </ItemActions>

      <Field>
        <FieldLabel htmlFor="ai-instructions">自定义指令</FieldLabel>
        <Textarea id="ai-instructions" value={form.instructions} maxLength={INSTRUCTIONS_LIMIT} rows={4} onChange={(event) => set("instructions")(event.target.value)}
          placeholder="例如：先用一句话给结论；温度用 °C；回路按“回路 1、回路 2”称呼；结论后列出需要人工核对的输入。" />
        <FieldDescription>每次对话都会带上。只影响表达方式和关注点，不能放宽权限、数值核验或批准规则。{form.instructions.length > 0 && `（${form.instructions.length} / ${INSTRUCTIONS_LIMIT}）`}</FieldDescription>
      </Field>
      <FieldGroup className="settings-form-pair">
        <Field>
          <FieldLabel htmlFor="ai-context">上下文窗口（token）</FieldLabel>
          <Input id="ai-context" type="number" min={16384} max={2000000} step={1} value={form.context_window} placeholder="64000" aria-invalid={contextInvalid}
            onChange={(event) => set("context_window")(event.target.value)} />
          {contextInvalid ? <FieldError>填写 16384–2000000 之间的整数。</FieldError> : <FieldDescription>按服务商给该模型的实际额度填写；不知道时留空，使用 64000。长对话接近额度时自动整理摘要。</FieldDescription>}
        </Field>
        <Field>
          <FieldLabel htmlFor="ai-output">最大输出（token）</FieldLabel>
          <Input id="ai-output" type="number" min={256} max={Math.min(131072, effectiveContext - 8192)} step={1} value={form.max_output_tokens}
            placeholder={String(contextInvalid ? 16384 : defaultOutput)} aria-invalid={outputInvalid} onChange={(event) => set("max_output_tokens")(event.target.value)} />
          {outputInvalid ? <FieldError>填写 256–131072 之间的整数，且至少给输入留 8192 token。</FieldError> : <FieldDescription>须在服务商支持的输出额度内。留空默认最多 16384，较小上下文会相应降低。</FieldDescription>}
        </Field>
      </FieldGroup>
      <Field className="settings-timeout">
        <FieldLabel htmlFor="ai-timeout">单次模型请求超时</FieldLabel>
        <InputGroup className="settings-inline">
          <InputGroupInput id="ai-timeout" type="number" min={10} max={180} step={1} value={form.timeout} placeholder="30" aria-invalid={timeoutInvalid}
            onChange={(event) => set("timeout")(event.target.value)} />
          <InputGroupAddon align="inline-end">秒</InputGroupAddon>
        </InputGroup>
        {timeoutInvalid ? <FieldError>取 10–180 之间的整数秒。</FieldError> : <FieldDescription>网络慢或模型较大时调高；新建任务起生效。留空用默认 30 秒。</FieldDescription>}
      </Field>
    </FieldGroup>
    </fieldset>
    <Disclosure className="settings-help muted" title="连接协议与密钥保存方式"><p>服务需兼容 OpenAI /chat/completions 并支持函数调用；预设只代填地址。也可由平台的 CABLESIM_LLM_* 环境变量提供配置。</p><p>密钥存放在{KEY_PLACE[data.key_storage] || '当前配置指定的位置'}；页面无法读回密钥，不写入数据库与日志。</p></Disclosure>

    <ItemActions className="settings-actions">
      <Button type="submit" variant="primary" loading={save.isPending} disabled={!canSave}>保存</Button>
      {dirty && <Button type="button" variant="ghost" disabled={busy} onClick={() => { setLoaded(false); setProbe(null); setClearKey(false); save.reset(); reset.reset(); }}>放弃修改</Button>}
      {data.source === "settings" && <Button type="button" variant="ghost" disabled={busy} loading={reset.isPending} onClick={() => reset.mutate()}>{data.environment.api_key ? "改回环境变量配置" : "清除本页设置"}</Button>}
      {(save.error || reset.error) && <FieldError>{message(save.error || reset.error)}</FieldError>}
    </ItemActions>
        </form>}
    </Disclosure>
  </FieldGroup>;
}

/** 设置：左侧分类，右侧当前分类的内容；分类写在地址里，可以直接链接到“AI 模型”。 */
export function SettingsPage() {
  const { theme, search, navigate } = usePageTheme();
  const queries = useQueryClient();
  const pathname = useLocation({ select: location => location.pathname });
  const current: SectionId = pathname === '/settings/compute' ? 'compute' : SECTIONS.some((item) => item.id === search.section) ? (search.section as SectionId) : "general";
  const [aiState, setAiState] = useState<AiEditState>('loading');
  const profile = useHpcProfile(current === 'compute');
  const [reducedMotion, setReducedMotion] = useState(preferences().reducedMotion);
  const [studyGuide, setStudyGuide] = useState(preferences().studyGuide !== false);
  const [restore, setRestore] = useState<Backup | null>(null);
  const [confirmBackup, setConfirmBackup] = useState(false);
  const deliveryForm = useForm({ defaultValues: deliveryDefaults() });
  const health = useQuery({ queryKey: ["host-health"], queryFn: async ({ signal }) => record(await responseData(api.GET("/api/health", { signal })), "平台状态"), retry: false });
  const catalog = useQuery({ queryKey: ["method-catalog"], queryFn: ({ signal }) => methodCatalog(signal) });
  const backups = useQuery({ queryKey: ["database-backups"], queryFn: async ({ signal }) => (await responseData(api.GET("/api/database/backups", { signal }))) as unknown as Backup[], enabled: current === "data" });
  const pending = useQuery({ queryKey: ["database-restore"], queryFn: async ({ signal }) => record(await responseData(api.GET("/api/database/restores/current", { signal })), "恢复状态"), enabled: current === "data" });
  const createBackup = useMutation({
    mutationFn: async () => responseData(api.POST("/api/database/backups", { body: { request_id: crypto.randomUUID() } })),
    onSuccess: () => { setConfirmBackup(false); toast.success('工程数据库已备份'); return queries.invalidateQueries({ queryKey: ["database-backups"] }); },
  });
  const requestRestore = useMutation({
    mutationFn: async (backup: Backup) => responseData(api.POST("/api/database/restores", { body: { request_id: crypto.randomUUID(), backup_id: backup.id, sha256: backup.sha256, confirm_replace: true } })),
    onSuccess: () => { setRestore(null); toast.success('已安排恢复，重启宿主后生效'); void queries.invalidateQueries({ queryKey: ["database-restore"] }); },
  });

  const setTheme = (next: "light" | "dark") => {
    savePreferences({ theme: next, reducedMotion, studyGuide });
    toast.success(next === 'dark' ? '已切换深色主题' : '已切换浅色主题');
    void navigate({ to: "/settings", search: { theme: next, section: current }, replace: true });
  };
  const setMotion = (next: boolean) => { setReducedMotion(next); savePreferences({ theme, reducedMotion: next, studyGuide }); toast.success('动态偏好已保存'); };
  const setGuide = (next: boolean) => { setStudyGuide(next); savePreferences({ theme, reducedMotion, studyGuide: next }); toast.success('上手引导偏好已保存'); };
  const plugins = (catalog.data || []).map(optionalRecord);
  const capabilities = plugins.flatMap(plugin => (Array.isArray(plugin.capabilities) ? plugin.capabilities : []).map(value => ({ plugin, capability: optionalRecord(value) as SolverCapability & { title?: string } })));
  const groups = [
    { key: "local", title: "本机" },
    { key: "slurm", title: "超算" },
  ].map(group => ({ ...group, rows: profile.data ? capabilities.filter(({ plugin, capability }) => solverLocation(text(optionalRecord(plugin.method).plugin_id), capability, profile.data).location === group.key) : [] }));
  const restoreState = text(pending.data?.status);

  return (
    <WorkbenchPage path="工作台" title="设置" status={current === 'ai' ? <StatusMark kind={aiState === 'error' ? 'error' : aiState === 'dirty' || aiState === 'unconfigured' ? 'draft' : aiState === 'saving' || aiState === 'loading' ? 'running' : aiState === 'environment' || aiState === 'cloud' ? 'current' : 'saved'} label={{ loading: '读取中', error: '读取或保存失败', dirty: '修改未保存', saving: '保存中', saved: '已保存 · 下一条消息起生效', unconfigured: '待配置', environment: '使用环境配置', cloud: '使用云端账户' }[aiState]} /> : current === 'general' ? <StatusMark kind="current" label="修改即时生效" /> : null} actions={null}>
      <div className="settings-layout" data-page="settings" data-state={health.isPending ? "loading" : health.error ? "error" : "success"}>
        <nav aria-label="设置分类" className="settings-navigation">
          {SECTIONS.map(item => <Button key={item.id} asChild variant="ghost" data-selected={item.id === current || undefined}><Link to="/settings" search={{ theme, section: item.id }} replace activeOptions={{ exact: true, includeSearch: true }}><Icon name={item.icon} />{item.title}</Link></Button>)}
        </nav>
        <Card className="min-w-0"><SectionHead id={current} /><Separator /><CardContent className="wb-stack">
          {current === "general" && <>
            <ItemGroup className="gap-2">
              <Row label="主题" hint="浅色或深色，图表与温度场配色随之切换">
                <RadioGroup aria-label="主题" value={theme} onValueChange={value => setTheme(value as "light" | "dark")} className="settings-theme-options">
                  <label><RadioGroupItem value="light" /><span>浅色</span></label>
                  <label><RadioGroupItem value="dark" /><span>深色</span></label>
                </RadioGroup>
              </Row>
              <Row label="减少动态" hint="关闭过渡与数值滚动动画"><Switch checked={reducedMotion} onCheckedChange={setMotion} aria-label="减少动态" /></Row>
              <Row label="研究上手引导" hint="首次进入尚未运行的研究时显示三步开始提示"><Switch checked={studyGuide} onCheckedChange={setGuide} aria-label="研究上手引导" /></Row>
            </ItemGroup>
            <Disclosure title="单位与数值">
            <FieldDescription>保存与计算一律使用 SI；界面按物理量换算成工程单位显示，悬停可看完整精度。</FieldDescription>
            <Table className="settings-units">
              <TableHeader><TableRow><TableHead>物理量</TableHead><TableHead>界面显示</TableHead><TableHead>保存（SI）</TableHead></TableRow></TableHeader>
              <TableBody>
                {[["长度 · 尺寸", "mm / m", "m"], ["温度", "°C", "K"], ["电流", "A", "A"], ["热阻率", "K·m/W", "K·m/W"], ["损耗", "W/m", "W/m"], ["电阻", "Ω/km", "Ω/m"]].map(([q, ui, si]) => <TableRow key={q}><TableCell>{q}</TableCell><TableCell>{ui}</TableCell><TableCell className="text-muted-foreground">{si}</TableCell></TableRow>)}
              </TableBody>
            </Table></Disclosure>
          </>}
          {current === "ai" && <><AiSettings onState={setAiState} /><AgentMemorySettings /></>}
          {current === "compute" && <><HpcConnectionSettings /><FieldGroup className="settings-compute">
            {catalog.isError || profile.isError ? <ErrorState title="计算位置读取失败" description={message(catalog.error || profile.error)} action={<Button onClick={() => { void catalog.refetch(); void profile.refetch(); }}>重试</Button>} />
              : catalog.isPending || profile.isPending ? <LoadingState title="读取配置中" /> : <>
                {groups.map(group => <Card key={group.key} className="settings-card" aria-label={`${group.title}能力`}>
                  <CardHeader><CardTitle>{group.title}</CardTitle><CardDescription>{group.rows.length} 项能力</CardDescription></CardHeader>
                  <ItemGroup>{group.rows.map(({ plugin, capability }) => <Item key={text(optionalRecord(plugin.method).plugin_id) + ':' + capability.id}>
                    <ItemContent><ItemTitle>{capability.title || capability.id}</ItemTitle><ItemDescription>{text(plugin.name)} · {text(optionalRecord(plugin.method).version)}</ItemDescription></ItemContent>
                    <SolverLocation pluginId={text(optionalRecord(plugin.method).plugin_id)} capability={capability} prefix={false} />
                  </Item>)}{!group.rows.length && <FieldDescription>没有能力</FieldDescription>}</ItemGroup>
                </Card>)}
              </>}
          </FieldGroup></>}
          {current === "compute" && <p className="settings-link"><Link to="/runs" search={{ theme }}>超算作业在“运行与作业”中查看<Icon name="action/arrow-right" /></Link></p>}
          {current === "data" && <>
            {restoreState === "pending_restart" && <Alert variant="warning"><AlertDescription>已安排恢复，重启宿主后生效。</AlertDescription></Alert>}
            <ItemActions className="flex-wrap">
              <Button variant="primary" loading={createBackup.isPending} onClick={() => { createBackup.reset(); setConfirmBackup(true); }}><Icon name="action/save" />立即备份</Button>
              <FieldDescription>恢复会在下次启动时替换当前数据库，并先保留一份替换前的副本。</FieldDescription>
              {pending.error && <FieldError>恢复状态读取失败。<Button size="compact" onClick={() => void pending.refetch()}>重新读取</Button></FieldError>}
            </ItemActions>
            {backups.isError ? <FieldError>{message(backups.error)}</FieldError> : (backups.data || []).length ? (
              <Table>
                <TableHeader><TableRow><TableHead>时间</TableHead><TableHead className="numeric">大小</TableHead><TableHead>追溯</TableHead><TableHead /></TableRow></TableHeader>
                <TableBody>{[...(backups.data || [])].reverse().map((b) => <TableRow key={b.id}>
                  <TableCell>{formatDateTime(b.created)}</TableCell>
                  <TableCell className="numeric">{(b.size_bytes / 1048576).toFixed(1)} MB</TableCell>
                  <TableCell><TraceDisclosure title="追溯信息" copyText={b.sha256}><code>{b.sha256}</code></TraceDisclosure></TableCell>
                  <TableCell className="settings-row-actions"><Button asChild variant="ghost" size="compact"><a href={b.download_url} download>下载</a></Button><Button size="compact" variant="ghost" disabled={pending.isPending || !!pending.error || restoreState === 'pending_restart'} onClick={() => { requestRestore.reset(); setRestore(b); }}>恢复</Button></TableCell>
                </TableRow>)}</TableBody>
              </Table>
            ) : backups.isPending ? <LoadingState title="正在读取备份" /> : <Empty><EmptyHeader><EmptyTitle>还没有备份。</EmptyTitle></EmptyHeader></Empty>}
          </>}
          {current === "report" && <Form {...deliveryForm}><form className="wb-stack" onSubmit={deliveryForm.handleSubmit(values => {
            try { saveDeliveryDefaults(values); deliveryForm.reset(values); toast.success('交付设置已保存到此设备'); }
            catch (error) { toast.error(message(error)); }
          })}>
            {([['organization','单位名称'],['header','页眉'],['footer','页脚']] as const).map(([key,label]) =>
              <FormField key={key} control={deliveryForm.control} name={key} render={({ field }) => <FormItem>
                <FormLabel>{label}</FormLabel><FormControl><Input {...field} maxLength={key === 'organization' ? 120 : 160} /></FormControl>
                {key === 'organization' && <FormDescription>用于正式导出文档的署名。</FormDescription>}
              </FormItem>} />)}
            <Separator /><Button type="submit" variant="primary" className="self-start">保存交付设置</Button>
          </form></Form>}
          {current === "about" && (health.isPending ? <LoadingState title="正在读取平台信息" /> : health.isError ? <ErrorState title="平台信息读取失败" description={message(health.error)} action={<Button onClick={() => void health.refetch()}>重新读取</Button>} /> : <ItemGroup className="gap-2">
            <Row label="平台">{health.data?.status === "ok" ? "运行正常" : "状态待确认"} · {text(health.data?.version) || "版本未提供"}</Row>
            <Row label="输入格式"><span title={text(health.data?.model_version) || undefined}>{/^cablesim\.domain\/\d+$/.test(text(health.data?.model_version)) ? `电缆工程输入 · 第 ${text(health.data?.model_version).split('/')[1]} 版` : text(health.data?.model_version) ? '格式已声明' : '未提供'}</span></Row>
            <Row label="快捷键">Ctrl+B 侧栏 · Ctrl+S 保存 · Ctrl+Z / Ctrl+Shift+Z 撤销与重做</Row>
          </ItemGroup>)}
        </CardContent></Card>
      </div>
      <AlertDialog open={confirmBackup || !!restore} onOpenChange={open => {
        if (!open && !createBackup.isPending && !requestRestore.isPending) { setRestore(null); setConfirmBackup(false); }
      }}><AlertDialogContent><AlertDialogHeader>
        <AlertDialogTitle>{restore ? '恢复到这个备份？' : '创建工程数据库备份'}</AlertDialogTitle>
        <AlertDialogDescription>{restore ? `下次重启宿主时会用 ${formatDateTime(restore.created)} 的备份替换工程数据库，并保留替换前的副本。` : '备份包含当前工程、型号、保存运行及交付档案。'}</AlertDialogDescription>
      </AlertDialogHeader>
        {(restore ? requestRestore.error : createBackup.error) && <FieldError>{message(restore ? requestRestore.error : createBackup.error)}</FieldError>}
        <AlertDialogFooter><AlertDialogCancel disabled={requestRestore.isPending || createBackup.isPending}>取消</AlertDialogCancel>
          <Button variant={restore ? 'destructive' : 'primary'} loading={requestRestore.isPending || createBackup.isPending}
            onClick={() => restore ? requestRestore.mutate(restore) : createBackup.mutate()}>{restore ? '安排恢复' : '确认创建备份'}</Button>
        </AlertDialogFooter>
      </AlertDialogContent></AlertDialog>
    </WorkbenchPage>
  );
}
