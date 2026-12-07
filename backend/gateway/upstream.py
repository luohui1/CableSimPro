"""Dynamic upstream AI (OpenAI-compatible + OCR) and HPC (SSH/Slurm) configuration & live probes."""
from __future__ import annotations

import ipaddress
import os
from pathlib import Path
import re
import shlex
import subprocess
from time import monotonic
from urllib.parse import urlsplit

import httpx
from pydantic import Field

from ..kernel.batch_files import atomic, read
from ..plugin_host.registry import Registry
from ..schemas import StrictModel
from .store import GatewayError

ROOT = Path(__file__).resolve().parents[2]
HOST_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$')
USER_RE = re.compile(r'^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$')
PARTITION_RE = re.compile(r'^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$')
GRES_RE = re.compile(r'^[A-Za-z0-9_.:,-]{1,64}$')
POSIX_PATH_RE = re.compile(r'^/[A-Za-z0-9_./-]+$')


class UpdateUpstreamAiRequest(StrictModel):
    provider_name: str = Field(default='OpenCode API', min_length=1, max_length=64)
    base_url: str = Field(min_length=8, max_length=300)
    api_key: str | None = Field(default=None, max_length=512)
    model: str = Field(min_length=1, max_length=120)
    ocr_base_url: str = Field(default='', max_length=300)
    ocr_api_key: str | None = Field(default=None, max_length=512)
    ocr_model: str = Field(default='mistral-ocr-4-1', max_length=120)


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


def validate_upstream_url(raw: str, *, allow_empty: bool = False) -> str:
    cleaned = raw.strip().rstrip('/')
    if not cleaned:
        if allow_empty:
            return ''
        raise GatewayError('INVALID_UPSTREAM_URL', '上游接口地址不能为空。', 422)
    parsed = urlsplit(cleaned)
    hostname = (parsed.hostname or '').lower()
    loopback = hostname in ('127.0.0.1', 'localhost', '::1')
    if (
        parsed.scheme not in ('https', 'http')
        or not hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or (parsed.scheme == 'http' and not loopback)
    ):
        raise GatewayError('INVALID_UPSTREAM_URL', '上游 AI 地址须使用 HTTPS（本机测试可用 127.0.0.1），且不含查询串或账密。', 422)
    try:
        ip = ipaddress.ip_address(hostname)
        if ip.is_link_local or (ip.is_private and not ip.is_loopback):
            raise GatewayError('UNSAFE_UPSTREAM_URL', '禁止将上游 AI 地址指向内网或云元数据地址。', 422)
    except ValueError:
        pass
    return cleaned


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
        generic_env = bool(os.environ.get('GATEWAY_AI_BASE_URL'))
        default_base = os.environ.get('GATEWAY_AI_BASE_URL', 'https://api.mistral.ai/v1').rstrip('/')
        default_key = (
            os.environ.get('GATEWAY_AI_API_KEY', '')
            if generic_env
            else (os.environ.get('GATEWAY_AI_API_KEY') or os.environ.get('MISTRAL_API_KEY', ''))
        )
        default_model = os.environ.get('GATEWAY_AI_MODEL', '' if generic_env else 'mistral-medium-2604')
        default_ocr_base = os.environ.get('GATEWAY_OCR_BASE_URL', '' if generic_env else default_base).rstrip('/')
        default_ocr_key = os.environ.get('GATEWAY_OCR_API_KEY') or os.environ.get('MISTRAL_API_KEY') or default_key
        default_ocr_model = os.environ.get('GATEWAY_OCR_MODEL', 'mistral-ocr-4-1' if default_ocr_base else '')

        provider_name = str(saved.get('provider_name') or ('自定义模型服务' if generic_env else 'Mistral'))
        base = str(saved.get('base_url') if 'base_url' in saved else default_base).rstrip('/')
        key = str(saved.get('api_key') if saved.get('api_key') else default_key)
        model = str(saved.get('model') if 'model' in saved else default_model)

        ocr_base = str(saved.get('ocr_base_url') if 'ocr_base_url' in saved else default_ocr_base).rstrip('/')
        ocr_key = str(saved.get('ocr_api_key') if saved.get('ocr_api_key') else default_ocr_key)
        ocr_model = str(saved.get('ocr_model') if 'ocr_model' in saved else default_ocr_model)

        try:
            valid_base = bool(validate_upstream_url(base)) if base else False
        except GatewayError:
            valid_base = False
        try:
            valid_ocr = bool(validate_upstream_url(ocr_base, allow_empty=True)) if ocr_base else False
        except GatewayError:
            valid_ocr = False

        ai_ready = bool(valid_base and model and key)
        ocr_ready = bool(valid_ocr and ocr_model and ocr_key)
        return {
            'provider_name': provider_name,
            'base_url': base,
            'available': ai_ready,
            'ocr_available': ocr_ready,
            'endpoint': base + '/chat/completions' if valid_base else '',
            'ocr_endpoint': ocr_base + '/ocr' if valid_ocr else '',
            'key': key,
            'ocr_key': ocr_key,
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
                'available': ai['available'],
                'ocr_base_url': ai['raw_ocr_base_url'],
                'ocr_model': ai['raw_ocr_model'],
                'has_ocr_key': bool(ai['ocr_key']),
                'ocr_key_masked': mask_secret(ai['ocr_key']),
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
        base_url = validate_upstream_url(body.base_url)
        ocr_base_url = validate_upstream_url(body.ocr_base_url, allow_empty=True)
        current = self.resolve_ai()
        next_key = body.api_key.strip() if body.api_key and body.api_key.strip() else current['key']
        next_ocr_key = body.ocr_api_key.strip() if body.ocr_api_key and body.ocr_api_key.strip() else current['ocr_key']
        if not next_key:
            raise GatewayError('AI_KEY_REQUIRED', '首次保存上游大模型配置须提供有效的 API Key。', 422)
        payload = {
            'provider_name': body.provider_name.strip(),
            'base_url': base_url,
            'api_key': next_key,
            'model': body.model.strip(),
            'ocr_base_url': ocr_base_url,
            'ocr_api_key': next_ocr_key,
            'ocr_model': body.ocr_model.strip(),
        }
        self.gateway_root.mkdir(parents=True, exist_ok=True)
        atomic(self.ai_path, payload)
        if os.name != 'nt':
            try:
                self.ai_path.chmod(0o600)
            except OSError:
                pass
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
            key_target.write_text(pem, encoding='utf-8')
            if os.name != 'nt':
                key_target.chmod(0o600)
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
        self.ssh_config_path.write_text(ssh_config_text, encoding='utf-8')
        if os.name != 'nt':
            self.ssh_config_path.chmod(0o600)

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
        if not ai['available']:
            raise GatewayError('GATEWAY_AI_UNCONFIGURED', '请先填写并保存上游大模型地址、模型名称与 API Key。', 422)
        started = monotonic()
        try:
            with httpx.Client(timeout=httpx.Timeout(25, connect=10), transport=transport, follow_redirects=False) as client:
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
        except httpx.RequestError as exc:
            raise GatewayError('AI_PROBE_UNREACHABLE', f'无法连接上游大模型接口：{exc}', 502) from exc

        elapsed_ms = int(round((monotonic() - started) * 1000))
        if resp.status_code >= 400:
            snippet = resp.text[:200]
            raise GatewayError('AI_PROBE_HTTP_ERROR', f'上游返回 HTTP {resp.status_code}：{snippet}', 502)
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
