"""Dynamic upstream AI (OpenAI-compatible + OCR) and HPC (SSH/Slurm) configuration & live probes."""
from __future__ import annotations

import asyncio
import ipaddress
import os
from pathlib import Path
import re
import shlex
import socket
import subprocess
from time import monotonic
from unicodedata import category
from urllib.parse import urlsplit

import anyio.to_thread
import httpcore
import httpx
from pydantic import Field, field_validator

from ..kernel.batch_files import atomic, atomic_private, atomic_private_bytes, read
from ..plugin_host.registry import Registry
from ..schemas import StrictModel
from .store import GatewayError

ROOT = Path(__file__).resolve().parents[2]
MISTRAL_DEFAULT_BASE = 'https://api.mistral.ai/v1'
MISTRAL_ORIGIN = 'https://api.mistral.ai'
HOST_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$')
USER_RE = re.compile(r'^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$')
PARTITION_RE = re.compile(r'^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$')
GRES_RE = re.compile(r'^[A-Za-z0-9_.:,-]{1,64}$')
POSIX_PATH_RE = re.compile(r'^/[A-Za-z0-9_./-]+$')


class UpdateUpstreamAiRequest(StrictModel):
    provider_name: str = Field(default='OpenCode API', min_length=1, max_length=64)
    base_url: str = Field(min_length=8, max_length=300)
    api_key: str | None = Field(default=None, max_length=512)
    confirm_api_key_origin: bool = Field(default=False, strict=True)
    model: str = Field(min_length=1, max_length=120)
    ocr_base_url: str = Field(default='', max_length=300)
    ocr_api_key: str | None = Field(default=None, max_length=512)
    confirm_ocr_key_origin: bool = Field(default=False, strict=True)
    ocr_model: str = Field(default='mistral-ocr-4-1', max_length=120)

    @field_validator('api_key', 'ocr_api_key', mode='before')
    @classmethod
    def validate_key(cls, value):
        if value is None:
            return None
        if not isinstance(value, str) or len(value) > 512:
            raise GatewayError('INVALID_UPSTREAM_KEY', '上游 API Key 格式不合法，请重新输入。', 422)
        return _credential(value, strict=True)


class UpdateUpstreamHpcRequest(StrictModel):
    cluster_name: str = Field(default='国家超算互联网 · 东方超算云', min_length=1, max_length=80)
    ssh_host: str = Field(min_length=1, max_length=253)
    ssh_port: int = Field(default=22, ge=1, le=65535)
    ssh_user: str = Field(min_length=1, max_length=64)
    ssh_private_key: str | None = Field(default=None, max_length=32768)
    partition: str = Field(min_length=1, max_length=64)
    gres: str = Field(default='', max_length=64)
    remote_root: str = Field(min_length=2, max_length=240)
    python_path: str = Field(min_length=2, max_length=240)
    maximum_array_tasks: int = Field(default=10, ge=1, le=1000)
    maximum_pending_tasks: int = Field(default=8, ge=1, le=256)
    accounting_cpus_per_task: int = Field(default=8, ge=1, le=128)
    max_memory_per_cpu_mb: int = Field(default=6500, ge=256, le=262144)


def mask_secret(value: str | None) -> str:
    if not value:
        return ''
    cleaned = value.strip()
    if len(cleaned) <= 8:
        return '••••'
    return f'{cleaned[:3]}••••{cleaned[-4:]}'


def _env(name: str) -> str:
    return (os.environ.get(name) or '').strip()


def _credential(value: str | None, *, strict: bool = False) -> str:
    value = value or ''
    if any(category(char) == 'Cc' for char in value):
        if strict:
            raise GatewayError('INVALID_UPSTREAM_KEY', '上游 API Key 含控制字符，请重新输入。', 422)
        return ''
    return value.strip()


def url_origin(raw: str) -> str:
    if not raw:
        return ''
    parsed = urlsplit(raw.strip())
    if not parsed.scheme or not parsed.hostname:
        return ''
    try:
        port = parsed.port
    except ValueError:
        return ''
    scheme = parsed.scheme.lower()
    host = parsed.hostname.lower()
    host_fmt = f'[{host}]' if ':' in host else host
    default_port = 443 if scheme == 'https' else 80 if scheme == 'http' else None
    if port and port != default_port:
        return f'{scheme}://{host_fmt}:{port}'
    return f'{scheme}://{host_fmt}'


def _is_explicit_loopback_host(hostname: str) -> bool:
    cleaned = hostname.strip().strip('[]').lower()
    if not cleaned:
        return False
    if cleaned == 'localhost':
        return True
    try:
        ip = ipaddress.ip_address(cleaned)
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        return bool(ip.is_loopback)
    except ValueError:
        return False


def _assert_safe_outbound_ip(
    ip_text: str,
    *,
    allow_loopback: bool = False,
    require_loopback: bool = False,
    status: int = 422,
) -> str:
    try:
        ip = ipaddress.ip_address(ip_text.strip().strip('[]').split('%', 1)[0])
    except ValueError as exc:
        raise GatewayError('UNSAFE_UPSTREAM_URL', '上游解析地址格式无效。', status) from exc
    effective = ip.ipv4_mapped if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None else ip
    if require_loopback:
        if not effective.is_loopback:
            raise GatewayError('UNSAFE_UPSTREAM_URL', '明文 HTTP 或本机回环主机仅允许连接到本机回环 IP。', status)
        return str(ip)
    if effective.is_loopback:
        if allow_loopback:
            return str(ip)
        raise GatewayError('UNSAFE_UPSTREAM_URL', '禁止将上游域名解析到本机回环地址。', status)
    if (
        not effective.is_global
        or effective.is_private
        or effective.is_link_local
        or effective.is_multicast
        or effective.is_reserved
        or effective.is_unspecified
    ):
        raise GatewayError('UNSAFE_UPSTREAM_URL', '禁止将上游 AI 地址指向内网、保留网段或云元数据地址。', status)
    return str(ip)


def validate_upstream_url(
    raw: str,
    *,
    allow_empty: bool = False,
    resolve_dns: bool = False,
    resolve_localhost: bool = True,
) -> str:
    cleaned = raw.strip().rstrip('/')
    if not cleaned:
        if allow_empty:
            return ''
        raise GatewayError('INVALID_UPSTREAM_URL', '上游接口地址不能为空。', 422)
    parsed = urlsplit(cleaned)
    hostname = (parsed.hostname or '').lower()
    try:
        port = parsed.port
    except ValueError as exc:
        raise GatewayError('INVALID_UPSTREAM_URL', '上游接口端口格式无效。', 422) from exc
    explicit_loopback = _is_explicit_loopback_host(hostname)
    if (
        parsed.scheme not in ('https', 'http')
        or not hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or (parsed.scheme == 'http' and not explicit_loopback)
    ):
        raise GatewayError('INVALID_UPSTREAM_URL', '上游 AI 地址须使用 HTTPS（本机测试仅限回环地址），且不含查询串或账密。', 422)
    must_loopback = parsed.scheme == 'http' or explicit_loopback
    is_literal_ip = False
    try:
        ipaddress.ip_address(hostname)
        is_literal_ip = True
    except ValueError:
        is_literal_ip = False

    if is_literal_ip:
        _assert_safe_outbound_ip(hostname, require_loopback=must_loopback, status=422)
    elif hostname == 'localhost' and resolve_localhost:
        effective_port = port or (443 if parsed.scheme == 'https' else 80)
        try:
            infos = socket.getaddrinfo(hostname, effective_port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise GatewayError('UNSAFE_UPSTREAM_URL', '本机 localhost 回环地址无法验证。', 422) from exc
        if not infos:
            raise GatewayError('UNSAFE_UPSTREAM_URL', '本机 localhost 回环地址无法验证。', 422)
        for info in infos:
            _assert_safe_outbound_ip(info[4][0], require_loopback=True, status=422)
    elif resolve_dns and hostname != 'localhost':
        effective_port = port or (443 if parsed.scheme == 'https' else 80)
        try:
            infos = socket.getaddrinfo(hostname, effective_port, type=socket.SOCK_STREAM)
        except OSError:
            infos = []
        for info in infos:
            _assert_safe_outbound_ip(info[4][0], require_loopback=must_loopback, status=422)
    return cleaned


def enforce_upstream_outbound_policy(target_url: str, *, require_dns: bool = False) -> str:
    """Enforce outbound SSRF & DNS policy before connecting; returns first validated IP if resolved."""
    validate_upstream_url(target_url, resolve_dns=False, resolve_localhost=False)
    parsed = urlsplit(target_url)
    hostname = (parsed.hostname or '').lower()
    port = parsed.port or (443 if parsed.scheme == 'https' else 80)
    must_loopback = parsed.scheme.lower() == 'http' or _is_explicit_loopback_host(hostname)
    try:
        ipaddress.ip_address(hostname)
        return _assert_safe_outbound_ip(hostname, require_loopback=must_loopback, status=502)
    except ValueError:
        pass
    try:
        infos = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        if require_dns or must_loopback:
            raise GatewayError('UPSTREAM_DNS_FAILED', f'无法解析上游服务地址：{hostname}', 502) from exc
        return ''
    if not infos:
        if require_dns or must_loopback:
            raise GatewayError('UPSTREAM_DNS_FAILED', f'无法解析上游服务地址：{hostname}', 502)
        return ''
    validated: list[str] = []
    for info in infos:
        validated.append(_assert_safe_outbound_ip(info[4][0], require_loopback=must_loopback, status=502))
    return validated[0]


class SafeOutboundBackend(httpcore.NetworkBackend):
    """Resolve and validate actual target IPs at TCP connect time to prevent DNS rebinding."""

    def __init__(self, inner: httpcore.NetworkBackend, *, require_loopback: bool = False):
        self._inner = inner
        self._require_loopback = require_loopback

    def connect_tcp(self, host: str, port: int, timeout=None, local_address=None, socket_options=None):
        cleaned = host.strip().strip('[]')
        must_loopback = self._require_loopback or _is_explicit_loopback_host(cleaned)
        try:
            ipaddress.ip_address(cleaned)
            pinned = _assert_safe_outbound_ip(cleaned, require_loopback=must_loopback, status=502)
            return self._inner.connect_tcp(
                pinned, port, timeout=timeout, local_address=local_address, socket_options=socket_options
            )
        except ValueError:
            pass
        try:
            infos = socket.getaddrinfo(cleaned, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise httpcore.ConnectError(f'DNS resolution failed for {cleaned}: {exc}') from exc
        if not infos:
            raise httpcore.ConnectError(f'No DNS records for {cleaned}')
        validated_ips: list[str] = []
        for info in infos:
            ip_str = _assert_safe_outbound_ip(info[4][0], require_loopback=must_loopback, status=502)
            if ip_str not in validated_ips:
                validated_ips.append(ip_str)
        last_err: Exception | None = None
        for ip_str in validated_ips:
            try:
                return self._inner.connect_tcp(
                    ip_str, port, timeout=timeout, local_address=local_address, socket_options=socket_options
                )
            except (httpcore.ConnectError, httpcore.ConnectTimeout) as exc:
                last_err = exc
        assert last_err is not None
        raise last_err

    def connect_unix_socket(self, path: str, timeout=None, socket_options=None):
        raise GatewayError('UNSAFE_UPSTREAM_URL', '禁止上游连接本地 Unix 套接字。', 502)

    def sleep(self, seconds: float) -> None:
        self._inner.sleep(seconds)


class SafeAsyncOutboundBackend(httpcore.AsyncNetworkBackend):
    """Async counterpart of SafeOutboundBackend pinning validated target IPs at connect_tcp."""

    def __init__(self, inner: httpcore.AsyncNetworkBackend, *, require_loopback: bool = False):
        self._inner = inner
        self._require_loopback = require_loopback

    async def connect_tcp(self, host: str, port: int, timeout=None, local_address=None, socket_options=None):
        cleaned = host.strip().strip('[]')
        must_loopback = self._require_loopback or _is_explicit_loopback_host(cleaned)
        try:
            ipaddress.ip_address(cleaned)
            pinned = _assert_safe_outbound_ip(cleaned, require_loopback=must_loopback, status=502)
            return await self._inner.connect_tcp(
                pinned, port, timeout=timeout, local_address=local_address, socket_options=socket_options
            )
        except ValueError:
            pass
        loop = asyncio.get_running_loop()
        try:
            infos = await loop.getaddrinfo(cleaned, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise httpcore.ConnectError(f'DNS resolution failed for {cleaned}: {exc}') from exc
        if not infos:
            raise httpcore.ConnectError(f'No DNS records for {cleaned}')
        validated_ips: list[str] = []
        for info in infos:
            ip_str = _assert_safe_outbound_ip(info[4][0], require_loopback=must_loopback, status=502)
            if ip_str not in validated_ips:
                validated_ips.append(ip_str)
        last_err: Exception | None = None
        for ip_str in validated_ips:
            try:
                return await self._inner.connect_tcp(
                    ip_str, port, timeout=timeout, local_address=local_address, socket_options=socket_options
                )
            except (httpcore.ConnectError, httpcore.ConnectTimeout) as exc:
                last_err = exc
        assert last_err is not None
        raise last_err

    async def connect_unix_socket(self, path: str, timeout=None, socket_options=None):
        raise GatewayError('UNSAFE_UPSTREAM_URL', '禁止上游连接本地 Unix 套接字。', 502)

    async def sleep(self, seconds: float) -> None:
        await self._inner.sleep(seconds)


class _SyncToAsyncTransport(httpx.AsyncBaseTransport):
    def __init__(self, sync_transport: httpx.BaseTransport):
        self._sync = sync_transport

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        await request.aread()
        return await anyio.to_thread.run_sync(self._sync.handle_request, request)

    async def aclose(self) -> None:
        await anyio.to_thread.run_sync(self._sync.close)


def build_sync_upstream_client(*, timeout: httpx.Timeout, transport=None, target_url: str = '') -> httpx.Client:
    if transport is not None:
        return httpx.Client(timeout=timeout, transport=transport, follow_redirects=False, trust_env=False)
    must_loopback = bool(target_url and urlsplit(target_url.strip()).scheme.lower() == 'http')
    safe_transport = httpx.HTTPTransport(retries=0, trust_env=False)
    safe_transport._pool._network_backend = SafeOutboundBackend(
        safe_transport._pool._network_backend,
        require_loopback=must_loopback,
    )
    return httpx.Client(timeout=timeout, transport=safe_transport, follow_redirects=False, trust_env=False)


def build_async_upstream_client(*, timeout: httpx.Timeout, transport=None, target_url: str = '') -> httpx.AsyncClient:
    if transport is not None:
        async_transport = transport if isinstance(transport, httpx.AsyncBaseTransport) else _SyncToAsyncTransport(transport)
        return httpx.AsyncClient(timeout=timeout, transport=async_transport, follow_redirects=False, trust_env=False)
    must_loopback = bool(target_url and urlsplit(target_url.strip()).scheme.lower() == 'http')
    safe_transport = httpx.AsyncHTTPTransport(retries=0, trust_env=False)
    safe_transport._pool._network_backend = SafeAsyncOutboundBackend(
        safe_transport._pool._network_backend,
        require_loopback=must_loopback,
    )
    return httpx.AsyncClient(timeout=timeout, transport=safe_transport, follow_redirects=False, trust_env=False)


def parse_ssh_config_file(path: Path) -> dict[str, str]:
    info: dict[str, str] = {}
    if not path.is_file():
        return info
    for raw_line in path.read_text('utf-8', errors='replace').splitlines():
        line = raw_line.strip()
        if not line or line.startswith('#'):
            continue
        parts = line.split(None, 1)
        if len(parts) == 2:
            info[parts[0].lower()] = parts[1].strip()
    return info


def default_remote_capabilities(existing: dict | None = None) -> dict[str, list[str]]:
    remote: dict[str, list[str]] = {}
    if isinstance(existing, dict):
        for key, values in existing.items():
            if isinstance(key, str) and isinstance(values, list) and all(isinstance(v, str) for v in values):
                remote[key] = list(values)
    try:
        registry = Registry(ROOT / 'plugins')
        for plugin_id, plugin in registry.plugins.items():
            required = [cap.id for cap in plugin.manifest.capabilities if cap.solver == 'slurm']
            if required:
                remote[plugin_id] = sorted(set(remote.get(plugin_id, []) + required))
    except (OSError, ValueError):
        remote.setdefault('cablesim.hybrid-rating', ['physics-comparison', 'train-model', 'training-sample'])
    return remote


class UpstreamManager:
    """Manages hot-reloadable upstream AI & HPC (SSH / Slurm) configs on the gateway."""

    def __init__(self, gateway_root: Path, profile_path: Path):
        self.gateway_root = Path(gateway_root)
        self.profile_path = Path(profile_path)
        self.ai_path = self.gateway_root / 'upstream-ai.json'
        self.ssh_key_path = self.gateway_root / 'upstream_hpc_id_rsa'
        self.ssh_config_path = self.gateway_root / 'upstream_ssh_config'

    def resolve_ai(self) -> dict:
        saved = read(self.ai_path) if self.ai_path.is_file() else {}
        env_ai_base = _env('GATEWAY_AI_BASE_URL').rstrip('/')
        generic_env = bool(env_ai_base)
        default_base = env_ai_base or MISTRAL_DEFAULT_BASE
        default_origin = url_origin(default_base)

        env_ai_key = _credential(os.environ.get('GATEWAY_AI_API_KEY'))
        mistral_key = _credential(os.environ.get('MISTRAL_API_KEY'))
        if env_ai_key:
            default_key = env_ai_key
            default_key_origin = default_origin
        elif default_origin == MISTRAL_ORIGIN and mistral_key:
            default_key = mistral_key
            default_key_origin = MISTRAL_ORIGIN
        else:
            default_key = ''
            default_key_origin = ''

        env_ai_model = _env('GATEWAY_AI_MODEL')
        default_model = env_ai_model or ('' if generic_env else 'mistral-medium-2604')

        env_ocr_base = _env('GATEWAY_OCR_BASE_URL').rstrip('/')
        default_ocr_base = env_ocr_base or ('' if generic_env else default_base)
        default_ocr_origin = url_origin(default_ocr_base)

        env_ocr_key = _credential(os.environ.get('GATEWAY_OCR_API_KEY'))
        if env_ocr_key and default_ocr_origin:
            default_ocr_key = env_ocr_key
            default_ocr_key_origin = default_ocr_origin
        elif default_ocr_origin == MISTRAL_ORIGIN and mistral_key:
            default_ocr_key = mistral_key
            default_ocr_key_origin = MISTRAL_ORIGIN
        elif default_ocr_origin and default_ocr_origin == default_key_origin and default_key:
            default_ocr_key = default_key
            default_ocr_key_origin = default_key_origin
        else:
            default_ocr_key = ''
            default_ocr_key_origin = ''

        env_ocr_model = _env('GATEWAY_OCR_MODEL')
        default_ocr_model = env_ocr_model or ('mistral-ocr-4-1' if default_ocr_base else '')

        provider_name = str(saved.get('provider_name') or ('自定义模型服务' if generic_env else 'Mistral'))
        base = str(saved.get('base_url') if 'base_url' in saved else default_base).rstrip('/')
        base_origin = url_origin(base)
        ai_rebind_required = False
        pending_ai_key = ''
        if 'api_key' in saved:
            raw_saved_key = _credential(str(saved.get('api_key') or ''))
            saved_key_origin = url_origin(str(saved.get('api_key_origin') or ''))
            if raw_saved_key and not saved_key_origin:
                ai_rebind_required = True
                pending_ai_key = raw_saved_key
                key = ''
                key_origin = ''
            elif raw_saved_key and base_origin and saved_key_origin == base_origin:
                key = raw_saved_key
                key_origin = saved_key_origin
            else:
                key = ''
                key_origin = ''
        elif base_origin and base_origin == default_key_origin and default_key:
            key = default_key
            key_origin = default_key_origin
        else:
            key = ''
            key_origin = ''

        model = str(saved.get('model') if 'model' in saved else default_model)

        ocr_base = str(saved.get('ocr_base_url') if 'ocr_base_url' in saved else default_ocr_base).rstrip('/')
        ocr_origin = url_origin(ocr_base)
        ocr_rebind_required = False
        pending_ocr_key = ''
        if not ocr_origin:
            ocr_key = ''
            ocr_key_origin = ''
        elif 'ocr_api_key' in saved:
            raw_saved_ocr = _credential(str(saved.get('ocr_api_key') or ''))
            saved_ocr_origin = url_origin(str(saved.get('ocr_key_origin') or ''))
            if raw_saved_ocr and not saved_ocr_origin:
                ocr_rebind_required = True
                pending_ocr_key = raw_saved_ocr
                ocr_key = ''
                ocr_key_origin = ''
            elif raw_saved_ocr and saved_ocr_origin == ocr_origin:
                ocr_key = raw_saved_ocr
                ocr_key_origin = saved_ocr_origin
            else:
                ocr_key = ''
                ocr_key_origin = ''
        elif ocr_origin == default_ocr_key_origin and default_ocr_key:
            ocr_key = default_ocr_key
            ocr_key_origin = default_ocr_key_origin
        elif ocr_origin == key_origin and key:
            ocr_key = key
            ocr_key_origin = key_origin
        else:
            ocr_key = ''
            ocr_key_origin = ''

        ocr_model = str(saved.get('ocr_model') if 'ocr_model' in saved else default_ocr_model)

        try:
            valid_base = bool(validate_upstream_url(base, resolve_localhost=False)) if base else False
        except GatewayError:
            valid_base = False
        try:
            valid_ocr = bool(validate_upstream_url(ocr_base, allow_empty=True, resolve_localhost=False)) if ocr_base else False
        except GatewayError:
            valid_ocr = False

        ai_ready = bool(valid_base and model and key and key_origin == base_origin and not ai_rebind_required)
        ocr_ready = bool(valid_ocr and ocr_model and ocr_key and ocr_key_origin == ocr_origin and not ocr_rebind_required)
        return {
            'provider_name': provider_name,
            'base_url': base,
            'available': ai_ready,
            'ocr_available': ocr_ready,
            'endpoint': base + '/chat/completions' if valid_base else '',
            'ocr_endpoint': ocr_base + '/ocr' if valid_ocr else '',
            'key': key if (key and key_origin == base_origin and not ai_rebind_required) else '',
            'key_origin': key_origin if (key and key_origin == base_origin and not ai_rebind_required) else '',
            'key_rebind_required': ai_rebind_required,
            '_pending_key': pending_ai_key,
            'ocr_key': ocr_key if (ocr_key and ocr_key_origin == ocr_origin and not ocr_rebind_required) else '',
            'ocr_key_origin': ocr_key_origin if (ocr_key and ocr_key_origin == ocr_origin and not ocr_rebind_required) else '',
            'ocr_key_rebind_required': ocr_rebind_required,
            '_pending_ocr_key': pending_ocr_key,
            'provider_model': model,
            'ocr_model': ocr_model if ocr_ready else None,
            'raw_ocr_base_url': ocr_base,
            'raw_ocr_model': ocr_model,
        }

    def public_view(self) -> dict:
        ai = self.resolve_ai()
        profile = read(self.profile_path) if self.profile_path.is_file() else {}
        ssh_cfg_file = Path(profile['ssh_config']) if profile.get('ssh_config') else self.ssh_config_path
        ssh_parsed = parse_ssh_config_file(ssh_cfg_file)
        key_file = Path(ssh_parsed['identityfile']) if ssh_parsed.get('identityfile') else self.ssh_key_path
        return {
            'ai': {
                'provider_name': ai['provider_name'],
                'base_url': ai['base_url'],
                'model': ai['provider_model'],
                'has_api_key': bool(ai['key']),
                'api_key_masked': mask_secret(ai['key']),
                'api_key_rebind_required': ai['key_rebind_required'],
                'api_key_pending_masked': mask_secret(ai['_pending_key']),
                'available': ai['available'],
                'ocr_base_url': ai['raw_ocr_base_url'],
                'ocr_model': ai['raw_ocr_model'],
                'has_ocr_key': bool(ai['ocr_key']),
                'ocr_key_masked': mask_secret(ai['ocr_key']),
                'ocr_key_rebind_required': ai['ocr_key_rebind_required'],
                'ocr_key_pending_masked': mask_secret(ai['_pending_ocr_key']),
                'ocr_available': ai['ocr_available'],
            },
            'hpc': {
                'configured': self.profile_path.is_file(),
                'cluster_name': profile.get('cluster_name', '国家超算互联网 · 东方超算云'),
                'ssh_alias': profile.get('ssh_alias', 'scnet'),
                'ssh_host': profile.get('ssh_host') or ssh_parsed.get('hostname', ''),
                'ssh_port': int(profile.get('ssh_port') or ssh_parsed.get('port') or 22),
                'ssh_user': profile.get('ssh_user') or ssh_parsed.get('user', ''),
                'has_ssh_key': key_file.is_file(),
                'partition': profile.get('partition', 'hx1hdnormal'),
                'gres': profile.get('gres', ''),
                'remote_root': profile.get('remote_root', ''),
                'python_path': profile.get('python', ''),
                'maximum_array_tasks': int(profile.get('maximum_array_tasks', 10)),
                'maximum_pending_tasks': int(profile.get('maximum_pending_tasks', 8)),
                'accounting_cpus_per_task': int(profile.get('accounting_cpus_per_task', 8)),
                'max_memory_per_cpu_mb': int(profile.get('max_memory_per_cpu_mb', 6500)),
            },
        }

    def save_ai(self, body: UpdateUpstreamAiRequest) -> dict:
        supplied_ai_key = _credential(body.api_key, strict=True)
        supplied_ocr_key = _credential(body.ocr_api_key, strict=True)
        base_url = validate_upstream_url(body.base_url)
        ocr_base_url = validate_upstream_url(body.ocr_base_url, allow_empty=True)
        new_ai_origin = url_origin(base_url)
        new_ocr_origin = url_origin(ocr_base_url)

        current = self.resolve_ai()
        old_ai_origin = url_origin(current['base_url'])
        old_ocr_origin = url_origin(current['raw_ocr_base_url'])

        ai_origin_changed = bool(old_ai_origin and new_ai_origin != old_ai_origin)
        ocr_origin_changed = bool(ocr_base_url and old_ocr_origin and new_ocr_origin != old_ocr_origin)

        keep_pending_ai = False
        ai_rebound_now = False
        if supplied_ai_key:
            next_key = supplied_ai_key
            next_key_origin = new_ai_origin
            ai_rebound_now = True
        elif not ai_origin_changed and current['key'] and current.get('key_origin') == new_ai_origin:
            next_key = current['key']
            next_key_origin = new_ai_origin
        elif not ai_origin_changed and current.get('key_rebind_required') and current.get('_pending_key'):
            if body.confirm_api_key_origin:
                next_key = current['_pending_key']
                next_key_origin = new_ai_origin
                ai_rebound_now = True
            else:
                keep_pending_ai = True
                next_key = current['_pending_key']
                next_key_origin = ''
        else:
            next_key = ''
            next_key_origin = ''

        keep_pending_ocr = False
        ocr_rebound_now = False
        if not ocr_base_url:
            next_ocr_key = ''
            next_ocr_origin = ''
            if current.get('ocr_key') or current.get('ocr_key_rebind_required'):
                ocr_rebound_now = True
        elif supplied_ocr_key:
            next_ocr_key = supplied_ocr_key
            next_ocr_origin = new_ocr_origin
            ocr_rebound_now = True
        elif not ocr_origin_changed and current['ocr_key'] and current.get('ocr_key_origin') == new_ocr_origin:
            next_ocr_key = current['ocr_key']
            next_ocr_origin = new_ocr_origin
        elif not ocr_origin_changed and current.get('ocr_key_rebind_required') and current.get('_pending_ocr_key'):
            if body.confirm_ocr_key_origin:
                next_ocr_key = current['_pending_ocr_key']
                next_ocr_origin = new_ocr_origin
                ocr_rebound_now = True
            else:
                keep_pending_ocr = True
                next_ocr_key = current['_pending_ocr_key']
                next_ocr_origin = ''
        else:
            next_ocr_key = ''
            next_ocr_origin = ''

        payload = {
            'provider_name': body.provider_name.strip(),
            'base_url': base_url,
            'api_key': next_key,
            'api_key_origin': next_key_origin,
            'model': body.model.strip(),
            'ocr_base_url': ocr_base_url,
            'ocr_api_key': next_ocr_key,
            'ocr_key_origin': next_ocr_origin,
            'ocr_model': body.ocr_model.strip(),
        }

        if not next_key:
            if ai_origin_changed and (current['key'] or current.get('key_rebind_required') or self.ai_path.is_file()):
                atomic_private(self.ai_path, payload)
                raise GatewayError('AI_KEY_REQUIRED', '上游大模型服务地址已变更，旧密钥已清空，请重新填写新服务的 API Key。', 422)
            raise GatewayError('AI_KEY_REQUIRED', '保存上游大模型配置须提供有效的 API Key。', 422)

        if ocr_base_url and not next_ocr_key:
            if ocr_origin_changed or current['ocr_key'] or current.get('ocr_key_rebind_required') or self.ai_path.is_file():
                atomic_private(self.ai_path, payload)
                raise GatewayError('OCR_KEY_REQUIRED', '上游 OCR 服务地址已变更，旧 OCR 密钥已清空，请重新填写新服务的 OCR API Key。', 422)
            raise GatewayError('OCR_KEY_REQUIRED', '启用扫描件云端 OCR 服务须提供对应的 OCR API Key。', 422)

        if keep_pending_ai and not ocr_rebound_now:
            raise GatewayError(
                'AI_KEY_REBIND_REQUIRED',
                '旧版上游大模型密钥缺少可信域名来源，请重新输入 API Key 或显式确认绑定当前服务地址。',
                422,
            )
        if keep_pending_ocr and not ai_rebound_now:
            raise GatewayError(
                'OCR_KEY_REBIND_REQUIRED',
                '旧版上游 OCR 密钥缺少可信域名来源，请重新输入 OCR API Key 或显式确认绑定当前 OCR 地址。',
                422,
            )

        atomic_private(self.ai_path, payload)
        return self.public_view()['ai']

    def save_hpc(self, body: UpdateUpstreamHpcRequest) -> dict:
        host = body.ssh_host.strip()
        user = body.ssh_user.strip()
        partition = body.partition.strip()
        gres = body.gres.strip()
        remote_root = body.remote_root.strip().rstrip('/')
        python_path = body.python_path.strip()

        if not HOST_RE.fullmatch(host):
            raise GatewayError('INVALID_SSH_HOST', '超算 SSH 地址格式不合法（禁止空白或前导连字符）。', 422)
        if not USER_RE.fullmatch(user):
            raise GatewayError('INVALID_SSH_USER', '超算登录用户名格式不合法。', 422)
        if not PARTITION_RE.fullmatch(partition):
            raise GatewayError('INVALID_PARTITION', 'Slurm 分区名称格式不合法。', 422)
        if gres and not GRES_RE.fullmatch(gres):
            raise GatewayError('INVALID_GRES', 'GRES 加速卡配置格式不合法（示例：dcu:1）。', 422)
        for label, val in (('remote_root', remote_root), ('python_path', python_path)):
            if not POSIX_PATH_RE.fullmatch(val) or '..' in val.split('/'):
                raise GatewayError('INVALID_REMOTE_PATH', f'{label} 必须为合法的 Linux 绝对路径。', 422)

        existing = read(self.profile_path) if self.profile_path.is_file() else {}
        existing_ssh_cfg = Path(existing['ssh_config']) if existing.get('ssh_config') else self.ssh_config_path
        existing_parsed = parse_ssh_config_file(existing_ssh_cfg)
        key_target = self.ssh_key_path

        self.gateway_root.mkdir(parents=True, exist_ok=True)
        if body.ssh_private_key and body.ssh_private_key.strip():
            pem = body.ssh_private_key.replace('\r\n', '\n').strip() + '\n'
            if 'PRIVATE KEY-----' not in pem:
                raise GatewayError('INVALID_SSH_KEY', '请粘贴完整的 OpenSSH / RSA / Ed25519 私钥内容。', 422)
            atomic_private_bytes(key_target, pem.encode('utf-8'))
        elif not key_target.is_file():
            old_key = Path(existing_parsed['identityfile']) if existing_parsed.get('identityfile') else None
            if old_key and old_key.is_file():
                key_target = old_key
            else:
                raise GatewayError('SSH_KEY_REQUIRED', '首次配置超算通道请粘贴超算 SSH 登录私钥。', 422)

        alias = 'hpc-upstream'
        ssh_config_text = (
            f'Host {alias}\n'
            f'    HostName {host}\n'
            f'    Port {int(body.ssh_port)}\n'
            f'    User {user}\n'
            f'    IdentityFile {key_target.as_posix()}\n'
            f'    IdentitiesOnly yes\n'
            f'    PubkeyAcceptedAlgorithms +ssh-rsa\n'
            f'    UpdateHostKeys no\n'
            f'    LogLevel ERROR\n'
            f'    StrictHostKeyChecking accept-new\n'
            f'    ServerAliveInterval 30\n'
            f'    ServerAliveCountMax 3\n'
            f'    TCPKeepAlive yes\n'
        )
        atomic_private_bytes(self.ssh_config_path, ssh_config_text.encode('utf-8'))

        next_profile = {
            'cluster_name': body.cluster_name.strip(),
            'ssh_alias': alias,
            'ssh_host': host,
            'ssh_port': int(body.ssh_port),
            'ssh_user': user,
            'ssh_config': self.ssh_config_path.as_posix(),
            'partition': partition,
            **({'gres': gres} if gres else {}),
            'remote_root': remote_root,
            'python': python_path,
            'budget_core_hours': float(existing.get('budget_core_hours', 2000.0)),
            'total_budget_core_hours': float(existing.get('total_budget_core_hours', 20000.0)),
            'maximum_array_tasks': int(body.maximum_array_tasks),
            'maximum_pending_tasks': int(body.maximum_pending_tasks),
            'accounting_cpus_per_task': int(body.accounting_cpus_per_task),
            'max_memory_per_cpu_mb': int(body.max_memory_per_cpu_mb),
            'remote_plugins': existing.get('remote_plugins', ['cablesim.comsol-bridge', 'cablesim.simulation']),
            'remote_capabilities': default_remote_capabilities(existing.get('remote_capabilities')),
        }
        self.profile_path.parent.mkdir(parents=True, exist_ok=True)
        atomic(self.profile_path, next_profile)
        return self.public_view()['hpc']

    def probe_ai(self, *, transport=None) -> dict:
        ai = self.resolve_ai()
        if ai.get('key_rebind_required'):
            raise GatewayError(
                'AI_KEY_REBIND_REQUIRED',
                '旧版上游大模型密钥缺少可信域名绑定，通道已暂停，请先在后台重新录入或确认绑定。',
                422,
            )
        if not ai['available'] or not ai['key'] or ai.get('key_origin') != url_origin(ai['endpoint']):
            raise GatewayError('GATEWAY_AI_UNCONFIGURED', '请先填写并保存上游大模型地址、模型名称与对应域名的 API Key。', 422)
        validate_upstream_url(ai['endpoint'])
        if transport is None:
            enforce_upstream_outbound_policy(ai['endpoint'], require_dns=True)
        started = monotonic()
        try:
            with build_sync_upstream_client(
                timeout=httpx.Timeout(25, connect=10),
                transport=transport,
                target_url=ai['endpoint'],
            ) as client:
                resp = client.post(
                    ai['endpoint'],
                    headers={'Authorization': 'Bearer ' + ai['key']},
                    json={
                        'model': ai['provider_model'],
                        'messages': [{'role': 'user', 'content': 'Reply with JSON {"ok": true} only.'}],
                        'temperature': 0,
                        'max_tokens': 256,
                        'response_format': {'type': 'json_object'},
                    },
                )
        except (httpx.RequestError, UnicodeError) as exc:
            raise GatewayError('AI_PROBE_UNREACHABLE', '无法连接上游大模型接口。', 502) from exc

        if resp.is_redirect:
            raise GatewayError('UPSTREAM_REDIRECT_REJECTED', '上游大模型服务发生重定向，已拒绝连接。', 502)

        elapsed_ms = int(round((monotonic() - started) * 1000))
        if resp.status_code >= 400:
            raise GatewayError('AI_PROBE_HTTP_ERROR', f'上游返回 HTTP {resp.status_code}。', 502)
        try:
            payload = resp.json()
            returned_model = str(payload.get('model') or ai['provider_model'])
            content = payload['choices'][0]['message']['content']
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise GatewayError('AI_PROBE_INVALID_PAYLOAD', '上游返回了非标准 OpenAI Chat 响应格式。', 502) from exc
        return {
            'ok': True,
            'provider_name': ai['provider_name'],
            'model': returned_model,
            'elapsed_ms': elapsed_ms,
            'sample_reply': str(content)[:120],
            'ocr_available': ai['ocr_available'],
            'ocr_model': ai['ocr_model'],
        }

    def probe_hpc(self) -> dict:
        if not self.profile_path.is_file():
            raise GatewayError('GATEWAY_HPC_UNCONFIGURED', '请先填写并保存超算 SSH 登录配置。', 422)
        profile = read(self.profile_path)
        alias = str(profile.get('ssh_alias') or '')
        if not re.fullmatch(r'[A-Za-z0-9_.-]+', alias):
            raise GatewayError('INVALID_SSH_ALIAS', '超算 SSH 别名格式不合法。', 422)
        options = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12']
        if profile.get('ssh_config'):
            options = ['-F', str(profile['ssh_config']), *options]
        py_bin = str(profile.get('python') or '')
        if not POSIX_PATH_RE.fullmatch(py_bin) or '..' in py_bin.split('/'):
            raise GatewayError('INVALID_REMOTE_PATH', '远端 Python 路径格式不合法。', 422)
        remote_cmd = f'sbatch --version && {shlex.quote(py_bin)} --version'
        started = monotonic()
        try:
            result = subprocess.run(
                ['ssh', '-n', *options, alias, remote_cmd],
                capture_output=True,
                text=True,
                encoding='utf-8',
                errors='replace',
                timeout=20,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise GatewayError('HPC_PROBE_TIMEOUT', f'连接超算 SSH 超时或失败：{exc}', 502) from exc
        elapsed_ms = int(round((monotonic() - started) * 1000))
        if result.returncode != 0:
            err = (result.stderr or result.stdout).strip()[-300:]
            raise GatewayError('HPC_PROBE_FAILED', f'超算 SSH 或远端环境校验未通过：{err}', 502)
        lines = [line.strip() for line in result.stdout.splitlines() if line.strip()]
        return {
            'ok': True,
            'cluster_name': profile.get('cluster_name', alias),
            'partition': profile.get('partition', ''),
            'slurm_version': lines[0] if lines else 'ok',
            'python_version': lines[1] if len(lines) > 1 else py_bin,
            'elapsed_ms': elapsed_ms,
        }
