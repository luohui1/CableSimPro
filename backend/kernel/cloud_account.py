"""Desktop client session management for enterprise cloud accounts (optional AI & HPC proxy)."""
from __future__ import annotations

from datetime import datetime, timezone
from hashlib import sha256
import ipaddress
import json
import os
from pathlib import Path
import socket
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException
import httpx
from pydantic import Field

from ..schemas import StrictModel
from .batch_files import atomic_private

ROOT = Path(__file__).resolve().parents[2]
CLOUD_SERVICE_NAME = '企业云网关'


def data_root() -> Path:
    configured = os.environ.get('CABLESIM_DATA_DIR')
    return Path(configured).resolve() if configured else (ROOT / '.data')


def cloud_session_path(db_path: str | Path | None = None) -> Path:
    explicit = os.environ.get('CABLESIM_CLOUD_SESSION')
    if explicit:
        return Path(explicit).resolve()
    if os.environ.get('CABLESIM_DATA_DIR'):
        return data_root() / 'cloud-session.json'
    if db_path is not None:
        return Path(db_path).resolve().parent / 'cloud-session.json'
    if os.environ.get('CABLESIM_DB'):
        return Path(os.environ['CABLESIM_DB']).resolve().parent / 'cloud-session.json'
    return ROOT / '.data/cloud-session.json'


def default_gateway_url() -> str:
    env_url = (os.environ.get('CABLESIM_GATEWAY_URL') or '').strip()
    if env_url:
        return env_url.rstrip('/')
    bundled = ROOT / 'gateway.json'
    if bundled.is_file():
        try:
            payload = json.loads(bundled.read_text('utf-8'))
            if isinstance(payload, dict) and isinstance(payload.get('gateway_url'), str):
                url = payload['gateway_url'].strip().rstrip('/')
                if url:
                    return url
        except (OSError, ValueError):
            pass
    return ''


def _is_verified_loopback(hostname: str, port: int | None) -> bool:
    cleaned = hostname.strip().strip('[]').lower()
    if not cleaned:
        return False
    try:
        ip = ipaddress.ip_address(cleaned)
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        return bool(ip.is_loopback)
    except ValueError:
        pass
    if cleaned != 'localhost':
        return False
    try:
        infos = socket.getaddrinfo(cleaned, port or 80, type=socket.SOCK_STREAM)
    except OSError:
        return False
    if not infos:
        return False
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0])
        except ValueError:
            return False
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        if not ip.is_loopback:
            return False
    return True


def validate_gateway_url(raw: str) -> str:
    cleaned = raw.strip().rstrip('/')
    if not cleaned:
        raise HTTPException(
            422,
            {'code': 'GATEWAY_URL_REQUIRED', 'message': '请填写企业云网关服务地址（HTTPS）。'},
        )
    parsed = urlsplit(cleaned)
    try:
        port = parsed.port
    except ValueError as exc:
        raise HTTPException(
            422,
            {'code': 'INVALID_GATEWAY_URL', 'message': '企业云网关端口格式无效。'},
        ) from exc
    if (
        parsed.scheme not in ('https', 'http')
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or (parsed.scheme == 'http' and not _is_verified_loopback(parsed.hostname, port))
    ):
        raise HTTPException(
            422,
            {'code': 'INVALID_GATEWAY_URL', 'message': '企业云网关地址须使用 HTTPS（本机调试仅限可验证的回环地址 127.0.0.1 / ::1 / localhost），且不得包含查询参数或内嵌密钥。'},
        )
    return cleaned


class CloudAccountSummary(StrictModel):
    username: str
    display_name: str
    status: Literal['active', 'disabled', 'expired']
    expires_at: str
    hpc_limit_core_hours: float
    hpc_used_core_hours: float
    hpc_remaining_core_hours: float
    ai_limit_calls: int
    ai_used_calls: int
    ai_remaining_calls: int
    ai_total_tokens: int = 0
    note: str = ''


class CloudCapabilities(StrictModel):
    hpc_available: bool
    hpc_cluster: str = '国家超算互联网 · 东方超算云'
    hpc_partition: str = 'dg83'
    remote_plugins: list[str] = Field(default_factory=list)
    remote_capabilities: dict[str, list[str]] = Field(default_factory=dict)
    slurm_limits: dict[str, int] = Field(default_factory=dict)
    ai_available: bool
    ai_provider_name: str = ''
    ocr_available: bool
    provider_model: str | None = None
    ocr_model: str | None = None


class CloudLoginRequest(StrictModel):
    gateway_url: str = Field(default='', max_length=300)
    username: str = Field(min_length=2, max_length=64)
    password: str = Field(min_length=1, max_length=256)


class CloudAccountResponse(StrictModel):
    status: Literal['signed_out', 'signed_in', 'expired']
    gateway_url: str
    gateway_reachable: bool | None = None
    session_expires_at: str | None = None
    account: CloudAccountSummary | None = None
    capabilities: CloudCapabilities | None = None
    notice: str | None = None


def read_saved_session(session_file: Path | None) -> dict | None:
    if session_file is None or not session_file.is_file():
        return None
    try:
        data = json.loads(session_file.read_text('utf-8'))
        if not isinstance(data, dict) or not data.get('token') or not data.get('gateway_url'):
            return None
        return data
    except (OSError, ValueError):
        return None


def update_cached_account(session_file: Path | None, account: dict | None) -> None:
    if session_file is None or not account or not session_file.is_file():
        return
    saved = read_saved_session(session_file)
    if not saved:
        return
    saved['account'] = account
    saved['updated_at'] = datetime.now(timezone.utc).isoformat()
    atomic_private(session_file, saved)


def active_ai_provider(session_file: Path | None) -> tuple[dict, str] | None:
    saved = read_saved_session(session_file)
    if not saved or saved.get('session_state') == 'expired':
        return None
    caps = saved.get('capabilities') or {}
    account = saved.get('account') or {}
    if account.get('status') not in (None, 'active'):
        return None
    base = str(saved['gateway_url']).rstrip('/') + '/api/gateway/v1/ai/v1'
    token = str(saved['token'])
    ai_ready = bool(caps.get('ai_available') and caps.get('provider_model'))
    ocr_ready = bool(caps.get('ocr_available') and caps.get('ocr_model'))
    config = {
        'service': CLOUD_SERVICE_NAME,
        'endpoint': base + '/chat/completions',
        'provider_model': str(caps.get('provider_model') or ''),
        'ocr_endpoint': (base + '/ocr') if ocr_ready else None,
        'ocr_model': str(caps['ocr_model']) if ocr_ready else None,
        'available': ai_ready,
        '_credential_fingerprint': sha256(token.encode('utf-8')).hexdigest(),
    }
    return config, token


def active_hpc_gateway(session_file: Path | None) -> dict | None:
    saved = read_saved_session(session_file)
    if not saved or saved.get('session_state') == 'expired':
        return None
    caps = saved.get('capabilities') or {}
    account = saved.get('account') or {}
    if not caps.get('hpc_available') or account.get('status') not in (None, 'active'):
        return None
    return saved


class CloudAccountService:
    def __init__(self, db_path: str | Path | None = None, *, transport=None):
        self.session_file = cloud_session_path(db_path)
        self.transport = transport

    def _save(self, payload: dict) -> None:
        # Never persist user plaintext password or server keys; only gateway-issued session token.
        atomic_private(self.session_file, payload)

    @staticmethod
    def _project_account(raw: dict) -> CloudAccountSummary:
        return CloudAccountSummary(
            username=str(raw['username']),
            display_name=str(raw.get('display_name') or raw['username']),
            status=raw.get('status', 'active'),
            expires_at=str(raw['expires_at']),
            hpc_limit_core_hours=float(raw.get('hpc_limit_core_hours', 0.0)),
            hpc_used_core_hours=float(raw.get('hpc_used_core_hours', 0.0)),
            hpc_remaining_core_hours=float(raw.get('hpc_remaining_core_hours', 0.0)),
            ai_limit_calls=int(raw.get('ai_limit_calls', 0)),
            ai_used_calls=int(raw.get('ai_used_calls', 0)),
            ai_remaining_calls=int(raw.get('ai_remaining_calls', 0)),
            ai_total_tokens=int(raw.get('ai_total_tokens', 0)),
            note=str(raw.get('note') or ''),
        )

    @staticmethod
    def _project_capabilities(raw: dict) -> CloudCapabilities:
        return CloudCapabilities(
            hpc_available=bool(raw.get('hpc_available')),
            hpc_cluster=str(raw.get('hpc_cluster') or '国家超算互联网 · 东方超算云'),
            hpc_partition=str(raw.get('hpc_partition') or 'dg83'),
            remote_plugins=list(raw.get('remote_plugins') or []),
            remote_capabilities=dict(raw.get('remote_capabilities') or {}),
            slurm_limits={k: int(v) for k, v in (raw.get('slurm_limits') or {}).items()},
            ai_available=bool(raw.get('ai_available')),
            ai_provider_name=str(raw.get('ai_provider_name') or ''),
            ocr_available=bool(raw.get('ocr_available')),
            provider_model=raw.get('provider_model'),
            ocr_model=raw.get('ocr_model'),
        )

    def login(self, body: CloudLoginRequest) -> CloudAccountResponse:
        gateway_url = validate_gateway_url(body.gateway_url or default_gateway_url())
        try:
            with httpx.Client(timeout=httpx.Timeout(20, connect=10), transport=self.transport, follow_redirects=False) as client:
                response = client.post(
                    gateway_url + '/api/gateway/v1/auth/login',
                    json={'username': body.username.strip(), 'password': body.password},
                )
        except httpx.RequestError as exc:
            raise HTTPException(
                503,
                {'code': 'GATEWAY_UNREACHABLE', 'message': '无法连接企业云网关，请检查服务器地址与网络连接。'},
            ) from exc

        if response.is_redirect:
            raise HTTPException(502, {'code': 'GATEWAY_REDIRECT', 'message': '企业云网关发生重定向，已拒绝连接。'})
        try:
            payload = response.json()
        except ValueError as exc:
            raise HTTPException(502, {'code': 'GATEWAY_INVALID_RESPONSE', 'message': '企业云网关返回了无效响应。'}) from exc

        if response.status_code >= 400:
            detail = (payload.get('detail') if isinstance(payload, dict) else None) or {}
            code = detail.get('code', 'GATEWAY_LOGIN_FAILED') if isinstance(detail, dict) else 'GATEWAY_LOGIN_FAILED'
            msg = detail.get('message', '登录失败，请核对企业账号与密码。') if isinstance(detail, dict) else str(detail)
            raise HTTPException(response.status_code, {'code': code, 'message': msg})

        account = self._project_account(payload['account'])
        capabilities = self._project_capabilities(payload.get('capabilities') or {})
        saved = {
            'gateway_url': gateway_url,
            'token': str(payload['token']),
            'session_expires_at': payload.get('session_expires_at'),
            'session_state': 'signed_in',
            'account': account.model_dump(mode='json'),
            'capabilities': capabilities.model_dump(mode='json'),
            'updated_at': datetime.now(timezone.utc).isoformat(),
        }
        self._save(saved)
        return CloudAccountResponse(
            status='signed_in',
            gateway_url=gateway_url,
            gateway_reachable=True,
            session_expires_at=saved['session_expires_at'],
            account=account,
            capabilities=capabilities,
        )

    def status(self, refresh: bool = False) -> CloudAccountResponse:
        saved = read_saved_session(self.session_file)
        if not saved:
            return CloudAccountResponse(status='signed_out', gateway_url=default_gateway_url())

        gateway_url = str(saved['gateway_url'])
        account = self._project_account(saved['account']) if saved.get('account') else None
        capabilities = self._project_capabilities(saved['capabilities']) if saved.get('capabilities') else None
        if not refresh:
            state = 'expired' if saved.get('session_state') == 'expired' else 'signed_in'
            return CloudAccountResponse(
                status=state,
                gateway_url=gateway_url,
                gateway_reachable=None,
                session_expires_at=saved.get('session_expires_at'),
                account=account,
                capabilities=capabilities,
                notice=saved.get('notice'),
            )

        try:
            with httpx.Client(timeout=httpx.Timeout(15, connect=8), transport=self.transport, follow_redirects=False) as client:
                response = client.get(
                    gateway_url + '/api/gateway/v1/auth/me',
                    headers={'Authorization': 'Bearer ' + str(saved['token'])},
                )
        except httpx.RequestError:
            return CloudAccountResponse(
                status='signed_in',
                gateway_url=gateway_url,
                gateway_reachable=False,
                session_expires_at=saved.get('session_expires_at'),
                account=account,
                capabilities=capabilities,
                notice='当前离线或无法连接企业云网关；本地计算、报告与型号功能不受影响。',
            )

        if response.status_code in (401, 403):
            try:
                detail = response.json().get('detail') or {}
            except ValueError:
                detail = {}
            msg = detail.get('message') if isinstance(detail, dict) else '企业账号会话已过期或已停用，请重新登录。'
            saved['session_state'] = 'expired'
            saved['notice'] = msg
            self._save(saved)
            return CloudAccountResponse(
                status='expired',
                gateway_url=gateway_url,
                gateway_reachable=True,
                session_expires_at=saved.get('session_expires_at'),
                account=account,
                capabilities=capabilities,
                notice=msg,
            )
        if response.status_code >= 400:
            return CloudAccountResponse(
                status='signed_in',
                gateway_url=gateway_url,
                gateway_reachable=False,
                session_expires_at=saved.get('session_expires_at'),
                account=account,
                capabilities=capabilities,
                notice='企业云网关暂时繁忙，稍后可刷新配额。',
            )

        payload = response.json()
        account = self._project_account(payload['account'])
        capabilities = self._project_capabilities(payload.get('capabilities') or {})
        saved.update(
            session_state='signed_in',
            notice=None,
            account=account.model_dump(mode='json'),
            capabilities=capabilities.model_dump(mode='json'),
            updated_at=datetime.now(timezone.utc).isoformat(),
        )
        self._save(saved)
        return CloudAccountResponse(
            status='signed_in',
            gateway_url=gateway_url,
            gateway_reachable=True,
            session_expires_at=saved.get('session_expires_at'),
            account=account,
            capabilities=capabilities,
        )

    def logout(self) -> CloudAccountResponse:
        saved = read_saved_session(self.session_file)
        fallback_url = str(saved['gateway_url']) if saved and saved.get('gateway_url') else default_gateway_url()
        if saved and saved.get('token') and saved.get('gateway_url'):
            try:
                with httpx.Client(timeout=httpx.Timeout(8, connect=4), transport=self.transport, follow_redirects=False) as client:
                    client.post(
                        str(saved['gateway_url']).rstrip('/') + '/api/gateway/v1/auth/logout',
                        headers={'Authorization': 'Bearer ' + str(saved['token'])},
                    )
            except httpx.HTTPError:
                pass
        self.session_file.unlink(missing_ok=True)
        return CloudAccountResponse(status='signed_out', gateway_url=fallback_url)


def make_router(service: CloudAccountService) -> APIRouter:
    router = APIRouter(prefix='/api/cloud-account', tags=['cloud-account'])

    @router.get('', response_model=CloudAccountResponse)
    def get_account(refresh: bool = False):
        return service.status(refresh=refresh)

    @router.post('/login', response_model=CloudAccountResponse)
    def login_account(body: CloudLoginRequest):
        return service.login(body)

    @router.post('/logout', response_model=CloudAccountResponse)
    def logout_account():
        return service.logout()

    return router
