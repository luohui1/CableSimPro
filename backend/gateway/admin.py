"""Self-contained Web Admin Console (/admin) and Admin REST API for Enterprise Cloud Gateway."""
from __future__ import annotations

from hashlib import sha256
import hmac
import ipaddress
import os
import secrets
import threading
from time import monotonic

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import HTMLResponse
from pydantic import Field

from .. import __version__
from ..schemas import StrictModel
from .store import GatewayError, GatewayStore
from .upstream import UpdateUpstreamAiRequest, UpdateUpstreamHpcRequest, UpstreamManager

COOKIE_NAME = 'cablesim_admin_session'
RATE_WINDOW_S = 300.0
MAX_FAILED_ATTEMPTS = 8
PLACEHOLDER_PASSWORDS = frozenset({'<replace-with-strong-admin-password>', 'changeme', 'password'})


class AdminLoginRequest(StrictModel):
    password: str = Field(min_length=1, max_length=256)


class AdminCreateAccountRequest(StrictModel):
    username: str = Field(min_length=2, max_length=64)
    password: str = Field(min_length=8, max_length=256)
    display_name: str | None = Field(default=None, max_length=80)
    valid_days: int = Field(default=30, ge=1, le=3650)
    hpc_core_hours: float = Field(default=50.0, ge=0.0, le=100_000.0)
    ai_calls: int = Field(default=200, ge=0, le=1_000_000)
    note: str = Field(default='', max_length=300)


class AdminUpdateAccountRequest(StrictModel):
    password: str | None = Field(default=None, min_length=8, max_length=256)
    display_name: str | None = Field(default=None, max_length=80)
    valid_days: int | None = Field(default=None, ge=1, le=3650)
    expires_at: str | None = Field(default=None, max_length=64)
    hpc_core_hours: float | None = Field(default=None, ge=0.0, le=100_000.0)
    ai_calls: int | None = Field(default=None, ge=0, le=1_000_000)
    disabled: bool | None = None
    note: str | None = Field(default=None, max_length=300)


def configured_admin_digest() -> str | None:
    secret = (os.environ.get('GATEWAY_ADMIN_PASSWORD') or '').strip()
    if len(secret) < 8 or secret.lower() in PLACEHOLDER_PASSWORDS:
        return None
    return sha256(secret.encode('utf-8')).hexdigest()


def _trusted_proxy_networks() -> list[ipaddress.IPv4Network | ipaddress.IPv6Network]:
    raw = (os.environ.get('GATEWAY_TRUSTED_PROXIES') or '').strip()
    if not raw:
        return []
    networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    for item in raw.split(','):
        token = item.strip()
        if not token:
            continue
        try:
            networks.append(ipaddress.ip_network(token, strict=False))
        except ValueError:
            continue
    return networks


def _parse_ip(raw_host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    cleaned = raw_host.strip().strip('[]').split('%', 1)[0]
    if not cleaned:
        return None
    try:
        ip = ipaddress.ip_address(cleaned)
    except ValueError:
        return None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return ip.ipv4_mapped
    return ip


def _ip_in_networks(
    ip: ipaddress.IPv4Address | ipaddress.IPv6Address | None,
    networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network],
) -> bool:
    if ip is None:
        return False
    for net in networks:
        if ip.version == net.version and ip in net:
            return True
    return False


def verified_client_ip(request: Request) -> str:
    """Extract client IP only from peer connection, or right-to-left XFF when peer is a trusted proxy."""
    peer = request.client.host if request.client and request.client.host else 'unknown'
    networks = _trusted_proxy_networks()
    peer_ip = _parse_ip(peer)
    if not networks or not _ip_in_networks(peer_ip, networks):
        return str(peer_ip) if peer_ip is not None else peer
    forwarded = [part.strip() for part in (request.headers.get('x-forwarded-for') or '').split(',') if part.strip()]
    last_valid = str(peer_ip)
    for hop in reversed(forwarded):
        hop_ip = _parse_ip(hop)
        if hop_ip is None:
            return last_valid
        last_valid = str(hop_ip)
        if not _ip_in_networks(hop_ip, networks):
            return str(hop_ip)
    return last_valid


def is_https(request: Request) -> bool:
    if request.url.scheme == 'https':
        return True
    peer = request.client.host if request.client and request.client.host else ''
    networks = _trusted_proxy_networks()
    if not networks or not _ip_in_networks(_parse_ip(peer), networks):
        return False
    protos = [p.strip().lower() for p in (request.headers.get('x-forwarded-proto') or '').split(',') if p.strip()]
    return bool(protos and protos[-1] == 'https')


class LoginRateLimiter:
    def __init__(self, *, code: str, message: str, max_attempts: int = MAX_FAILED_ATTEMPTS, window_s: float = RATE_WINDOW_S):
        self.code = code
        self.message = message
        self.max_attempts = max_attempts
        self.window_s = window_s
        self._failures: dict[str, list[float]] = {}
        self._guard = threading.Lock()

    def check(self, key: str) -> None:
        now = monotonic()
        with self._guard:
            recent = [t for t in self._failures.get(key, []) if now - t < self.window_s]
            if recent:
                self._failures[key] = recent
            else:
                self._failures.pop(key, None)
            if len(recent) >= self.max_attempts:
                raise GatewayError(self.code, self.message, 429)

    def record_failure(self, key: str) -> None:
        now = monotonic()
        with self._guard:
            recent = [t for t in self._failures.get(key, []) if now - t < self.window_s]
            recent.append(now)
            self._failures[key] = recent

    def clear(self, key: str) -> None:
        with self._guard:
            self._failures.pop(key, None)


def render_admin_html(nonce: str) -> str:
    return ADMIN_HTML_TEMPLATE.replace('__CSP_NONCE__', nonce).replace('__PRODUCT_VERSION__', __version__)


def make_admin_router(
    store: GatewayStore,
    capabilities_fn,
    upstream: UpstreamManager | None = None,
    *,
    ai_transport=None,
) -> APIRouter:
    router = APIRouter(tags=['gateway-admin'])
    limiter = LoginRateLimiter(
        code='ADMIN_RATE_LIMITED',
        message='管理员密码尝试次数过多，请 5 分钟后再试。',
    )

    def require_admin(request: Request) -> str:
        expected = configured_admin_digest()
        if expected is None:
            raise GatewayError(
                'ADMIN_NOT_CONFIGURED',
                '企业云网关尚未配置 GATEWAY_ADMIN_PASSWORD（至少 8 位），请在服务器 .env 中设置后重启服务。',
                503,
            )
        auth_header = request.headers.get('authorization') or ''
        token = ''
        via_cookie = False
        if auth_header.startswith('Bearer '):
            token = auth_header[7:].strip()
        elif request.cookies.get(COOKIE_NAME):
            token = request.cookies.get(COOKIE_NAME) or ''
            via_cookie = True

        if not token or not store.verify_admin_session(token, expected):
            raise GatewayError('ADMIN_AUTH_REQUIRED', '请先登录网关管理后台。', 401)
        if via_cookie and request.method not in ('GET', 'HEAD', 'OPTIONS'):
            if request.headers.get('x-cablesim-admin') != '1':
                raise GatewayError('ADMIN_CSRF_REJECTED', '缺少管理台安全请求头，已拒绝跨站操作。', 403)
        return token

    @router.get('/admin', response_class=HTMLResponse, include_in_schema=False)
    @router.get('/admin/', response_class=HTMLResponse, include_in_schema=False)
    def admin_page():
        nonce = secrets.token_urlsafe(18)
        html = render_admin_html(nonce)
        csp = (
            f"default-src 'self'; "
            f"script-src 'self' 'nonce-{nonce}'; "
            f"style-src 'self' 'nonce-{nonce}'; "
            f"img-src 'self' data:; "
            f"connect-src 'self'; "
            f"frame-ancestors 'none'; "
            f"base-uri 'none'; "
            f"form-action 'self'"
        )
        return HTMLResponse(
            html,
            headers={
                'Content-Security-Policy': csp,
                'X-Frame-Options': 'DENY',
                'Referrer-Policy': 'no-referrer',
            },
        )

    @router.get('/api/gateway/v1/admin/session')
    def admin_session(request: Request):
        expected = configured_admin_digest()
        if expected is None:
            return {'configured': False, 'authenticated': False, 'version': __version__}
        auth_header = request.headers.get('authorization') or ''
        token = auth_header[7:].strip() if auth_header.startswith('Bearer ') else (request.cookies.get(COOKIE_NAME) or '')
        valid = bool(token and store.verify_admin_session(token, expected))
        return {'configured': True, 'authenticated': valid, 'version': __version__}

    @router.post('/api/gateway/v1/admin/login')
    def admin_login(body: AdminLoginRequest, request: Request, response: Response):
        expected = configured_admin_digest()
        if expected is None:
            raise GatewayError(
                'ADMIN_NOT_CONFIGURED',
                '企业云网关尚未配置 GATEWAY_ADMIN_PASSWORD（至少 8 位），请在服务器 .env 中设置后重启服务。',
                503,
            )
        ip = verified_client_ip(request)
        limiter.check(ip)
        candidate = sha256(body.password.encode('utf-8')).hexdigest()
        if not hmac.compare_digest(candidate, expected):
            limiter.record_failure(ip)
            raise GatewayError('ADMIN_AUTH_INVALID', '管理员口令错误。', 401)
        limiter.clear(ip)
        hours = int(os.environ.get('CABLESIM_ADMIN_SESSION_HOURS', '12'))
        created = store.create_admin_session(expected, session_hours=hours)
        response.set_cookie(
            key=COOKIE_NAME,
            value=created['token'],
            max_age=max(1, hours) * 3600,
            httponly=True,
            samesite='strict',
            secure=is_https(request),
            path='/',
        )
        return {'authenticated': True, 'expires_at': created['expires_at']}

    @router.post('/api/gateway/v1/admin/logout')
    def admin_logout(request: Request, response: Response):
        auth_header = request.headers.get('authorization') or ''
        token = auth_header[7:].strip() if auth_header.startswith('Bearer ') else (request.cookies.get(COOKIE_NAME) or '')
        if token and (auth_header.startswith('Bearer ') or request.headers.get('x-cablesim-admin') == '1'):
            store.revoke_admin_session(token)
        response.delete_cookie(key=COOKIE_NAME, path='/')
        return {'authenticated': False}

    @router.get('/api/gateway/v1/admin/overview')
    def admin_overview(_token: str = Depends(require_admin)):
        return {
            'version': __version__,
            'capabilities': capabilities_fn(),
            **store.overview(),
        }

    @router.post('/api/gateway/v1/admin/accounts', status_code=201)
    def admin_create_account(body: AdminCreateAccountRequest, _token: str = Depends(require_admin)):
        account = store.create_account(
            body.username,
            body.password,
            display_name=body.display_name,
            valid_days=body.valid_days,
            hpc_core_hours=body.hpc_core_hours,
            ai_calls=body.ai_calls,
            note=body.note,
        )
        return {'account': account}

    @router.patch('/api/gateway/v1/admin/accounts/{username}')
    def admin_update_account(username: str, body: AdminUpdateAccountRequest, _token: str = Depends(require_admin)):
        account = store.update_account(
            username,
            password=body.password,
            display_name=body.display_name,
            valid_days=body.valid_days,
            expires_at=body.expires_at,
            hpc_core_hours=body.hpc_core_hours,
            ai_calls=body.ai_calls,
            disabled=body.disabled,
            note=body.note,
        )
        return {'account': account}

    @router.post('/api/gateway/v1/admin/accounts/{username}/revoke-sessions')
    def admin_revoke_sessions(username: str, _token: str = Depends(require_admin)):
        store.account_summary(username)
        revoked = store.revoke_user_sessions(username)
        return {'username': username, 'revoked_sessions': revoked}

    @router.get('/api/gateway/v1/admin/accounts/{username}/usage')
    def admin_account_usage(username: str, _token: str = Depends(require_admin)):
        return store.account_usage(username)

    def require_upstream() -> UpstreamManager:
        if upstream is None:
            raise GatewayError('UPSTREAM_MANAGER_DISABLED', '当前实例未挂载上游配置管理器。', 503)
        return upstream

    @router.get('/api/gateway/v1/admin/upstream')
    def admin_get_upstream(_token: str = Depends(require_admin)):
        return require_upstream().public_view()

    @router.put('/api/gateway/v1/admin/upstream/ai')
    def admin_save_upstream_ai(body: UpdateUpstreamAiRequest, _token: str = Depends(require_admin)):
        saved = require_upstream().save_ai(body)
        return {'ai': saved, 'capabilities': capabilities_fn()}

    @router.post('/api/gateway/v1/admin/upstream/ai/test')
    def admin_test_upstream_ai(_token: str = Depends(require_admin)):
        return require_upstream().probe_ai(transport=ai_transport)

    @router.put('/api/gateway/v1/admin/upstream/hpc')
    def admin_save_upstream_hpc(body: UpdateUpstreamHpcRequest, _token: str = Depends(require_admin)):
        saved = require_upstream().save_hpc(body)
        return {'hpc': saved, 'capabilities': capabilities_fn()}

    @router.post('/api/gateway/v1/admin/upstream/hpc/test')
    def admin_test_upstream_hpc(_token: str = Depends(require_admin)):
        return require_upstream().probe_hpc()

    return router


ADMIN_HTML_TEMPLATE = """<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>CableSimPro · 企业云网关管理台</title>
<style nonce="__CSP_NONCE__">
:root, [data-theme="light"] {
  --ground: #f5f5f3;
  --panel: #ffffff;
  --fill: #f0efec;
  --hover: #e7e5e0;
  --line: #e2e0da;
  --control-border: #c8c5bd;
  --text: #1c1b19;
  --text-secondary: #625f59;
  --copper: #a65e2e;
  --on-copper: #ffffff;
  --success: #1f7a4c;
  --attention: #9a6700;
  --error: #b93829;
  --shadow: 0 8px 28px rgba(20, 19, 17, 0.12);
}
[data-theme="dark"] {
  --ground: #141413;
  --panel: #1d1d1b;
  --fill: #272624;
  --hover: #32312e;
  --line: #2e2d2a;
  --control-border: #484641;
  --text: #ededeb;
  --text-secondary: #a19e97;
  --copper: #c47743;
  --on-copper: #ffffff;
  --success: #3fb977;
  --attention: #d29922;
  --error: #e5534b;
  --shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--ground);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  line-height: 1.55;
  font-variant-numeric: tabular-nums;
}
h1, h2, h3, p, dl, dd { margin: 0; }
button, input, select, textarea { font: inherit; color: inherit; }
button { cursor: pointer; }
button:disabled { opacity: 0.48; cursor: not-allowed; }
.hidden { display: none !important; }
.topbar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 24px;
  background: var(--panel);
  border-bottom: 1px solid var(--line);
}
.brand { display: flex; align-items: baseline; gap: 8px; }
.brand strong { font-size: 16px; font-weight: 600; letter-spacing: -0.01em; }
.brand strong span { color: var(--copper); }
.badge-version {
  font-size: 12px;
  color: var(--text-secondary);
  background: var(--fill);
  padding: 2px 8px;
  border-radius: 999px;
}
.topbar-right { margin-left: auto; display: flex; align-items: center; gap: 8px; }
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 14px;
  border-radius: 999px;
  border: 1px solid var(--control-border);
  background: var(--panel);
  font-size: 13px;
  white-space: nowrap;
}
.btn:not(:disabled):hover { background: var(--hover); }
.btn-copper { background: var(--copper); border-color: var(--copper); color: var(--on-copper); font-weight: 500; }
.btn-copper:not(:disabled):hover { filter: brightness(0.95); background: var(--copper); }
.btn-danger { color: var(--error); border-color: var(--error); background: transparent; }
.btn-small { height: 26px; padding: 0 10px; font-size: 12px; }
.container { max-width: 1360px; margin: 0 auto; padding: 24px; display: flex; flex-direction: column; gap: 20px; }
.auth-card {
  max-width: 440px;
  margin: 72px auto;
  padding: 28px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 12px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.auth-card h1 { font-size: 18px; }
.muted { color: var(--text-secondary); font-size: 13px; }
.ok-text { color: var(--success); font-size: 13px; }
.error-text { color: var(--error); font-size: 13px; }
.form-error { margin-top: 10px; }
.probe-status { margin-top: 8px; padding: 8px 12px; border-radius: 6px; background: var(--fill); border: 1px solid var(--line); }
.field textarea { height: auto; min-height: 84px; padding: 8px 10px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; resize: vertical; }
.preset-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 8px; }
.upstream-card { border: 1px solid var(--line); border-radius: 10px; padding: 16px; background: var(--ground); display: flex; flex-direction: column; gap: 10px; }
.upstream-card + .upstream-card { margin-top: 14px; }
.upstream-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.upstream-head h3 { font-size: 14px; font-weight: 600; }
.kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; }
@media (max-width: 1024px) { .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 640px) { .kpi-grid { grid-template-columns: 1fr; } }
.kpi-card {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.kpi-title { font-size: 12px; color: var(--text-secondary); }
.kpi-value { font-size: 22px; font-weight: 600; line-height: 1.3; }
.kpi-sub { font-size: 12px; color: var(--text-secondary); display: flex; flex-wrap: wrap; gap: 8px; }
.panel { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--line);
}
.search-input, .field input, .field textarea {
  height: 34px;
  padding: 0 10px;
  border: 1px solid var(--control-border);
  border-radius: 6px;
  background: var(--panel);
}
.search-input { min-width: 240px; }
.filter-pills { display: inline-flex; background: var(--fill); padding: 2px; border-radius: 999px; gap: 2px; }
.filter-pill {
  border: 0;
  background: transparent;
  height: 28px;
  padding: 0 12px;
  border-radius: 999px;
  font-size: 12px;
  color: var(--text-secondary);
}
.filter-pill.active { background: var(--panel); color: var(--text); font-weight: 600; }
.toolbar-actions { margin-left: auto; display: flex; gap: 8px; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; text-align: left; font-size: 13px; }
th, td { padding: 10px 14px; border-bottom: 1px solid var(--line); vertical-align: middle; white-space: nowrap; }
th { background: var(--fill); color: var(--text-secondary); font-weight: 500; font-size: 12px; }
tr:hover td { background: var(--hover); }
.cell-note { max-width: 200px; overflow: hidden; text-overflow: ellipsis; color: var(--text-secondary); }
.status-dot { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; }
.status-dot::before { content: ""; width: 7px; height: 7px; border-radius: 999px; background: currentColor; }
.st-active { color: var(--success); }
.st-disabled { color: var(--error); }
.st-expired { color: var(--attention); }
.quota-cell { min-width: 170px; display: flex; flex-direction: column; gap: 4px; }
.quota-bar { appearance: none; width: 100%; height: 5px; border: 0; background: var(--fill); border-radius: 999px; overflow: hidden; }
.quota-bar::-webkit-progress-bar { background: var(--fill); border-radius: 999px; }
.quota-bar::-webkit-progress-value { background: var(--text); border-radius: 999px; }
.quota-bar::-moz-progress-bar { background: var(--text); border-radius: 999px; }
.quota-bar.warn::-webkit-progress-value { background: var(--attention); }
.quota-bar.warn::-moz-progress-bar { background: var(--attention); }
.quota-bar.full::-webkit-progress-value { background: var(--error); }
.quota-bar.full::-moz-progress-bar { background: var(--error); }
.row-actions { display: flex; gap: 6px; }
.empty-box { padding: 36px 18px; text-align: center; color: var(--text-secondary); }
dialog {
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel);
  color: var(--text);
  padding: 22px 24px;
  width: min(560px, calc(100vw - 32px));
  max-height: calc(100vh - 40px);
  box-shadow: var(--shadow);
}
dialog.wide { width: min(860px, calc(100vw - 32px)); }
dialog::backdrop { background: rgba(15, 15, 14, 0.48); }
.dialog-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 16px; }
.dialog-head h2 { font-size: 16px; }
.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.field { display: flex; flex-direction: column; gap: 5px; font-size: 12px; color: var(--text-secondary); }
.field.full { grid-column: 1 / -1; }
.field-inline { display: flex; gap: 6px; }
.field-inline input { flex: 1; min-width: 0; }
.rebind-check { display: flex; align-items: center; gap: 6px; color: var(--attention); font-size: 12px; margin-top: 4px; }
.rebind-check input { width: auto; height: auto; }
.dialog-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
.receipt-box {
  background: var(--fill);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 14px;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 12px;
  white-space: pre-wrap;
  line-height: 1.65;
}
.sub-section { margin-top: 14px; display: flex; flex-direction: column; gap: 8px; }
.sub-section h3 { font-size: 13px; color: var(--text-secondary); }
</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <strong>CableSim<span>Pro</span> · 企业云网关管理台</strong>
    <span class="badge-version">v__PRODUCT_VERSION__</span>
  </div>
  <div class="topbar-right">
    <button type="button" class="btn btn-small" id="btn-theme">深浅色</button>
    <button type="button" class="btn btn-small hidden" id="btn-open-upstream">AI 与超算接入</button>
    <button type="button" class="btn btn-small hidden" id="btn-refresh">刷新数据</button>
    <button type="button" class="btn btn-small hidden" id="btn-logout">退出后台</button>
  </div>
</header>

<section id="view-unconfigured" class="auth-card hidden">
  <h1>管理后台尚未启用</h1>
  <p class="muted">为保障外网安全，网关不会设置默认管理员弱口令。请在网关服务器的 <code>.env</code> 文件中配置至少 8 位的 <code>GATEWAY_ADMIN_PASSWORD</code> 后重启服务。</p>
</section>

<section id="view-login" class="auth-card hidden">
  <h1>管理员登录</h1>
  <p class="muted">输入企业云网关管理员口令以分配企业账号、管控超算核时与大模型额度。</p>
  <form id="form-login" class="sub-section">
    <label class="field">
      <span>管理员口令</span>
      <input type="password" id="login-password" autocomplete="current-password" required />
    </label>
    <p id="login-error" class="error-text hidden"></p>
    <button type="submit" class="btn btn-copper" id="btn-login-submit">进入管理后台</button>
  </form>
</section>

<main id="view-dashboard" class="container hidden">
  <div class="kpi-grid">
    <div class="kpi-card">
      <span class="kpi-title">外部算力与模型通道</span>
      <div class="kpi-value" id="kpi-channels">—</div>
      <div class="kpi-sub" id="kpi-channels-sub"></div>
    </div>
    <div class="kpi-card">
      <span class="kpi-title">企业账号（有效 / 总计）</span>
      <div class="kpi-value" id="kpi-accounts">0 / 0</div>
      <div class="kpi-sub" id="kpi-accounts-sub"></div>
    </div>
    <div class="kpi-card">
      <span class="kpi-title">超算核时（已用 / 总配额）</span>
      <div class="kpi-value" id="kpi-hpc">0 / 0 核时</div>
      <div class="kpi-sub" id="kpi-hpc-sub"></div>
    </div>
    <div class="kpi-card">
      <span class="kpi-title">大模型与识别（已用 / 总配额）</span>
      <div class="kpi-value" id="kpi-ai">0 / 0 次</div>
      <div class="kpi-sub" id="kpi-ai-sub"></div>
    </div>
  </div>

  <section class="panel">
    <div class="toolbar">
      <input type="search" class="search-input" id="search-box" placeholder="搜索账号名、企业名称或备注…" />
      <div class="filter-pills" id="filter-group">
        <button type="button" class="filter-pill active" data-filter="all">全部</button>
        <button type="button" class="filter-pill" data-filter="active">有效</button>
        <button type="button" class="filter-pill" data-filter="disabled">已停用</button>
        <button type="button" class="filter-pill" data-filter="expired">已过期</button>
      </div>
      <div class="toolbar-actions">
        <button type="button" class="btn" id="btn-toolbar-upstream">配置 AI / 超算登录</button>
        <button type="button" class="btn btn-copper" id="btn-open-create">＋ 新建企业账号</button>
      </div>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>账号 / 企业名称</th>
            <th>状态</th>
            <th>有效截止时间</th>
            <th>超算核时配额</th>
            <th>大模型与识别额度</th>
            <th>备注</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody id="accounts-tbody"></tbody>
      </table>
      <div id="accounts-empty" class="empty-box hidden">暂无匹配的企业账号。</div>
    </div>
  </section>
</main>

<dialog id="dlg-create">
  <div class="dialog-head">
    <h2>新建企业账号</h2>
    <button type="button" class="btn btn-small" data-close="dlg-create">关闭</button>
  </div>
  <form id="form-create">
    <div class="form-grid">
      <label class="field">
        <span>登录账号（字母数字，2–64 位）</span>
        <input type="text" id="cr-username" required pattern="[A-Za-z0-9][A-Za-z0-9_.-]{1,63}" placeholder="如 engineer01" />
      </label>
      <label class="field">
        <span>企业 / 显示名称</span>
        <input type="text" id="cr-display" placeholder="如 某电缆厂技术部" />
      </label>
      <label class="field full">
        <span>初始密码（至少 8 位）</span>
        <div class="field-inline">
          <input type="text" id="cr-password" required minlength="8" />
          <button type="button" class="btn" id="btn-gen-pass">随机生成</button>
        </div>
      </label>
      <label class="field">
        <span>有效天数</span>
        <input type="number" id="cr-days" value="30" min="1" max="3650" required />
      </label>
      <label class="field">
        <span>超算核时配额（核时）</span>
        <input type="number" id="cr-hpc" value="50" min="0" step="0.5" required />
      </label>
      <label class="field">
        <span>大模型与识别配额（次）</span>
        <input type="number" id="cr-ai" value="200" min="0" step="1" required />
      </label>
      <label class="field">
        <span>内部备注</span>
        <input type="text" id="cr-note" placeholder="选填，如项目或部门" />
      </label>
    </div>
    <p id="cr-error" class="error-text form-error hidden"></p>
    <div class="dialog-foot">
      <button type="button" class="btn" data-close="dlg-create">取消</button>
      <button type="submit" class="btn btn-copper">创建并生成登录凭证</button>
    </div>
  </form>
</dialog>

<dialog id="dlg-edit">
  <div class="dialog-head">
    <h2 id="ed-title">调整配额与有效期</h2>
    <button type="button" class="btn btn-small" data-close="dlg-edit">关闭</button>
  </div>
  <form id="form-edit">
    <input type="hidden" id="ed-username" />
    <div class="form-grid">
      <label class="field">
        <span>企业 / 显示名称</span>
        <input type="text" id="ed-display" required />
      </label>
      <label class="field">
        <span>延长/重置有效期（从今天起天数，留空不改）</span>
        <input type="number" id="ed-days" min="1" max="3650" placeholder="留空则保持原截止时间" />
      </label>
      <label class="field">
        <span>超算核时总额度（核时）</span>
        <input type="number" id="ed-hpc" min="0" step="0.5" required />
      </label>
      <label class="field">
        <span>大模型与识别总额度（次）</span>
        <input type="number" id="ed-ai" min="0" step="1" required />
      </label>
      <label class="field full">
        <span>重置登录密码（留空则不修改；重置后自动踢掉旧登录）</span>
        <div class="field-inline">
          <input type="text" id="ed-password" minlength="8" placeholder="留空保持原密码" />
          <button type="button" class="btn" id="btn-ed-gen-pass">随机新密码</button>
        </div>
      </label>
      <label class="field full">
        <span>内部备注</span>
        <input type="text" id="ed-note" />
      </label>
    </div>
    <p id="ed-error" class="error-text hidden"></p>
    <div class="dialog-foot">
      <button type="button" class="btn" data-close="dlg-edit">取消</button>
      <button type="submit" class="btn btn-copper">保存修改</button>
    </div>
  </form>
</dialog>

<dialog id="dlg-receipt">
  <div class="dialog-head">
    <h2>企业账号凭证已就绪</h2>
    <button type="button" class="btn btn-small" data-close="dlg-receipt">关闭</button>
  </div>
  <p class="muted">请复制以下开通信息发给用户（网关仅保存单向哈希，关闭后无法再次查看明文密码）：</p>
  <div class="sub-section">
    <pre class="receipt-box" id="receipt-text"></pre>
  </div>
  <div class="dialog-foot">
    <button type="button" class="btn btn-copper" id="btn-copy-receipt">一键复制凭证</button>
  </div>
</dialog>

<dialog id="dlg-usage" class="wide">
  <div class="dialog-head">
    <h2 id="us-title">账号用量审计明细</h2>
    <button type="button" class="btn btn-small" data-close="dlg-usage">关闭</button>
  </div>
  <p class="muted" id="us-summary"></p>
  <div class="sub-section">
    <h3>超算 Slurm 作业记录（最近 50 条）</h3>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>提交时间</th><th>Slurm 作业号</th><th>状态</th><th>预估核时</th><th>实扣核时</th><th>计划编号</th></tr>
        </thead>
        <tbody id="us-hpc-tbody"></tbody>
      </table>
    </div>
  </div>
  <div class="sub-section">
    <h3>大模型与文档识别流水（最近 50 条）</h3>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>调用时间</th><th>类型</th><th>扣减次数</th><th>输入 / 输出 Token</th><th>耗时</th><th>幂等标识</th></tr>
        </thead>
        <tbody id="us-ai-tbody"></tbody>
      </table>
    </div>
  </div>
</dialog>

<dialog id="dlg-upstream" class="wide">
  <div class="dialog-head">
    <h2>AI 大模型与超算集群登录接入</h2>
    <button type="button" class="btn btn-small" data-close="dlg-upstream">关闭</button>
  </div>
  <p class="muted">在此配置网关统一持有的上游大模型与超算登录凭据。所有企业账号登录后均通过网关按配额安全转发，桌面端永不接触私钥与服务器密钥。</p>

  <div class="sub-section">
    <form id="form-upstream-ai" class="upstream-card">
      <div class="upstream-head">
        <h3>1. 大模型服务与云端 OCR 登录配置</h3>
        <div class="preset-row">
          <button type="button" class="btn btn-small" id="btn-preset-opencode-ds">填入 OpenCode DeepSeek</button>
          <button type="button" class="btn btn-small" id="btn-preset-opencode-glm">填入 OpenCode GLM</button>
          <button type="button" class="btn btn-small" id="btn-preset-mistral">填入 Mistral 官方</button>
        </div>
      </div>
      <div class="form-grid">
        <label class="field">
          <span>服务显示名称</span>
          <input type="text" id="up-ai-provider" required placeholder="OpenCode API" />
        </label>
        <label class="field">
          <span>模型名称 (Model)</span>
          <input type="text" id="up-ai-model" required placeholder="deepseek-v4.1-flash" />
        </label>
        <label class="field">
          <span>大模型接口地址 (OpenAI 兼容 /v1)</span>
          <input type="url" id="up-ai-base" required placeholder="https://opencode.ai/inference/openai/v1" />
        </label>
        <label class="field">
          <span>大模型登录密钥 (API Key)</span>
          <input type="password" id="up-ai-key" autocomplete="off" placeholder="同域名可留空保持不变；更换地址须重新填写" />
          <span id="up-ai-rebind-wrap" class="rebind-check hidden">
            <input type="checkbox" id="up-ai-confirm-origin" />
            <span>旧版密钥缺少来源标记（已暂停）：确认该旧密钥属于当前大模型地址</span>
          </span>
        </label>
        <label class="field">
          <span>扫描件云端 OCR 地址 (选填，如 Mistral)</span>
          <input type="url" id="up-ocr-base" placeholder="https://api.mistral.ai/v1" />
        </label>
        <label class="field">
          <span>扫描件云端 OCR 模型</span>
          <input type="text" id="up-ocr-model" placeholder="mistral-ocr-4-1" />
        </label>
        <label class="field full">
          <span>扫描件云端 OCR 密钥 (API Key，选填)</span>
          <input type="password" id="up-ocr-key" autocomplete="off" placeholder="同域名可留空保持不变；更换 OCR 地址须重新填写" />
          <span id="up-ocr-rebind-wrap" class="rebind-check hidden">
            <input type="checkbox" id="up-ocr-confirm-origin" />
            <span>旧版 OCR 密钥缺少来源标记（已暂停）：确认该旧密钥属于当前 OCR 地址</span>
          </span>
        </label>
      </div>
      <p id="up-ai-status" class="probe-status hidden"></p>
      <div class="dialog-foot">
        <button type="button" class="btn" id="btn-test-ai">实测 AI 连通</button>
        <button type="submit" class="btn btn-copper">保存 AI 配置</button>
      </div>
    </form>

    <form id="form-upstream-hpc" class="upstream-card">
      <div class="upstream-head">
        <h3>2. 超算集群 SSH 登录配置</h3>
        <div class="preset-row">
          <button type="button" class="btn btn-small" id="btn-preset-scnet">填入超算互联网预设</button>
        </div>
      </div>
      <div class="form-grid">
        <label class="field">
          <span>超算集群显示名称</span>
          <input type="text" id="up-hpc-cluster" required placeholder="国家超算互联网 · 东方超算云" />
        </label>
        <label class="field">
          <span>SSH 登录主机 (Host)</span>
          <input type="text" id="up-hpc-host" required placeholder="zzeshell.scnet.cn" />
        </label>
        <label class="field">
          <span>SSH 端口 (Port)</span>
          <input type="number" id="up-hpc-port" required min="1" max="65535" value="65032" />
        </label>
        <label class="field">
          <span>超算登录账号 (User)</span>
          <input type="text" id="up-hpc-user" required placeholder="hpc_user" />
        </label>
        <label class="field">
          <span>Slurm 队列分区 (Partition)</span>
          <input type="text" id="up-hpc-partition" required placeholder="dg83" />
        </label>
        <label class="field">
          <span>加速卡 GRES (选填，如 dcu:1)</span>
          <input type="text" id="up-hpc-gres" placeholder="dcu:1" />
        </label>
        <label class="field">
          <span>远端作业目录 (Linux 绝对路径)</span>
          <input type="text" id="up-hpc-root" required placeholder="/work/cablesim/jobs" />
        </label>
        <label class="field">
          <span>远端 Python 解释器路径</span>
          <input type="text" id="up-hpc-python" required placeholder="/work/cablesim/env/bin/python" />
        </label>
        <label class="field full">
          <span>超算 SSH 登录私钥 (PEM 内容)</span>
          <textarea id="up-hpc-key" rows="4" placeholder="首次必填；已保存私钥时留空则保持不变"></textarea>
        </label>
      </div>
      <p id="up-hpc-status" class="probe-status hidden"></p>
      <div class="dialog-foot">
        <button type="button" class="btn" id="btn-test-hpc">实测超算 SSH 与 Slurm</button>
        <button type="submit" class="btn btn-copper">保存超算配置</button>
      </div>
    </form>
  </div>
</dialog>

<script nonce="__CSP_NONCE__">
(() => {
  const state = { accounts: [], filter: "all", search: "", capabilities: {} };
  const $ = (id) => document.getElementById(id);

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined) continue;
      if (k === "className") node.className = v;
      else if (k === "text") node.textContent = String(v);
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
      else node.setAttribute(k, String(v));
    }
    for (const child of children) {
      if (child === null || child === undefined) continue;
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    return String(iso).slice(0, 16).replace("T", " ");
  }

  function randomPassword() {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%";
    const buf = new Uint32Array(14);
    crypto.getRandomValues(buf);
    return Array.from(buf, (x) => alphabet[x % alphabet.length]).join("");
  }

  async function api(path, options = {}) {
    const headers = Object.assign({ "X-CableSim-Admin": "1" }, options.headers || {});
    if (options.json !== undefined) headers["Content-Type"] = "application/json";
    const resp = await fetch(path, {
      method: options.method || "GET",
      credentials: "same-origin",
      headers,
      body: options.json !== undefined ? JSON.stringify(options.json) : undefined,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const msg = (data && data.detail && data.detail.message) || "请求失败（HTTP " + resp.status + "）";
      const err = new Error(msg);
      err.status = resp.status;
      throw err;
    }
    return data;
  }

  function setView(which) {
    for (const id of ["view-unconfigured", "view-login", "view-dashboard"]) {
      $(id).classList.toggle("hidden", id !== which);
    }
    const authed = which === "view-dashboard";
    $("btn-open-upstream").classList.toggle("hidden", !authed);
    $("btn-refresh").classList.toggle("hidden", !authed);
    $("btn-logout").classList.toggle("hidden", !authed);
  }

  function statusLabel(st) {
    if (st === "active") return ["有效", "status-dot st-active"];
    if (st === "disabled") return ["已停用", "status-dot st-disabled"];
    return ["已过期", "status-dot st-expired"];
  }

  function renderQuotaCell(used, limit, unit) {
    const ratio = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : (used > 0 ? 100 : 0);
    const barClass = "quota-bar" + (ratio >= 100 ? " full" : ratio >= 80 ? " warn" : "");
    return el("div", { className: "quota-cell" }, [
      el("span", { text: used + " / " + limit + " " + unit }),
      el("progress", { className: barClass, max: "100", value: String(ratio) }),
    ]);
  }

  function renderAccounts() {
    const q = state.search.trim().toLowerCase();
    const list = state.accounts.filter((a) => {
      if (state.filter !== "all" && a.status !== state.filter) return false;
      if (!q) return true;
      return (
        a.username.toLowerCase().includes(q) ||
        a.display_name.toLowerCase().includes(q) ||
        (a.note || "").toLowerCase().includes(q)
      );
    });
    const tbody = $("accounts-tbody");
    tbody.replaceChildren();
    $("accounts-empty").classList.toggle("hidden", list.length > 0);

    for (const acc of list) {
      const [stText, stClass] = statusLabel(acc.status);
      const isDisabled = acc.status === "disabled";
      const tr = el("tr", {}, [
        el("td", {}, [
          el("div", {}, [el("strong", { text: acc.display_name })]),
          el("div", { className: "muted", text: acc.username + (acc.active_sessions ? " · 在线 " + acc.active_sessions : "") }),
        ]),
        el("td", {}, [el("span", { className: stClass, text: stText })]),
        el("td", { text: fmtTime(acc.expires_at) }),
        el("td", {}, [renderQuotaCell(acc.hpc_used_core_hours, acc.hpc_limit_core_hours, "核时")]),
        el("td", {}, [renderQuotaCell(acc.ai_used_calls, acc.ai_limit_calls, "次")]),
        el("td", { className: "cell-note", title: acc.note || "", text: acc.note || "—" }),
        el("td", {}, [
          el("div", { className: "row-actions" }, [
            el("button", { type: "button", className: "btn btn-small", text: "明细", onClick: () => openUsage(acc.username) }),
            el("button", { type: "button", className: "btn btn-small", text: "改配额", onClick: () => openEdit(acc) }),
            el("button", {
              type: "button",
              className: "btn btn-small" + (isDisabled ? "" : " btn-danger"),
              text: isDisabled ? "启用" : "停用",
              onClick: () => toggleDisable(acc),
            }),
            el("button", {
              type: "button",
              className: "btn btn-small",
              text: "踢下线",
              disabled: !acc.active_sessions ? "disabled" : null,
              onClick: () => kickSessions(acc.username),
            }),
          ]),
        ]),
      ]);
      tbody.appendChild(tr);
    }
  }

  async function loadOverview() {
    try {
      const data = await api("/api/gateway/v1/admin/overview");
      const caps = data.capabilities || {};
      const tot = data.totals || {};
      state.accounts = data.accounts || [];
      state.capabilities = caps;

      const hpcReady = caps.hpc_available ? "超算已就绪" : "超算未配置";
      const aiReady = caps.ai_available ? "大模型已就绪" : "大模型未配置";
      const aiLabel = caps.ai_available
        ? ((caps.ai_provider_name ? caps.ai_provider_name + " · " : "") + (caps.provider_model || ""))
        : "未配置模型";
      $("kpi-channels").textContent = (caps.hpc_available && caps.ai_available) ? "双通道正常" : (hpcReady + " · " + aiReady);
      $("kpi-channels-sub").textContent = (caps.hpc_cluster || "超算集群") + " ｜ " + aiLabel;

      $("kpi-accounts").textContent = tot.active_accounts + " / " + tot.total_accounts;
      $("kpi-accounts-sub").textContent = "在线会话 " + tot.online_sessions + " · 停用 " + tot.disabled_accounts + " · 过期 " + tot.expired_accounts;

      $("kpi-hpc").textContent = tot.hpc_used_core_hours + " / " + tot.hpc_limit_core_hours + " 核时";
      $("kpi-hpc-sub").textContent = "累计作业 " + tot.hpc_jobs_count + " 个 · 实扣 " + tot.hpc_actual_core_hours + " 核时";

      $("kpi-ai").textContent = tot.ai_used_calls + " / " + tot.ai_limit_calls + " 次";
      $("kpi-ai-sub").textContent = "累计请求 " + tot.ai_requests_count + " 笔 · 共 " + tot.ai_total_tokens + " Token";

      renderAccounts();
      setView("view-dashboard");
    } catch (err) {
      if (err.status === 401) setView("view-login");
      else if (err.status === 503) setView("view-unconfigured");
    }
  }

  function showReceipt(account, plainPassword) {
    const text = [
      "【CableSimPro 企业云网关账号开通通知】",
      "云网关地址：" + window.location.origin,
      "登录账号：" + account.username,
      "登录密码：" + plainPassword,
      "有效截止：" + fmtTime(account.expires_at),
      "超算核时额度：" + account.hpc_limit_core_hours + " 核时",
      "大模型与文档识别额度：" + account.ai_limit_calls + " 次",
      "使用方式：打开桌面端 → 设置 → 企业云账号 → 填入以上信息登录即可。",
    ].join("\\n");
    $("receipt-text").textContent = text;
    $("dlg-receipt").showModal();
  }

  function openEdit(acc) {
    $("ed-title").textContent = "编辑企业账号：" + acc.username;
    $("ed-username").value = acc.username;
    $("ed-display").value = acc.display_name;
    $("ed-days").value = "";
    $("ed-hpc").value = acc.hpc_limit_core_hours;
    $("ed-ai").value = acc.ai_limit_calls;
    $("ed-password").value = "";
    $("ed-note").value = acc.note || "";
    $("ed-error").classList.add("hidden");
    $("dlg-edit").showModal();
  }

  async function toggleDisable(acc) {
    const nextDisabled = acc.status !== "disabled";
    const actionName = nextDisabled ? "停用账号（将立即中断其在线会话）" : "重新启用账号";
    if (!window.confirm("确认对 " + acc.username + " 执行【" + actionName + "】？")) return;
    await api("/api/gateway/v1/admin/accounts/" + encodeURIComponent(acc.username), {
      method: "PATCH",
      json: { disabled: nextDisabled },
    });
    await loadOverview();
  }

  async function kickSessions(username) {
    await api("/api/gateway/v1/admin/accounts/" + encodeURIComponent(username) + "/revoke-sessions", { method: "POST" });
    await loadOverview();
  }

  async function openUsage(username) {
    const data = await api("/api/gateway/v1/admin/accounts/" + encodeURIComponent(username) + "/usage");
    const acc = data.account;
    $("us-title").textContent = "用量审计明细：" + acc.display_name + "（" + acc.username + "）";
    $("us-summary").textContent =
      "超算已用 " + acc.hpc_used_core_hours + " / " + acc.hpc_limit_core_hours + " 核时 ｜ " +
      "大模型已用 " + acc.ai_used_calls + " / " + acc.ai_limit_calls + " 次（共 " + acc.ai_total_tokens + " Token）";

    const hpcBody = $("us-hpc-tbody");
    hpcBody.replaceChildren();
    const jobs = data.hpc_jobs || [];
    if (!jobs.length) {
      hpcBody.appendChild(el("tr", {}, [el("td", { colspan: "6", className: "muted", text: "暂无超算作业记录。" })]));
    } else {
      for (const j of jobs) {
        hpcBody.appendChild(el("tr", {}, [
          el("td", { text: fmtTime(j.created_at) }),
          el("td", { text: j.job_id || "待分配" }),
          el("td", { text: j.state === "accounted" ? "已结算" : j.state === "submitted" ? "运行中" : "已预留" }),
          el("td", { text: j.estimate_core_hours + " 核时" }),
          el("td", { text: j.actual_core_hours !== null ? j.actual_core_hours + " 核时" : "—" }),
          el("td", { className: "muted", text: String(j.plan_id).slice(0, 12) + "…" }),
        ]));
      }
    }

    const aiBody = $("us-ai-tbody");
    aiBody.replaceChildren();
    const calls = data.ai_calls || [];
    if (!calls.length) {
      aiBody.appendChild(el("tr", {}, [el("td", { colspan: "6", className: "muted", text: "暂无大模型或云端识别记录。" })]));
    } else {
      for (const c of calls) {
        aiBody.appendChild(el("tr", {}, [
          el("td", { text: fmtTime(c.created_at) }),
          el("td", { text: c.operation === "ocr" ? "云端文档识别" : c.operation === "agent" ? "Agent 对话推理" : "大模型字段提取" }),
          el("td", { text: c.units + " 次" }),
          el("td", { text: c.prompt_tokens + " / " + c.completion_tokens }),
          el("td", { text: c.elapsed_seconds !== null && c.elapsed_seconds !== undefined ? c.elapsed_seconds + " s" : "—" }),
          el("td", { className: "muted", text: String(c.idempotency_key).slice(0, 18) }),
        ]));
      }
    }
    $("dlg-usage").showModal();
  }

  function showStatus(id, ok, message) {
    const node = $(id);
    node.className = "probe-status " + (ok ? "ok-text" : "error-text");
    node.textContent = message;
  }

  async function openUpstream() {
    $("up-ai-status").className = "probe-status hidden";
    $("up-hpc-status").className = "probe-status hidden";
    const data = await api("/api/gateway/v1/admin/upstream");
    const ai = data.ai || {};
    const hpc = data.hpc || {};
    $("up-ai-provider").value = ai.provider_name || "OpenCode API";
    $("up-ai-base").value = ai.base_url || "https://opencode.ai/inference/openai/v1";
    $("up-ai-model").value = ai.model || "deepseek-v4.1-flash";
    $("up-ai-key").value = "";
    $("up-ai-confirm-origin").checked = false;
    $("up-ai-rebind-wrap").classList.toggle("hidden", !ai.api_key_rebind_required);
    $("up-ai-key").placeholder = ai.api_key_rebind_required
      ? ("旧版密钥 " + (ai.api_key_pending_masked || "") + " 待重新绑定：请重新录入新密钥或勾选下方确认")
      : ai.has_api_key
      ? ("已保存密钥 " + ai.api_key_masked + "，留空保持不变")
      : "请输入 OpenAI 兼容接口密钥";
    $("up-ocr-base").value = ai.ocr_base_url || "";
    $("up-ocr-model").value = ai.ocr_model || "mistral-ocr-4-1";
    $("up-ocr-key").value = "";
    $("up-ocr-confirm-origin").checked = false;
    $("up-ocr-rebind-wrap").classList.toggle("hidden", !ai.ocr_key_rebind_required);
    $("up-ocr-key").placeholder = ai.ocr_key_rebind_required
      ? ("旧版 OCR 密钥 " + (ai.ocr_key_pending_masked || "") + " 待重新绑定：请重新录入或勾选下方确认")
      : ai.has_ocr_key
      ? ("已保存密钥 " + ai.ocr_key_masked + "，留空保持不变")
      : "选填，用于扫描版 PDF 云端识别";

    $("up-hpc-cluster").value = hpc.cluster_name || "国家超算互联网 · 东方超算云";
    $("up-hpc-host").value = hpc.ssh_host || "";
    $("up-hpc-port").value = hpc.ssh_port || 65032;
    $("up-hpc-user").value = hpc.ssh_user || "";
    $("up-hpc-partition").value = hpc.partition || "hx1hdnormal";
    $("up-hpc-gres").value = hpc.gres || "";
    $("up-hpc-root").value = hpc.remote_root || "";
    $("up-hpc-python").value = hpc.python_path || "";
    $("up-hpc-key").value = "";
    $("up-hpc-key").placeholder = hpc.has_ssh_key
      ? "已保存超算 SSH 私钥，留空保持不变；如需更换请粘贴完整 PEM 私钥"
      : "请粘贴完整 OpenSSH / RSA / Ed25519 私钥内容（-----BEGIN ... PRIVATE KEY-----）";
    $("dlg-upstream").showModal();
  }

  $("btn-open-upstream").addEventListener("click", () => openUpstream());
  $("btn-toolbar-upstream").addEventListener("click", () => openUpstream());

  $("btn-preset-opencode-ds").addEventListener("click", () => {
    $("up-ai-provider").value = "OpenCode API";
    $("up-ai-base").value = "https://opencode.ai/inference/openai/v1";
    $("up-ai-model").value = "deepseek-v4.1-flash";
  });

  $("btn-preset-opencode-glm").addEventListener("click", () => {
    $("up-ai-provider").value = "OpenCode API";
    $("up-ai-base").value = "https://opencode.ai/inference/openai/v1";
    $("up-ai-model").value = "glm-5.3-flash";
  });

  $("btn-preset-mistral").addEventListener("click", () => {
    $("up-ai-provider").value = "Mistral";
    $("up-ai-base").value = "https://api.mistral.ai/v1";
    $("up-ai-model").value = "mistral-medium-2604";
    if (!$("up-ocr-base").value) $("up-ocr-base").value = "https://api.mistral.ai/v1";
    if (!$("up-ocr-model").value) $("up-ocr-model").value = "mistral-ocr-4-1";
  });

  $("btn-preset-scnet").addEventListener("click", () => {
    $("up-hpc-cluster").value = "国家超算互联网 · 东方超算云";
    if (!$("up-hpc-host").value) $("up-hpc-host").value = "zzeshell.scnet.cn";
    $("up-hpc-port").value = "65032";
    $("up-hpc-partition").value = "hx1hdnormal";
    $("up-hpc-gres").value = "dcu:1";
  });

  $("form-upstream-ai").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    try {
      const res = await api("/api/gateway/v1/admin/upstream/ai", {
        method: "PUT",
        json: {
          provider_name: $("up-ai-provider").value.trim(),
          base_url: $("up-ai-base").value.trim(),
          api_key: $("up-ai-key").value.trim() || null,
          confirm_api_key_origin: Boolean($("up-ai-confirm-origin").checked),
          model: $("up-ai-model").value.trim(),
          ocr_base_url: $("up-ocr-base").value.trim(),
          ocr_api_key: $("up-ocr-key").value.trim() || null,
          confirm_ocr_key_origin: Boolean($("up-ocr-confirm-origin").checked),
          ocr_model: $("up-ocr-model").value.trim(),
        },
      });
      $("up-ai-key").value = "";
      $("up-ocr-key").value = "";
      $("up-ai-confirm-origin").checked = false;
      $("up-ocr-confirm-origin").checked = false;
      $("up-ai-rebind-wrap").classList.toggle("hidden", !(res.ai && res.ai.api_key_rebind_required));
      $("up-ocr-rebind-wrap").classList.toggle("hidden", !(res.ai && res.ai.ocr_key_rebind_required));
      if (res.ai && res.ai.api_key_masked) {
        $("up-ai-key").placeholder = "已保存密钥 " + res.ai.api_key_masked + "，留空保持不变";
      }
      showStatus("up-ai-status", true, "AI 配置已保存并热生效（" + res.ai.provider_name + " · " + res.ai.model + "）。");
      await loadOverview();
    } catch (err) {
      showStatus("up-ai-status", false, err.message);
    }
  });

  $("btn-test-ai").addEventListener("click", async () => {
    showStatus("up-ai-status", true, "正在实测连接上游大模型接口…");
    try {
      const res = await api("/api/gateway/v1/admin/upstream/ai/test", { method: "POST" });
      showStatus(
        "up-ai-status",
        true,
        "实测通过：" + res.provider_name + "（" + res.model + "）响应耗时 " + res.elapsed_ms + " ms，返回 " + res.sample_reply
      );
    } catch (err) {
      showStatus("up-ai-status", false, err.message);
    }
  });

  $("form-upstream-hpc").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    try {
      const res = await api("/api/gateway/v1/admin/upstream/hpc", {
        method: "PUT",
        json: {
          cluster_name: $("up-hpc-cluster").value.trim(),
          ssh_host: $("up-hpc-host").value.trim(),
          ssh_port: Number($("up-hpc-port").value),
          ssh_user: $("up-hpc-user").value.trim(),
          ssh_private_key: $("up-hpc-key").value.trim() || null,
          partition: $("up-hpc-partition").value.trim(),
          gres: $("up-hpc-gres").value.trim(),
          remote_root: $("up-hpc-root").value.trim(),
          python_path: $("up-hpc-python").value.trim(),
        },
      });
      $("up-hpc-key").value = "";
      if (res.hpc && res.hpc.has_ssh_key) {
        $("up-hpc-key").placeholder = "已保存超算 SSH 私钥，留空保持不变；如需更换请粘贴完整 PEM 私钥";
      }
      showStatus("up-hpc-status", true, "超算 SSH 登录配置已保存并热生效（" + res.hpc.ssh_user + "@" + res.hpc.ssh_host + ":" + res.hpc.ssh_port + "）。");
      await loadOverview();
    } catch (err) {
      showStatus("up-hpc-status", false, err.message);
    }
  });

  $("btn-test-hpc").addEventListener("click", async () => {
    showStatus("up-hpc-status", true, "正在通过 SSH 登录超算并校验 Slurm 与 Python 环境…");
    try {
      const res = await api("/api/gateway/v1/admin/upstream/hpc/test", { method: "POST" });
      showStatus(
        "up-hpc-status",
        true,
        "实测通过：" + res.slurm_version + " ｜ " + res.python_version + " ｜ 分区 " + res.partition + "（耗时 " + res.elapsed_ms + " ms）"
      );
    } catch (err) {
      showStatus("up-hpc-status", false, err.message);
    }
  });

  $("btn-theme").addEventListener("click", () => {
    const html = document.documentElement;
    const next = html.getAttribute("data-theme") === "dark" ? "light" : "dark";
    html.setAttribute("data-theme", next);
    try { localStorage.setItem("cablesim-admin-theme", next); } catch {}
  });

  $("btn-refresh").addEventListener("click", () => loadOverview());

  $("btn-logout").addEventListener("click", async () => {
    await api("/api/gateway/v1/admin/logout", { method: "POST" }).catch(() => {});
    setView("view-login");
  });

  $("form-login").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    $("login-error").classList.add("hidden");
    try {
      await api("/api/gateway/v1/admin/login", {
        method: "POST",
        json: { password: $("login-password").value },
      });
      $("login-password").value = "";
      await loadOverview();
    } catch (err) {
      $("login-error").textContent = err.message;
      $("login-error").classList.remove("hidden");
    }
  });

  $("search-box").addEventListener("input", (ev) => {
    state.search = ev.target.value;
    renderAccounts();
  });

  $("filter-group").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-filter]");
    if (!btn) return;
    state.filter = btn.getAttribute("data-filter");
    for (const node of $("filter-group").querySelectorAll(".filter-pill")) {
      node.classList.toggle("active", node === btn);
    }
    renderAccounts();
  });

  $("btn-open-create").addEventListener("click", () => {
    $("form-create").reset();
    $("cr-days").value = "30";
    $("cr-hpc").value = "50";
    $("cr-ai").value = "200";
    $("cr-password").value = randomPassword();
    $("cr-error").classList.add("hidden");
    $("dlg-create").showModal();
  });

  $("btn-gen-pass").addEventListener("click", () => { $("cr-password").value = randomPassword(); });
  $("btn-ed-gen-pass").addEventListener("click", () => { $("ed-password").value = randomPassword(); });

  for (const btn of document.querySelectorAll("[data-close]")) {
    btn.addEventListener("click", () => $(btn.getAttribute("data-close")).close());
  }

  $("form-create").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    $("cr-error").classList.add("hidden");
    const plainPassword = $("cr-password").value;
    try {
      const res = await api("/api/gateway/v1/admin/accounts", {
        method: "POST",
        json: {
          username: $("cr-username").value.trim(),
          display_name: $("cr-display").value.trim() || null,
          password: plainPassword,
          valid_days: Number($("cr-days").value),
          hpc_core_hours: Number($("cr-hpc").value),
          ai_calls: Number($("cr-ai").value),
          note: $("cr-note").value.trim(),
        },
      });
      $("dlg-create").close();
      await loadOverview();
      showReceipt(res.account, plainPassword);
    } catch (err) {
      $("cr-error").textContent = err.message;
      $("cr-error").classList.remove("hidden");
    }
  });

  $("form-edit").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    $("ed-error").classList.add("hidden");
    const username = $("ed-username").value;
    const newPass = $("ed-password").value.trim();
    const daysVal = $("ed-days").value.trim();
    const payload = {
      display_name: $("ed-display").value.trim(),
      hpc_core_hours: Number($("ed-hpc").value),
      ai_calls: Number($("ed-ai").value),
      note: $("ed-note").value.trim(),
    };
    if (daysVal) payload.valid_days = Number(daysVal);
    if (newPass) payload.password = newPass;
    try {
      const res = await api("/api/gateway/v1/admin/accounts/" + encodeURIComponent(username), {
        method: "PATCH",
        json: payload,
      });
      $("dlg-edit").close();
      await loadOverview();
      if (newPass) showReceipt(res.account, newPass);
    } catch (err) {
      $("ed-error").textContent = err.message;
      $("ed-error").classList.remove("hidden");
    }
  });

  $("btn-copy-receipt").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("receipt-text").textContent);
      $("btn-copy-receipt").textContent = "已复制到剪贴板";
      setTimeout(() => { $("btn-copy-receipt").textContent = "一键复制凭证"; }, 1800);
    } catch {}
  });

  try {
    const savedTheme = localStorage.getItem("cablesim-admin-theme");
    if (savedTheme === "dark" || savedTheme === "light") {
      document.documentElement.setAttribute("data-theme", savedTheme);
    }
  } catch {}

  (async () => {
    const sess = await api("/api/gateway/v1/admin/session").catch(() => ({ configured: false }));
    if (!sess.configured) setView("view-unconfigured");
    else if (sess.authenticated) await loadOverview();
    else setView("view-login");
  })();
})();
</script>
</body>
</html>
"""
