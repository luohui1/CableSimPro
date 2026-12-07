"""Standalone cloud gateway FastAPI service: enterprise auth, quota ledger, AI & HPC proxy."""
from __future__ import annotations

import base64
import binascii
from collections import defaultdict
from contextlib import ExitStack, contextmanager
from functools import partial
import gzip
from hashlib import sha256
import io
import json
from math import ceil
import os
from pathlib import Path
import re
import shutil
import tarfile
from tempfile import TemporaryDirectory
import threading
import time
from time import monotonic
from uuid import UUID, uuid5

import anyio
import anyio.to_thread
from fastapi import Depends, FastAPI, Header, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
import httpx
from pydantic import Field
from starlette.datastructures import MutableHeaders

from .. import __version__
from ..kernel.batch_budget import BudgetExceeded, BudgetLedger
from ..kernel.batch_files import atomic, digest, locked, read
from ..kernel.batch_runtime import freeze_runtime
from ..kernel.batch_slurm import RemoteDisconnected, SlurmBackend
from ..kernel.workspace import fingerprint
from ..plugin_host import PluginHostError
from ..plugin_host.registry import Registry
from ..schemas import StrictModel
from .admin import LoginRateLimiter, make_admin_router, verified_client_ip
from .store import USERNAME_PATTERN, GatewayError, GatewayStore, valid_usage_integer
from .upstream import (
    UpstreamManager,
    build_async_upstream_client,
    url_origin,
    validate_upstream_url,
)

ROOT = Path(__file__).resolve().parents[2]
PRELOAD_NAME_RE = re.compile(r'^preload-([0-9a-f]{64})\.tar\.gz$')
CASE_ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,80}$')
ALLOWED_PRELOAD_MEMBERS = frozenset({'snapshot.json', 'output.json', 'source.json'})
MAX_PRELOAD_BYTES = 100 * 1024 * 1024
MAX_PRELOAD_MEMBER_EXPANDED_BYTES = 160 * 1024 * 1024
MAX_PRELOAD_TOTAL_EXPANDED_BYTES = 320 * 1024 * 1024
MAX_PRELOAD_STREAM_SLACK_BYTES = 64 * 1024
MAX_HPC_REQUEST_BYTES = 150 * 1024 * 1024
MAX_AI_REQUEST_BYTES = 32 * 1024 * 1024
MAX_CONTROL_REQUEST_BYTES = 2 * 1024 * 1024
MAX_JSON_RESPONSE_BYTES = 4 * 1024 * 1024
MAX_STREAM_RESPONSE_BYTES = 16 * 1024 * 1024
MAX_OCR_PAGES = 20


class _PayloadTooLarge(Exception):
    pass


class GatewayBoundaryMiddleware:
    """Enforce cumulative actual received body byte limits and response security headers."""

    def __init__(self, app):
        self.app = app

    @staticmethod
    def _limit_for_path(path: str) -> int:
        if path == '/api/gateway/v1/hpc/jobs/submit':
            return MAX_HPC_REQUEST_BYTES
        if path.startswith('/api/gateway/v1/ai/'):
            return MAX_AI_REQUEST_BYTES
        return MAX_CONTROL_REQUEST_BYTES

    @staticmethod
    def _size_error_response(path: str) -> JSONResponse:
        payload: dict = {'detail': {'code': 'REQUEST_SIZE_LIMIT', 'message': '请求体超过网关上限。'}}
        if path.startswith('/api/gateway/v1/ai/'):
            payload['error'] = {'code': 'REQUEST_SIZE_LIMIT', 'message': '请求体超过网关上限。', 'type': 'gateway_error'}
        return JSONResponse(
            payload,
            status_code=413,
            headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'},
        )

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http':
            return await self.app(scope, receive, send)

        path = scope.get('path') or ''
        max_bytes = self._limit_for_path(path)
        raw_headers = {k.lower(): v for k, v in (scope.get('headers') or [])}
        content_length = raw_headers.get(b'content-length')
        if content_length is not None:
            try:
                text_len = content_length.decode('ascii').strip()
            except UnicodeDecodeError:
                text_len = 'invalid'
            if not text_len.isdigit() or int(text_len) > max_bytes:
                resp = self._size_error_response(path)
                return await resp(scope, receive, send)

        received = 0
        response_started = False

        async def bounded_receive():
            nonlocal received
            message = await receive()
            if message['type'] == 'http.request':
                chunk = message.get('body', b'')
                received += len(chunk)
                if received > max_bytes:
                    raise _PayloadTooLarge()
            return message

        async def send_with_headers(message):
            nonlocal response_started
            if message['type'] == 'http.response.start':
                response_started = True
                headers = MutableHeaders(scope=message)
                headers['Cache-Control'] = 'no-store'
                headers['X-Content-Type-Options'] = 'nosniff'
            await send(message)

        try:
            await self.app(scope, bounded_receive, send_with_headers)
        except _PayloadTooLarge:
            if not response_started:
                resp = self._size_error_response(path)
                await resp(scope, receive, send)
            else:
                raise


class LoginRequest(StrictModel):
    username: str = Field(min_length=2, max_length=64)
    password: str = Field(min_length=1, max_length=256)


class GatewayHpcSubmitRequest(StrictModel):
    plan: dict
    plan_sha256: str = Field(pattern=r'^[0-9a-f]{64}$')
    inputs: dict[str, dict] = Field(default_factory=dict)
    attachments_b64: dict[str, str] = Field(default_factory=dict)
    indices: list[int] = Field(min_length=1, max_length=5000)
    retry: bool = Field(default=False, strict=True)
    retry_id: str | None = None


def extract_bearer(authorization: str | None = Header(default=None)) -> str:
    if not authorization or not authorization.startswith('Bearer '):
        raise GatewayError('AUTH_REQUIRED', '缺少 Bearer 登录令牌，请在桌面端设置页登录企业账号。', 401)
    return authorization[7:].strip()


def account_jobs_root(staging_root: Path, username: str) -> Path:
    if not USERNAME_PATTERN.fullmatch(username):
        raise GatewayError('INVALID_USERNAME', '企业账号标识不合法。', 422)
    accounts_base = (staging_root / 'accounts').resolve()
    target = (accounts_base / username).resolve()
    if target.parent != accounts_base or not target.is_relative_to(accounts_base):
        raise GatewayError('UNSAFE_ACCOUNT_PATH', '账号隔离目录解析越界。', 422)
    return target


def estimate_submission_seconds(plan: dict, indices: list[int], profile: dict) -> tuple[str, int]:
    resources = plan.get('execution') or {}
    samples = plan.get('samples') or []
    if not indices or len(indices) != len(set(indices)) or any(type(i) is not int or not 0 <= i < len(samples) for i in indices):
        raise GatewayError('INVALID_INDICES', '超算样本索引超出有效范围。', 422)
    parallelism = int(resources.get('slurm_parallelism') or 1)
    wall_seconds = int(resources.get('slurm_wall_seconds') or 600)
    memory_mb = int(resources.get('slurm_memory_mb') or 1024)
    workers = int(resources.get('slurm_cpus_per_task') or 1)
    if parallelism <= 0 or wall_seconds <= 0 or memory_mb <= 0 or workers <= 0:
        raise GatewayError('INVALID_RESOURCES', '超算资源参数必须为正整数。', 422)
    maximum = min(
        int(profile.get('maximum_array_tasks', 1000)),
        int(profile.get('maximum_pending_tasks', 8)),
        parallelism,
    )
    group_size = (len(indices) + maximum - 1) // maximum
    groups = [indices[i:i + group_size] for i in range(0, len(indices), group_size)]
    retry = bool(plan.get('_retry_flag', False))
    retry_id = plan.get('_retry_id')
    try:
        normalized_retry_id = str(UUID(str(retry_id))) if retry and retry_id else None
    except (ValueError, TypeError) as exc:
        raise GatewayError('INVALID_RETRY_ID', '重试标识 retry_id 须为有效 UUID。', 422) from exc
    token = str(uuid5(
        UUID(str(plan['id'])),
        digest({
            'indices': indices,
            'task_groups': groups,
            'retry': retry,
            'retry_id': normalized_retry_id,
        }),
    ))
    cpus = max(
        workers,
        int(profile.get('accounting_cpus_per_task', 1)),
        ceil(memory_mb / int(profile.get('max_memory_per_cpu_mb', 6500))),
    )
    estimate = len(groups) * cpus * ceil(group_size / workers) * wall_seconds
    return token, int(estimate)


class _BoundedDecompressStream:
    """Count and bound actual decompressed bytes from gzip stream before tar reads further."""

    def __init__(self, inner, *, max_bytes: int):
        self._inner = inner
        self._max_bytes = max_bytes
        self.total_read = 0

    def read(self, size: int = -1) -> bytes:
        if size is None or size < 0 or size > 65536:
            chunks: list[bytes] = []
            remaining = None if (size is None or size < 0) else size
            while remaining is None or remaining > 0:
                step = 65536 if remaining is None else min(65536, remaining)
                piece = self._inner.read(step)
                if not piece:
                    break
                self.total_read += len(piece)
                if self.total_read > self._max_bytes:
                    raise GatewayError('ATTACHMENT_SIZE_LIMIT', '初场附件解压后容量超出网关安全上限。', 422)
                chunks.append(piece)
                if remaining is not None:
                    remaining -= len(piece)
            return b''.join(chunks)
        chunk = self._inner.read(size)
        self.total_read += len(chunk)
        if self.total_read > self._max_bytes:
            raise GatewayError('ATTACHMENT_SIZE_LIMIT', '初场附件解压后容量超出网关安全上限。', 422)
        return chunk


def _validate_attachment_declarations(declared: list, supplied_b64: dict[str, str]) -> dict[str, dict]:
    if not isinstance(declared, list):
        raise GatewayError('INVALID_ATTACHMENTS', '初场附件声明格式无效。', 422)
    expected_map: dict[str, dict] = {}
    for item in declared:
        if not isinstance(item, dict):
            raise GatewayError('INVALID_ATTACHMENTS', '初场附件记录格式无效。', 422)
        name = str(item.get('name') or '')
        match = PRELOAD_NAME_RE.fullmatch(name)
        if not match or match.group(1) != item.get('sha256'):
            raise GatewayError('UNSAFE_ATTACHMENT_NAME', '网关仅接受内容寻址初场数据包附件。', 422)
        size = item.get('size')
        if type(size) is not int or not 0 < size <= MAX_PRELOAD_BYTES:
            raise GatewayError('ATTACHMENT_SIZE_LIMIT', '初场附件大小超出允许范围。', 422)
        if name in expected_map:
            raise GatewayError('DUPLICATE_ATTACHMENT', f'初场附件 {name} 重复声明。', 422)
        expected_map[name] = item
    if set(supplied_b64.keys()) != set(expected_map.keys()):
        raise GatewayError('ATTACHMENTS_MISMATCH', '上传的初场附件列表与计划声明不一致。', 422)
    return expected_map


def _verify_attachments(declared: list, supplied_b64: dict[str, str], expected_map: dict[str, dict] | None = None) -> dict[str, bytes]:
    checked_map = expected_map if expected_map is not None else _validate_attachment_declarations(declared, supplied_b64)
    decoded: dict[str, bytes] = {}
    cumulative_expanded = 0
    for name, spec in checked_map.items():
        try:
            raw = base64.b64decode(supplied_b64[name], validate=True)
        except (binascii.Error, ValueError) as exc:
            raise GatewayError('INVALID_ATTACHMENT_ENCODING', f'初场附件 {name} Base64 编码无效。', 422) from exc
        if len(raw) != spec['size'] or sha256(raw).hexdigest() != spec['sha256']:
            raise GatewayError('ATTACHMENT_DIGEST_MISMATCH', f'初场附件 {name} 摘要校验不通过。', 409)
        remaining_budget = max(0, MAX_PRELOAD_TOTAL_EXPANDED_BYTES - cumulative_expanded) + MAX_PRELOAD_STREAM_SLACK_BYTES
        seen_names: set[str] = set()
        member_count = 0
        try:
            with gzip.GzipFile(fileobj=io.BytesIO(raw), mode='rb') as gz_raw:
                bounded = _BoundedDecompressStream(gz_raw, max_bytes=remaining_budget)
                with tarfile.open(fileobj=bounded, mode='r|') as archive:
                    for member in archive:
                        member_count += 1
                        if member_count > 3:
                            raise GatewayError('UNSAFE_ATTACHMENT_CONTENT', '初场附件成员数超过 3 个允许快照文件上限。', 422)
                        if not member.isfile():
                            raise GatewayError('UNSAFE_ATTACHMENT_CONTENT', '初场附件不得包含目录、符号链接或特殊文件。', 422)
                        if member.name not in ALLOWED_PRELOAD_MEMBERS or member.name in seen_names:
                            raise GatewayError('UNSAFE_ATTACHMENT_CONTENT', '初场附件仅允许包含 JSON 数据快照，拒绝可执行代码。', 422)
                        if member.size < 0 or member.size > MAX_PRELOAD_MEMBER_EXPANDED_BYTES:
                            raise GatewayError('ATTACHMENT_SIZE_LIMIT', '初场附件单成员展开大小超出允许上限。', 422)
                        cumulative_expanded += member.size
                        if cumulative_expanded > MAX_PRELOAD_TOTAL_EXPANDED_BYTES:
                            raise GatewayError('ATTACHMENT_SIZE_LIMIT', '初场附件累计展开大小超出允许上限。', 422)
                        seen_names.add(member.name)
                        extracted = archive.extractfile(member)
                        if extracted is None:
                            raise GatewayError('UNSAFE_ATTACHMENT_CONTENT', '初场附件成员内容无法读取。', 422)
                        while extracted.read(65536):
                            pass
                while tail := bounded.read(65536):
                    if any(b != 0 for b in tail):
                        raise GatewayError('UNSAFE_ATTACHMENT_CONTENT', '初场附件尾部包含未声明的数据块。', 422)
        except GatewayError:
            raise
        except (tarfile.TarError, gzip.BadGzipFile, EOFError, OSError) as exc:
            raise GatewayError('INVALID_ATTACHMENT_ARCHIVE', f'初场附件 {name} 压缩包损坏。', 422) from exc
        if member_count != 3 or seen_names != ALLOWED_PRELOAD_MEMBERS:
            raise GatewayError('UNSAFE_ATTACHMENT_CONTENT', '初场附件仅允许包含 JSON 数据快照，拒绝可执行代码。', 422)
        decoded[name] = raw
    return decoded


def _compute_expected_runtime_sha256(plugin, repository: Path = ROOT) -> str:
    repository = repository.resolve()
    paths = list((repository / 'backend').rglob('*.py'))
    paths.extend((repository / 'cablesim_sdk').rglob('*.py'))
    paths += [plugin.directory / 'plugin.json', *(plugin.directory / f.path for f in plugin.manifest.files)]
    dependencies = plugin.directory / 'src/host-dependencies.json'
    if dependencies.is_file():
        paths.extend(repository / item['path'] for item in read(dependencies))
    records = {}
    for path in sorted(set(paths)):
        relative = path.relative_to(repository)
        if path.is_symlink() or not path.resolve().is_relative_to(repository):
            raise ValueError('Unsafe runtime source path')
        records[relative.as_posix()] = sha256(path.read_bytes()).hexdigest()
    return digest({'schema_version': 'cablesim.batch-runtime/1', 'files': records})


def _validate_case_id_list(raw_ids: list, *, code: str, label: str) -> list[str]:
    validated: list[str] = []
    for cid in raw_ids:
        if not isinstance(cid, str) or not CASE_ID_RE.fullmatch(cid):
            raise GatewayError(code, f'{label}编号仅允许 1–80 位字母、数字、下划线或连字符。', 422)
        validated.append(cid)
    if len(set(validated)) != len(validated):
        raise GatewayError(code, f'{label}编号必须唯一，不得重复。', 422)
    return validated


def validate_trusted_plan(body: GatewayHpcSubmitRequest, *, precheck_fn=None) -> dict:
    """Validate plan schema, plugin seal, runtime digest, case IDs and payloads before any reservation or disk write."""
    plan = body.plan
    schema = plan.get('schema_version')
    if schema not in ('cablesim.remote-run-plan/1', 'cablesim.dataset-plan/1'):
        raise GatewayError('UNSUPPORTED_PLAN_SCHEMA', '网关仅接受正式研究与批量数据集计算计划，拒绝上传测试脚本或代码。', 422)
    try:
        plan_id = str(UUID(str(plan['id'])))
    except (KeyError, ValueError, TypeError) as exc:
        raise GatewayError('INVALID_PLAN_ID', '计算计划缺少有效 UUID。', 422) from exc
    if digest(plan) != body.plan_sha256:
        raise GatewayError('PLAN_DIGEST_MISMATCH', '计算计划摘要校验不通过。', 409)

    if schema == 'cablesim.remote-run-plan/1':
        plugin_id = str(plan.get('plugin_id') or '')
    else:
        plugin_id = str((plan.get('method') or {}).get('plugin_id') or '')
    try:
        plugin = Registry(ROOT / 'plugins', plugin_id=plugin_id).get(plugin_id)
        plugin.verify()
    except PluginHostError as exc:
        raise GatewayError(exc.code, exc.message, exc.status) from exc

    trusted_manifest = plugin.manifest.model_dump(mode='json', by_alias=True)
    trusted_release_digest = fingerprint(trusted_manifest)
    if schema == 'cablesim.remote-run-plan/1':
        if plan.get('plugin_manifest') != trusted_manifest:
            raise GatewayError('RELEASE_MISMATCH', '桌面端插件版本或封签与企业云网关不一致，请升级客户端。', 409)
    else:
        method = plan.get('method') or {}
        if method.get('version') != plugin.manifest.version or method.get('release_digest') != trusted_release_digest:
            raise GatewayError('RELEASE_MISMATCH', '桌面端批量插件发行与企业云网关不一致，请升级客户端。', 409)

    expected_attachments: dict[str, dict] | None = None
    if schema == 'cablesim.remote-run-plan/1':
        cases = plan.get('cases')
        if not isinstance(cases, list) or not 1 <= len(cases) <= 100 or any(not isinstance(c, dict) for c in cases):
            raise GatewayError('INVALID_PLAN_CASES', '研究计算计划必须包含 1–100 个有效的工况对象。', 422)
        case_ids = _validate_case_id_list([c.get('case_id') for c in cases], code='UNSAFE_CASE_ID', label='研究工况')
        case_array = plan.get('case_array', False)
        if type(case_array) is not bool:
            raise GatewayError('INVALID_CASE_ARRAY', '研究计划 case_array 标志必须为布尔值。', 422)
        samples = plan.get('samples')
        if not isinstance(samples, list) or not samples or any(not isinstance(s, dict) for s in samples):
            raise GatewayError('INVALID_PLAN_SAMPLES', '研究计算计划缺少有效的 samples 列表。', 422)
        sample_ids = _validate_case_id_list([s.get('case_id') for s in samples], code='UNSAFE_CASE_ID', label='研究任务样本')
        if case_array:
            if sample_ids != case_ids:
                raise GatewayError('CASES_SAMPLES_MISMATCH', '数组研究计划的 samples 必须与 cases 工况编号一一对应。', 422)
        else:
            if len(sample_ids) != 1:
                raise GatewayError('CASES_SAMPLES_MISMATCH', '单作业研究计划的 samples 必须为唯一执行单元。', 422)
        if body.inputs:
            raise GatewayError('UNEXPECTED_DATASET_INPUTS', '研究计划不接受批量 inputs 字段。', 422)
        expected_attachments = _validate_attachment_declarations(plan.get('attachments') or [], body.attachments_b64)
    else:
        samples = plan.get('samples')
        if not isinstance(samples, list) or not 1 <= len(samples) <= 100_000 or any(not isinstance(s, dict) for s in samples):
            raise GatewayError('INVALID_PLAN_SAMPLES', '批量计算计划必须包含有效的样本声明列表。', 422)
        sample_ids = _validate_case_id_list([s.get('case_id') for s in samples], code='UNSAFE_SAMPLE_ID', label='批量样本')
        for key in body.inputs:
            if not isinstance(key, str) or not CASE_ID_RE.fullmatch(key):
                raise GatewayError('UNSAFE_SAMPLE_ID', '非法样本编号。', 422)
        if set(body.inputs.keys()) != set(sample_ids):
            raise GatewayError('DATASET_INPUTS_MISMATCH', '批量样本文件列表与计算计划声明不一致。', 422)
        if precheck_fn is not None:
            precheck_fn(plan_id)
        for descriptor in samples:
            cid = descriptor['case_id']
            payload = body.inputs[cid]
            if not isinstance(payload, dict) or not isinstance(payload.get('case'), dict):
                raise GatewayError('INVALID_SAMPLE_PAYLOAD', f'样本 {cid} 缺少有效的 case 输入对象。', 422)
            if payload['case'].get('case_id') != cid:
                raise GatewayError('SAMPLE_CASE_ID_MISMATCH', f'样本 {cid} 内部 case_id 与计划声明不一致。', 422)
            if 'sample_sha256' in descriptor and digest(payload) != descriptor['sample_sha256']:
                raise GatewayError('SAMPLE_DIGEST_MISMATCH', f'样本 {cid} 内容摘要与计划封签不一致。', 409)
        if body.attachments_b64:
            raise GatewayError('UNEXPECTED_ATTACHMENTS', '批量数据集计划不接受初场附件字段。', 422)

    if schema == 'cablesim.remote-run-plan/1' and precheck_fn is not None:
        precheck_fn(plan_id)

    decoded_attachments: dict[str, bytes] = {}
    if schema == 'cablesim.remote-run-plan/1':
        decoded_attachments = _verify_attachments(
            plan.get('attachments') or [],
            body.attachments_b64,
            expected_attachments,
        )

    expected_runtime_sha = _compute_expected_runtime_sha256(plugin, ROOT)
    if plan.get('runtime_sha256') != expected_runtime_sha:
        raise GatewayError(
            'RUNTIME_RELEASE_MISMATCH',
            '桌面端运行时封签与企业云网关官方源码版本不一致，请更新桌面端版本。',
            409,
        )

    return {
        'plan_id': plan_id,
        'plugin_id': plugin_id,
        'schema': schema,
        'decoded_attachments': decoded_attachments,
        'expected_runtime_sha': expected_runtime_sha,
    }


def stage_trusted_job(
    user_jobs_root: Path,
    body: GatewayHpcSubmitRequest,
    validated: dict | None = None,
    *,
    owner_username: str | None = None,
) -> tuple[Path, dict]:
    checked = validated or validate_trusted_plan(body)
    plan = body.plan
    plan_id = checked['plan_id']
    plugin_id = checked['plugin_id']
    schema = checked['schema']

    user_jobs_root.mkdir(parents=True, exist_ok=True)
    directory = (user_jobs_root / plan_id).resolve()
    if directory.parent != user_jobs_root.resolve():
        raise GatewayError('INVALID_PLAN_ID', '计算计划目录路径不合法。', 422)

    with locked(user_jobs_root / 'locks' / (plan_id + '.lock'), blocking=True):
        existing_plan = directory / 'plan.json'
        if existing_plan.is_file():
            integrity = read(directory / 'integrity.json')
            if integrity.get('plan_sha256') != body.plan_sha256:
                raise GatewayError('PLAN_ID_CONFLICT', '相同计划编号对应不同计算内容，已拒绝覆盖。', 409)
            if owner_username and integrity.get('owner') and integrity.get('owner') != owner_username:
                raise GatewayError('PLAN_OWNER_CONFLICT', '该计算计划目录已归属其他企业账号。', 403)
            return directory, plan

        with TemporaryDirectory(prefix='gateway-stage-', dir=user_jobs_root) as scratch:
            candidate = Path(scratch)
            runtime_sha, _ = freeze_runtime(candidate, plugin_id, ROOT)
            if plan.get('runtime_sha256') != runtime_sha:
                raise GatewayError(
                    'RUNTIME_RELEASE_MISMATCH',
                    '桌面端运行时封签与企业云网关官方源码版本不一致，请更新桌面端版本。',
                    409,
                )
            if schema == 'cablesim.dataset-plan/1':
                inputs_dir = (candidate / 'inputs').resolve()
                inputs_dir.mkdir(parents=True, exist_ok=True)
                for case_id, payload in body.inputs.items():
                    target = (inputs_dir / f'{case_id}.json').resolve()
                    if target.parent != inputs_dir:
                        raise GatewayError('UNSAFE_SAMPLE_ID', '非法样本编号。', 422)
                    atomic(target, payload)
            else:
                decoded = checked['decoded_attachments']
                if decoded:
                    inputs_dir = (candidate / 'inputs').resolve()
                    inputs_dir.mkdir(parents=True, exist_ok=True)
                    for name, raw in decoded.items():
                        target = (inputs_dir / name).resolve()
                        if target.parent != inputs_dir:
                            raise GatewayError('UNSAFE_ATTACHMENT_NAME', '非法初场附件名称。', 422)
                        target.write_bytes(raw)

            atomic(candidate / 'plan.json', plan)
            integrity_record = {'plan_sha256': body.plan_sha256}
            if owner_username:
                integrity_record['owner'] = owner_username
            atomic(candidate / 'integrity.json', integrity_record)
            for attempt in range(6):
                try:
                    candidate.rename(directory)
                    break
                except PermissionError:
                    if os.name != 'nt' or attempt == 5 or directory.exists():
                        raise
                    time.sleep(0.2)
    return directory, plan


def _cleanup_unsubmitted_plan_dir_locked(
    user_jobs_root: Path,
    plan_id: str,
    submission_token: str,
    *,
    remove_whole_plan: bool,
) -> None:
    """Cleanup unsubmitted staging artifacts while caller ALREADY holds plan_id.lock."""
    if not user_jobs_root.exists():
        return
    directory = (user_jobs_root / plan_id).resolve()
    if directory.parent != user_jobs_root.resolve() or not directory.exists():
        return
    if remove_whole_plan:
        for sub_record in (directory / 'submissions').glob('*/submission.json'):
            try:
                if read(sub_record).get('job_id'):
                    return
            except (OSError, ValueError):
                return
        shutil.rmtree(directory, ignore_errors=True)
    else:
        sub_dir = (directory / 'submissions' / submission_token).resolve()
        if sub_dir.parent == (directory / 'submissions').resolve() and sub_dir.exists():
            saved_sub = sub_dir / 'submission.json'
            if not saved_sub.is_file():
                shutil.rmtree(sub_dir, ignore_errors=True)


def staged_submission_matches(directory: Path, allocation: dict) -> bool:
    token = allocation['token']
    folder = directory / 'submissions' / token
    for path in (folder / 'accounting.json', folder / 'submission.json', directory / 'execution.json', folder / 'request.json'):
        try:
            receipt = read(path)
        except (OSError, ValueError):
            continue
        if (
            isinstance(receipt, dict)
            and receipt.get('token') == token
            and (not allocation.get('job_id') or str(receipt.get('job_id')) == str(allocation['job_id']))
        ):
            return True
    return False


def migrate_legacy_hpc_directories(store: GatewayStore, staging_root: Path) -> None:
    """Migrate single-owner legacy jobs/<plan_id> directories to jobs/accounts/<owner>/<plan_id> and quarantine conflicts."""
    if not staging_root.is_dir():
        return
    resolved_staging = staging_root.resolve()

    for conflict in store.list_hpc_plan_conflicts():
        plan_id = str(conflict['plan_id'])
        try:
            if str(UUID(plan_id)) != plan_id:
                continue
        except ValueError:
            continue
        legacy_dir = (resolved_staging / plan_id).resolve()
        if legacy_dir.parent == resolved_staging and (legacy_dir / 'plan.json').is_file():
            quarantine_base = (resolved_staging / 'quarantine-conflicts').resolve()
            quarantine_base.mkdir(parents=True, exist_ok=True)
            quarantine_target = (quarantine_base / plan_id).resolve()
            if quarantine_target.parent == quarantine_base and not quarantine_target.exists():
                shutil.move(str(legacy_dir), str(quarantine_target))

    plans = defaultdict(list)
    for allocation in store.list_hpc_allocations_for_migration():
        plans[allocation['plan_id'], allocation['username']].append(allocation)

    for (plan_id, owner), allocations in plans.items():
        try:
            if str(UUID(plan_id)) != plan_id or not USERNAME_PATTERN.fullmatch(owner):
                continue
            if any(str(UUID(row['token'])) != row['token'] for row in allocations):
                continue
        except ValueError:
            continue
        user_root = account_jobs_root(staging_root, owner)
        target_dir = (user_root / plan_id).resolve()
        legacy_dir = (resolved_staging / plan_id).resolve()

        if legacy_dir.parent != resolved_staging or target_dir.parent != user_root.resolve():
            continue
        if not any((directory / 'plan.json').is_file() for directory in (legacy_dir, target_dir)):
            continue
        with locked(user_root / 'locks' / (plan_id + '.lock'), blocking=True):
            evidence = {}
            for directory, scope in ((legacy_dir, 'legacy_root'), (target_dir, allocations[0]['remote_scope'])):
                integrity_file = directory / 'integrity.json'
                try:
                    plan = read(directory / 'plan.json')
                    integrity = read(integrity_file) if integrity_file.is_file() else {}
                    plan_sha = digest(plan)
                except (OSError, ValueError):
                    continue
                if (
                    plan.get('id') != plan_id
                    or integrity.get('owner') not in (None, owner)
                    or any(known and known != plan_sha for known in (allocations[0]['plan_sha256'], integrity.get('plan_sha256')))
                ):
                    continue
                try:
                    remote_root = str(read(directory / 'remote-stage.json').get('root') or '')
                except (OSError, ValueError):
                    remote_root = ''
                if remote_root.endswith(f'/accounts/{owner}/jobs/{plan_id}'):
                    scope = 'account'
                elif remote_root.endswith('/' + plan_id):
                    scope = 'legacy_root'
                evidence[directory] = (scope, plan_sha, integrity)

            if not evidence:
                continue
            scopes = {}
            for allocation in allocations:
                matching = [directory for directory in evidence if staged_submission_matches(directory, allocation)]
                if len(matching) == 1:
                    scopes[allocation['token']] = evidence[matching[0]][0]
                elif len(evidence) == 1:
                    scopes[allocation['token']] = next(iter(evidence.values()))[0]

            if legacy_dir in evidence and not target_dir.exists():
                shutil.move(str(legacy_dir), str(target_dir))
                evidence[target_dir] = evidence.pop(legacy_dir)
            directory = target_dir if target_dir in evidence else legacy_dir
            scope, plan_sha, integrity = evidence[directory]
            for directory, (_, sha, integrity) in evidence.items():
                if integrity.get('owner') != owner or integrity.get('plan_sha256') != sha:
                    atomic(directory / 'integrity.json', {**integrity, 'owner': owner, 'plan_sha256': sha})
            store.update_hpc_plan_metadata(
                plan_id, owner, plan_sha256=plan_sha, remote_scope=scope, submission_scopes=scopes,
            )


def _prepare_ai_request(body: dict, ai: dict, *, ocr: bool) -> tuple[str, dict, int, bool]:
    if ocr:
        doc = body.get('document')
        if not isinstance(doc, dict):
            raise GatewayError('INVALID_OCR_DOCUMENT', 'OCR 请求缺少有效的 document 对象。', 422)
        pages = body.get('pages')
        doc_type = str(doc.get('type') or '')
        img_url = str(doc.get('image_url') or '')
        is_single_raster = (
            doc_type == 'image_url'
            and bool(img_url)
            and not img_url.lower().startswith('data:application/pdf')
            and not img_url.lower().split('?', 1)[0].endswith('.pdf')
        )
        if pages is not None:
            if not isinstance(pages, list) or not pages:
                raise GatewayError('INVALID_OCR_PAGES', 'OCR 页码列表须为非空整数数组。', 422)
            if len(pages) > MAX_OCR_PAGES:
                raise GatewayError('OCR_PAGE_LIMIT_EXCEEDED', f'单次 OCR 请求最多允许 {MAX_OCR_PAGES} 页。', 422)
            if any(type(p) is not int or not 0 <= p < 5000 for p in pages) or len(set(pages)) != len(pages):
                raise GatewayError('INVALID_OCR_PAGES', 'OCR 页码列表须为不重复的非负整数。', 422)
            if is_single_raster and pages != [0]:
                raise GatewayError('INVALID_OCR_PAGES', '单幅图像 OCR 页码仅允许为 [0]。', 422)
            effective_pages = [0] if is_single_raster else list(pages)
            reserved_units = len(effective_pages)
        elif is_single_raster:
            effective_pages = [0]
            reserved_units = 1
        else:
            raise GatewayError(
                'OCR_PAGES_REQUIRED',
                f'多页文档 OCR 请求须显式指定受限的 pages 页码列表（单次最多 {MAX_OCR_PAGES} 页）。',
                422,
            )
        forwarded = {**body, 'model': ai['ocr_model'], 'pages': effective_pages}
        return 'ocr', forwarded, reserved_units, False

    wants_stream = bool(body.get('stream') is True)
    operation = 'agent' if wants_stream else 'extraction'
    forwarded = {**body, 'model': ai['provider_model']}
    return operation, forwarded, 1, wants_stream


def _parse_strict_nonneg_int(container: dict, field_name: str) -> int:
    raw_val = container.get(field_name)
    if raw_val is None:
        return 0
    if not valid_usage_integer(raw_val):
        raise GatewayError('UPSTREAM_INVALID_USAGE', f'上游返回的用量字段 {field_name} 格式无效。', 502)
    return raw_val


def _extract_sse_usage(lines: list[str]) -> tuple[int, int, bool]:
    prompt_tokens = 0
    completion_tokens = 0
    valid = True
    for line in lines:
        stripped = line.strip()
        if not stripped.startswith('data:'):
            continue
        raw = stripped[5:].strip()
        if not raw or raw == '[DONE]':
            continue
        try:
            item = json.loads(raw)
        except ValueError:
            valid = False
            continue
        if not isinstance(item, dict) or 'usage' not in item or item['usage'] is None:
            continue
        usage = item['usage']
        if not isinstance(usage, dict):
            valid = False
            continue
        for key in ('prompt_tokens', 'completion_tokens'):
            if key in usage and usage[key] is not None:
                if not valid_usage_integer(usage[key]):
                    valid = False
                elif key == 'prompt_tokens':
                    prompt_tokens = usage[key]
                else:
                    completion_tokens = usage[key]
    return prompt_tokens, completion_tokens, valid


def create_gateway_app(
    db_path: str | Path | None = None,
    *,
    hpc_profile: str | Path | None = None,
    jobs_root: str | Path | None = None,
    slurm_factory=None,
    ai_transport=None,
) -> FastAPI:
    fallback_root = Path(db_path).resolve().parent if db_path is not None else ROOT / '.data/gateway'
    gateway_root = Path(os.environ.get('CABLESIM_GATEWAY_DIR', str(fallback_root)))
    store = GatewayStore(db_path or os.environ.get('CABLESIM_GATEWAY_DB', str(gateway_root / 'gateway.sqlite')))
    profile_path = Path(hpc_profile or os.environ.get('CABLESIM_GATEWAY_HPC_PROFILE', str(gateway_root / 'hpc-config.json')))
    staging_root = Path(jobs_root or os.environ.get('CABLESIM_GATEWAY_JOBS_DIR', str(gateway_root / 'jobs')))
    ledger_path = gateway_root / 'slurm-budget.sqlite'
    upstream = UpstreamManager(gateway_root, profile_path)
    migrate_legacy_hpc_directories(store, staging_root)
    auth_limiter = LoginRateLimiter(
        code='AUTH_RATE_LIMITED',
        message='企业账号密码尝试次数过多，请 5 分钟后再试。',
    )
    token_locks = tuple(threading.Lock() for _ in range(256))

    @contextmanager
    def try_submission_token_lock(submission_token: str):
        mem_lock = token_locks[UUID(submission_token).int % len(token_locks)]
        if not mem_lock.acquire(blocking=False):
            yield False
            return
        try:
            lock_file = staging_root / 'locks' / f'token-{submission_token}.lock'
            with ExitStack() as locks:
                try:
                    locks.enter_context(locked(lock_file, blocking=False))
                except BlockingIOError:
                    yield False
                else:
                    yield True
        finally:
            mem_lock.release()

    def current_hpc_profile() -> dict | None:
        return read(profile_path) if profile_path.is_file() else None

    def build_slurm(username: str, profile: dict | None, *, remote_scope: str = 'account'):
        if not profile:
            raise GatewayError('GATEWAY_HPC_UNCONFIGURED', '网关尚未配置超算 SSH 连接档案，请在 /admin 后台配置。', 503)
        if not USERNAME_PATTERN.fullmatch(username):
            raise GatewayError('INVALID_USERNAME', '企业账号标识不合法。', 422)
        base_remote = str(profile['remote_root']).rstrip('/')
        if remote_scope == 'legacy_root':
            scoped_remote = base_remote
        else:
            scoped_remote = f'{base_remote}/accounts/{username}/jobs'
        scoped_profile = {**profile, 'remote_root': scoped_remote}
        if slurm_factory is not None:
            return slurm_factory(scoped_profile, ledger_path), scoped_profile
        return SlurmBackend(scoped_profile, BudgetLedger(ledger_path)), scoped_profile

    def resolve_owned_plan_directory(username: str, plan_uuid: str, sub_uuid: str) -> tuple[Path, dict]:
        alloc = store.assert_hpc_owner(username, plan_uuid, sub_uuid)
        directory = account_jobs_root(staging_root, username) / plan_uuid
        if not (directory / 'plan.json').is_file():
            migrate_legacy_hpc_directories(store, staging_root)
            alloc = store.assert_hpc_owner(username, plan_uuid, sub_uuid)
        shared_directory = False
        if alloc['remote_scope'] == 'legacy_root':
            legacy = (staging_root / plan_uuid).resolve()
            if legacy.parent == staging_root.resolve() and staged_submission_matches(legacy, alloc):
                directory = legacy
                shared_directory = True
        if not (directory / 'plan.json').is_file():
            raise GatewayError('HPC_JOB_MISSING', '网关未找到已冻结的计算目录。', 404)
        integrity_path = directory / 'integrity.json'
        if shared_directory and not integrity_path.is_file():
            raise GatewayError('HPC_JOB_MISSING', '网关未找到已冻结的计算目录。', 404)
        if integrity_path.is_file():
            integrity = read(integrity_path)
            if (
                integrity.get('owner') not in (None, username)
                or shared_directory and (
                    integrity.get('owner') != username or integrity.get('plan_sha256') != alloc['plan_sha256']
                )
            ):
                raise GatewayError('HPC_SUBMISSION_NOT_FOUND', '未找到该账号对应的超算作业记录。', 404)
        return directory, alloc

    def gateway_capabilities() -> dict:
        profile = current_hpc_profile() or {}
        ai = upstream.resolve_ai()
        return {
            'hpc_available': bool(profile_path.is_file()),
            'hpc_cluster': profile.get('cluster_name', '国家超算互联网 · 东方超算云'),
            'hpc_partition': profile.get('partition', 'dg83'),
            'remote_plugins': profile.get('remote_plugins', ['cablesim.simulation']),
            'remote_capabilities': profile.get('remote_capabilities', {}),
            'slurm_limits': {
                'maximum_array_tasks': int(profile.get('maximum_array_tasks', 1000)),
                'maximum_pending_tasks': int(profile.get('maximum_pending_tasks', 8)),
                'accounting_cpus_per_task': int(profile.get('accounting_cpus_per_task', 1)),
                'max_memory_per_cpu_mb': int(profile.get('max_memory_per_cpu_mb', 6500)),
            },
            'ai_available': ai['available'],
            'ai_provider_name': ai['provider_name'],
            'ocr_available': ai['ocr_available'],
            'provider_model': ai['provider_model'] if ai['available'] else None,
            'ocr_model': ai['ocr_model'] if ai['ocr_available'] else None,
        }

    app = FastAPI(title='CableSimPro · Enterprise Cloud Gateway', version=__version__)
    app.state.store = store
    app.state.upstream = upstream
    app.include_router(make_admin_router(store, gateway_capabilities, upstream, ai_transport=ai_transport))
    app.add_middleware(GatewayBoundaryMiddleware)

    @app.exception_handler(GatewayError)
    async def gateway_error_handler(request: Request, exc: GatewayError):
        payload: dict = {'detail': {'code': exc.code, 'message': exc.message}}
        if request.url.path.startswith('/api/gateway/v1/ai/'):
            payload['error'] = {'code': exc.code, 'message': exc.message, 'type': 'gateway_error'}
        return JSONResponse(payload, status_code=exc.status)

    @app.get('/api/gateway/v1/health')
    def health():
        caps = gateway_capabilities()
        return {
            'status': 'ok',
            'service': 'CableSimPro · 企业云网关',
            'version': __version__,
            'hpc_available': caps['hpc_available'],
            'ai_available': caps['ai_available'],
            'ocr_available': caps['ocr_available'],
        }

    @app.post('/api/gateway/v1/auth/login')
    def login(body: LoginRequest, request: Request):
        ip = verified_client_ip(request)
        user_key = f'{ip}:{body.username.strip().lower()}'
        auth_limiter.check(ip)
        auth_limiter.check(user_key)
        session_hours = int(os.environ.get('CABLESIM_GATEWAY_SESSION_HOURS', '168'))
        try:
            session = store.authenticate(body.username, body.password, session_hours=session_hours)
        except GatewayError as exc:
            if exc.code == 'AUTH_INVALID':
                auth_limiter.record_failure(ip)
                auth_limiter.record_failure(user_key)
            raise
        auth_limiter.clear(user_key)
        return {**session, 'capabilities': gateway_capabilities()}

    @app.get('/api/gateway/v1/auth/me')
    def me(token: str = Depends(extract_bearer)):
        account = store.verify_token(token)
        return {'account': account, 'capabilities': gateway_capabilities()}

    @app.post('/api/gateway/v1/auth/logout')
    def logout(token: str = Depends(extract_bearer)):
        store.revoke_token(token)
        return {'status': 'signed_out'}

    async def proxy_ai(request: Request, token: str, *, ocr: bool):
        account = await anyio.to_thread.run_sync(store.verify_token, token)
        ai = await anyio.to_thread.run_sync(upstream.resolve_ai)
        if ocr and ai.get('ocr_key_rebind_required'):
            raise GatewayError(
                'GATEWAY_OCR_KEY_REBIND_REQUIRED',
                '旧版上游 OCR 密钥缺少可信域名来源，通道已暂停，请由管理员重新录入或确认绑定。',
                503,
            )
        if not ocr and ai.get('key_rebind_required'):
            raise GatewayError(
                'GATEWAY_AI_KEY_REBIND_REQUIRED',
                '旧版上游大模型密钥缺少可信域名来源，通道已暂停，请由管理员重新录入或确认绑定。',
                503,
            )
        if ocr and not ai['ocr_available']:
            raise GatewayError('GATEWAY_OCR_UNCONFIGURED', '企业云网关尚未配置云端文档识别密钥。', 503)
        if not ocr and not ai['available']:
            raise GatewayError('GATEWAY_AI_UNCONFIGURED', '企业云网关尚未配置云端大模型密钥。', 503)

        target_url = ai['ocr_endpoint'] if ocr else ai['endpoint']
        upstream_key = ai['ocr_key'] if ocr else ai['key']
        expected_origin = ai.get('ocr_key_origin') if ocr else ai.get('key_origin')
        if not target_url or not upstream_key or expected_origin != url_origin(target_url):
            raise GatewayError(
                'GATEWAY_OCR_UNCONFIGURED' if ocr else 'GATEWAY_AI_UNCONFIGURED',
                '上游密钥与当前服务地址不匹配，请由管理员重新配置密钥。',
                503,
            )

        try:
            body = await request.json()
        except ValueError as exc:
            raise GatewayError('INVALID_JSON', '请求不是有效 JSON。', 422) from exc
        if not isinstance(body, dict):
            raise GatewayError('INVALID_JSON', '请求体须为 JSON 对象。', 422)

        operation, forwarded_body, reserved_units, wants_stream = _prepare_ai_request(body, ai, ocr=ocr)
        request_sha256 = digest({'operation': operation, 'body': forwarded_body})
        idempotency = (request.headers.get('Idempotency-Key') or '').strip()[:128]

        validate_upstream_url(target_url, resolve_dns=False, resolve_localhost=False)

        reservation = await anyio.to_thread.run_sync(
            partial(
                store.reserve_ai,
                account['username'],
                idempotency,
                operation=operation,
                request_sha256=request_sha256,
                units=reserved_units,
            )
        )
        if reservation['replayed']:
            response = JSONResponse(reservation['response'])
            response.headers['X-CableSim-Provider-Seconds'] = str(reservation['telemetry'].get('elapsed_seconds', 0.0))
            response.headers['X-CableSim-Idempotent-Replay'] = 'true'
            return response

        usage_id = str(reservation['usage_id'])
        started = monotonic()
        headers = {'Authorization': 'Bearer ' + upstream_key}
        if idempotency:
            derived_idem = sha256(f"{account['username']}:{operation}:{idempotency}".encode('utf-8')).hexdigest()
            headers['Idempotency-Key'] = f'csp-{derived_idem[:48]}'

        async def release_unconsumed() -> None:
            with anyio.CancelScope(shield=True):
                await anyio.to_thread.run_sync(store.release_ai, usage_id)

        async def retain_for_reconcile(
            *,
            units: int | None = None,
            prompt_tokens: int = 0,
            completion_tokens: int = 0,
            reason_code: str = 'UPSTREAM_USAGE_UNKNOWN',
            telemetry: dict | None = None,
        ) -> None:
            with anyio.CancelScope(shield=True):
                await anyio.to_thread.run_sync(
                    partial(
                        store.mark_ai_reconcile,
                        usage_id,
                        units=units,
                        prompt_tokens=prompt_tokens,
                        completion_tokens=completion_tokens,
                        reason_code=reason_code,
                        telemetry=telemetry,
                    )
                )

        timeout = httpx.Timeout(180 if wants_stream else 120, connect=15)
        client = build_async_upstream_client(timeout=timeout, transport=ai_transport, target_url=target_url)
        upstream_resp = None
        try:
            req = client.build_request('POST', target_url, headers=headers, json=forwarded_body)
            upstream_resp = await client.send(req, stream=True)
            if upstream_resp.is_redirect:
                raise GatewayError('UPSTREAM_REDIRECT_REJECTED', '上游大模型服务发生重定向，已拒绝。', 502)
            if upstream_resp.status_code >= 400:
                raise GatewayError('UPSTREAM_HTTP_ERROR', f'上游大模型服务返回 HTTP {upstream_resp.status_code}。', 502)
        except GatewayError as exc:
            status = upstream_resp.status_code if upstream_resp is not None else None
            if upstream_resp is not None:
                await upstream_resp.aclose()
            await client.aclose()
            if status in (None, 400, 401, 403, 404, 405, 413, 415, 422, 429):
                await release_unconsumed()
            else:
                await retain_for_reconcile(
                    reason_code=exc.code,
                    telemetry={'upstream_status': status,
                               'elapsed_seconds': round(monotonic() - started, 4)},
                )
            raise
        except (
            httpx.ConnectError,
            httpx.ConnectTimeout,
            httpx.PoolTimeout,
            httpx.UnsupportedProtocol,
            httpx.InvalidURL,
        ) as exc:
            if upstream_resp is not None:
                await upstream_resp.aclose()
            await client.aclose()
            await release_unconsumed()
            if isinstance(exc, httpx.TimeoutException):
                raise GatewayError('UPSTREAM_TIMEOUT', '连接上游大模型服务超时。', 504) from exc
            raise GatewayError('UPSTREAM_DISCONNECTED', '网关无法连接上游大模型服务。', 503) from exc
        except httpx.TimeoutException as exc:
            if upstream_resp is not None:
                await upstream_resp.aclose()
            await client.aclose()
            await retain_for_reconcile(
                reason_code='UPSTREAM_TIMEOUT',
                telemetry={'elapsed_seconds': round(monotonic() - started, 4)},
            )
            raise GatewayError('UPSTREAM_TIMEOUT', '上游大模型服务响应超时，记录已保留待对账。', 504) from exc
        except httpx.RequestError as exc:
            if upstream_resp is not None:
                await upstream_resp.aclose()
            await client.aclose()
            await retain_for_reconcile(
                reason_code='UPSTREAM_DISCONNECTED',
                telemetry={'elapsed_seconds': round(monotonic() - started, 4)},
            )
            raise GatewayError('UPSTREAM_DISCONNECTED', '请求已发送后上游连接中断，记录已保留待对账。', 503) from exc
        except BaseException:
            if upstream_resp is not None:
                await upstream_resp.aclose()
            await client.aclose()
            await retain_for_reconcile(
                reason_code='UPSTREAM_REQUEST_ABORTED',
                telemetry={'elapsed_seconds': round(monotonic() - started, 4)},
            )
            raise

        content_type = upstream_resp.headers.get('content-type', '')
        if wants_stream and 'text/event-stream' in content_type:
            async def relay_sse():
                total_bytes = 0
                buffer = bytearray()
                stream_completed = False
                stream_err_code = ''
                try:
                    async for chunk in upstream_resp.aiter_bytes():
                        total_bytes += len(chunk)
                        if total_bytes > MAX_STREAM_RESPONSE_BYTES:
                            stream_err_code = 'UPSTREAM_OUTPUT_LIMIT'
                            err_event = {'error': {'code': 'UPSTREAM_OUTPUT_LIMIT', 'message': '上游流式响应超过大小上限。'}}
                            yield f'data: {json.dumps(err_event, ensure_ascii=False)}\n\ndata: [DONE]\n\n'.encode('utf-8')
                            break
                        buffer.extend(chunk)
                        if len(buffer) > MAX_STREAM_RESPONSE_BYTES:
                            del buffer[:-65536]
                        yield chunk
                    else:
                        stream_completed = True
                except Exception:
                    stream_err_code = 'UPSTREAM_STREAM_INTERRUPTED'
                    raise RuntimeError('Upstream stream interrupted') from None
                except BaseException:
                    stream_err_code = 'UPSTREAM_STREAM_INTERRUPTED'
                    raise
                finally:
                    elapsed_s = round(monotonic() - started, 4)
                    lines = buffer.decode('utf-8', errors='replace').splitlines()
                    p_tok, c_tok, sse_usage_valid = _extract_sse_usage(lines)
                    with anyio.CancelScope(shield=True):
                        await upstream_resp.aclose()
                        await client.aclose()
                        if stream_completed and sse_usage_valid:
                            await anyio.to_thread.run_sync(
                                partial(
                                    store.settle_ai,
                                    usage_id,
                                    units=1,
                                    prompt_tokens=p_tok,
                                    completion_tokens=c_tok,
                                    response={'streamed': True},
                                    telemetry={'operation': 'agent', 'elapsed_seconds': elapsed_s, 'pages': 1, 'stream': True},
                                )
                            )
                        else:
                            await retain_for_reconcile(
                                units=1,
                                prompt_tokens=p_tok,
                                completion_tokens=c_tok,
                                reason_code=stream_err_code or ('UPSTREAM_INVALID_USAGE' if not sse_usage_valid else 'STREAM_INCOMPLETE'),
                                telemetry={'elapsed_seconds': elapsed_s, 'pages': 1, 'stream': True},
                            )

            return StreamingResponse(
                relay_sse(),
                media_type='text/event-stream',
                headers={'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no'},
            )

        observed_units: int | None = None
        prompt_tokens = 0
        completion_tokens = 0
        settled = False
        try:
            raw = bytearray()
            async for chunk in upstream_resp.aiter_bytes():
                raw.extend(chunk)
                if len(raw) > MAX_JSON_RESPONSE_BYTES:
                    raise GatewayError('UPSTREAM_OUTPUT_LIMIT', '上游响应超过 4 MiB 上限。', 502)
            payload = json.loads(raw, parse_constant=lambda s: (_ for _ in ()).throw(ValueError(s)))
            if not isinstance(payload, dict):
                raise ValueError('response must be JSON object')

            elapsed = round(monotonic() - started, 4)
            raw_usage = payload.get('usage_info' if ocr else 'usage')
            if raw_usage is not None and not isinstance(raw_usage, dict):
                raise GatewayError('UPSTREAM_INVALID_USAGE', '上游大模型用量字段格式无效。', 502)
            usage = raw_usage or {}

            prompt_tokens = _parse_strict_nonneg_int(usage, 'prompt_tokens')
            completion_tokens = _parse_strict_nonneg_int(usage, 'completion_tokens')

            if ocr:
                returned_pages_list = payload.get('pages')
                if returned_pages_list is not None and not isinstance(returned_pages_list, list):
                    raise GatewayError('UPSTREAM_INVALID_USAGE', '上游 OCR 页面列表格式无效。', 502)
                list_count = len(returned_pages_list) if isinstance(returned_pages_list, list) else 0
                reported_pages = _parse_strict_nonneg_int(usage, 'pages_processed')
                actual_units = max(reported_pages, list_count)
                if not actual_units:
                    raise GatewayError(
                        'UPSTREAM_OCR_PAGES_UNKNOWN',
                        '上游 OCR 未提供可核对的处理页数，已保留原预留待对账。',
                        502,
                    )
                observed_units = actual_units
                if actual_units > reserved_units:
                    raise GatewayError(
                        'UPSTREAM_OCR_PAGES_EXCEEDED',
                        '上游 OCR 返回页数超出请求预留上限，已按实际处理页数保留待对账。',
                        502,
                    )
            else:
                actual_units = 1
                observed_units = 1

            telemetry = {'operation': operation, 'elapsed_seconds': elapsed, 'pages': actual_units}
            await anyio.to_thread.run_sync(
                partial(
                    store.settle_ai,
                    usage_id,
                    units=actual_units,
                    prompt_tokens=prompt_tokens,
                    completion_tokens=completion_tokens,
                    response=payload,
                    telemetry=telemetry,
                )
            )
            settled = True
        except GatewayError as exc:
            await retain_for_reconcile(
                units=observed_units,
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                reason_code=exc.code,
                telemetry={'elapsed_seconds': round(monotonic() - started, 4)},
            )
            raise
        except httpx.TimeoutException as exc:
            await retain_for_reconcile(
                units=observed_units,
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                reason_code='UPSTREAM_TIMEOUT',
                telemetry={'elapsed_seconds': round(monotonic() - started, 4)},
            )
            raise GatewayError('UPSTREAM_TIMEOUT', '上游大模型服务响应超时，记录已保留待对账。', 504) from exc
        except httpx.RequestError as exc:
            await retain_for_reconcile(
                units=observed_units,
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                reason_code='UPSTREAM_DISCONNECTED',
                telemetry={'elapsed_seconds': round(monotonic() - started, 4)},
            )
            raise GatewayError('UPSTREAM_DISCONNECTED', '读取上游大模型响应时连接中断，记录已保留待对账。', 503) from exc
        except (ValueError, TypeError, OverflowError) as exc:
            await retain_for_reconcile(
                units=observed_units,
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                reason_code='UPSTREAM_INVALID_JSON',
                telemetry={'elapsed_seconds': round(monotonic() - started, 4)},
            )
            raise GatewayError('UPSTREAM_INVALID_JSON', '上游大模型返回格式或用量无效，记录已保留待对账。', 502) from exc
        finally:
            with anyio.CancelScope(shield=True):
                await upstream_resp.aclose()
                await client.aclose()
                if not settled:
                    await retain_for_reconcile(
                        units=observed_units,
                        prompt_tokens=prompt_tokens,
                        completion_tokens=completion_tokens,
                        reason_code='UPSTREAM_SETTLEMENT_ABORTED',
                        telemetry={'elapsed_seconds': round(monotonic() - started, 4)},
                    )

        out = JSONResponse(payload)
        out.headers['X-CableSim-Provider-Seconds'] = str(elapsed)
        return out

    @app.post('/api/gateway/v1/ai/v1/chat/completions')
    async def ai_completions(request: Request, token: str = Depends(extract_bearer)):
        return await proxy_ai(request, token, ocr=False)

    @app.post('/api/gateway/v1/ai/v1/ocr')
    async def ai_ocr(request: Request, token: str = Depends(extract_bearer)):
        return await proxy_ai(request, token, ocr=True)

    def _existing_hpc_submission_payload(user_jobs_root: Path, plan_id: str, submission_token: str, alloc: dict) -> dict:
        saved_file = user_jobs_root / plan_id / 'submissions' / submission_token / 'submission.json'
        if saved_file.is_file():
            try:
                saved_data = read(saved_file)
                if isinstance(saved_data, dict) and (
                    saved_data.get('job_id') or (saved_data.get('state') and not alloc.get('job_id'))
                ):
                    return saved_data
            except (OSError, ValueError):
                pass
        if alloc.get('job_id'):
            return {
                'state': 'accounted' if alloc.get('state') == 'accounted' else 'submitted',
                'token': submission_token,
                'job_id': str(alloc['job_id']),
                'outcome': 'accepted',
            }
        return {
            'state': 'submitting',
            'token': submission_token,
            'job_id': None,
            'outcome': 'reconcile_required',
            'message': '相同提交标识的超算作业正在提交中，请勿重复提交，稍后按原标识查询状态。',
        }

    def reconcile_hpc(username: str, submission_token: str, accounting: dict) -> dict:
        if accounting.get('job_id'):
            return store.record_hpc(
                username,
                submission_token,
                job_id=accounting['job_id'],
                actual_seconds=accounting.get('actual_cpu_seconds'),
                terminal=bool(accounting.get('terminal')),
            )
        if accounting.get('outcome') == 'not_submitted':
            return store.record_hpc(username, submission_token, actual_seconds=0, terminal=True)
        return store.mark_hpc_reconcile(username, submission_token)

    @app.post('/api/gateway/v1/hpc/jobs/submit')
    def hpc_submit(body: GatewayHpcSubmitRequest, token: str = Depends(extract_bearer)):
        account = store.verify_token(token)
        username = account['username']
        profile = current_hpc_profile()
        if not profile:
            raise GatewayError('GATEWAY_HPC_UNCONFIGURED', '网关尚未配置超算 SSH 连接档案，请在 /admin 后台配置。', 503)
        if not USERNAME_PATTERN.fullmatch(username):
            raise GatewayError('INVALID_USERNAME', '企业账号标识不合法。', 422)
        if body.retry and not body.retry_id:
            raise GatewayError('RETRY_ID_REQUIRED', '重试超算作业必须提供 retry_id。', 422)

        computed: dict[str, int | str] = {}

        def precheck_quota_before_attachments(plan_id: str) -> None:
            sub_tok, est_sec = estimate_submission_seconds(
                {**body.plan, '_retry_flag': body.retry, '_retry_id': body.retry_id},
                body.indices,
                profile,
            )
            computed['submission_token'] = sub_tok
            computed['estimate_sec'] = est_sec
            store.precheck_hpc_submission(username, sub_tok, plan_id, est_sec, plan_sha256=body.plan_sha256)

        validated = validate_trusted_plan(body, precheck_fn=precheck_quota_before_attachments)
        plan_id = validated['plan_id']
        submission_token = str(computed['submission_token'])
        estimate_sec = int(computed['estimate_sec'])
        user_jobs_root = account_jobs_root(staging_root, username)

        for _attempt in range(2):
            with try_submission_token_lock(submission_token) as acquired:
                if not acquired:
                    inflight = None
                    for _ in range(25):
                        inflight = store.inspect_inflight_hpc(
                            username,
                            submission_token,
                            plan_id,
                            estimate_sec,
                            plan_sha256=body.plan_sha256,
                        )
                        if inflight is not None:
                            break
                        time.sleep(0.02)
                    if inflight is not None:
                        return {
                            'submission': _existing_hpc_submission_payload(user_jobs_root, plan_id, submission_token, inflight),
                            'account': inflight['account'],
                        }
                    continue

                alloc = store.reserve_hpc(
                    username,
                    submission_token,
                    plan_id,
                    estimate_sec,
                    plan_sha256=body.plan_sha256,
                )
                owns_fresh_reservation = bool(alloc.get('_newly_reserved'))
                reservation_id = str(alloc.get('reservation_id') or '') if owns_fresh_reservation else ''
                remote_scope = str(alloc.get('remote_scope') or 'account')

                if not owns_fresh_reservation and (alloc.get('job_id') or alloc.get('state') in ('submitted', 'accounted')):
                    return {
                        'submission': _existing_hpc_submission_payload(user_jobs_root, plan_id, submission_token, alloc),
                        'account': store.account_summary(username),
                    }
                if not owns_fresh_reservation:
                    try:
                        directory, alloc = resolve_owned_plan_directory(username, plan_id, submission_token)
                        slurm, _ = build_slurm(username, profile, remote_scope=alloc['remote_scope'])
                        result = slurm.poll(directory, submission_token)
                    except RemoteDisconnected as exc:
                        raise GatewayError(
                            'HPC_SSH_DISCONNECTED', '超算对账连接中断，预留已保留。', 503,
                        ) from exc
                    except GatewayError:
                        raise
                    except Exception as exc:
                        raise GatewayError('HPC_SUBMISSION_UNKNOWN', '超算暂未完成对账，预留已保留。', 503) from exc
                    updated = reconcile_hpc(username, submission_token, result)
                    return {'submission': result, 'account': updated}

                def rollback_owned_unsubmitted() -> None:
                    if not owns_fresh_reservation or not reservation_id:
                        return
                    user_jobs_root.mkdir(parents=True, exist_ok=True)
                    with locked(user_jobs_root / 'locks' / (plan_id + '.lock'), blocking=True):
                        released_last = store.release_hpc_unsubmitted(
                            username,
                            submission_token,
                            plan_id,
                            reservation_id=reservation_id,
                        )
                        _cleanup_unsubmitted_plan_dir_locked(
                            user_jobs_root,
                            plan_id,
                            submission_token,
                            remove_whole_plan=bool(released_last and not store.plan_has_allocations(plan_id)),
                        )

                try:
                    slurm, _ = build_slurm(username, profile, remote_scope=remote_scope)
                    directory, _ = stage_trusted_job(user_jobs_root, body, validated, owner_username=username)
                except GatewayError:
                    rollback_owned_unsubmitted()
                    raise
                except Exception as exc:
                    rollback_owned_unsubmitted()
                    raise GatewayError('HPC_STAGE_FAILED', f'本地冻结超算输入失败，尚未提交作业：{exc}', 502) from exc

                try:
                    result = slurm.submit(directory, body.indices, retry=body.retry, retry_id=body.retry_id)
                except Exception as exc:
                    explicit_outcome = getattr(exc, 'submission_outcome', None)
                    accepted_job = getattr(exc, 'accepted_job_id', None)
                    if explicit_outcome == 'accepted' and accepted_job:
                        store.record_hpc(username, submission_token, job_id=str(accepted_job))
                        raise GatewayError(
                            'HPC_LOCAL_PERSISTENCE_FAILED',
                            f'超算集群已接单（作业号 {accepted_job}），但网关本地写入回执失败；作业号与额度预留已登记待对账：{exc}',
                            503,
                        ) from exc

                    is_not_submitted = (
                        explicit_outcome == 'not_submitted'
                        or isinstance(exc, (BudgetExceeded, GatewayError))
                        or getattr(exc, 'submission_attempted', None) is False
                    )
                    if is_not_submitted:
                        rollback_owned_unsubmitted()
                        if isinstance(exc, BudgetExceeded):
                            raise GatewayError('CLUSTER_BUDGET_EXCEEDED', f'超算集群总预算不足，已释放本次账号预留：{exc}', 409) from exc
                        if isinstance(exc, RemoteDisconnected):
                            raise GatewayError(
                                'HPC_SSH_DISCONNECTED',
                                '云网关上传超算输入时连接中断，尚未提交作业，预留已释放：' + str(exc),
                                503,
                            ) from exc
                        if isinstance(exc, GatewayError):
                            raise
                        raise GatewayError('HPC_SUBMIT_FAILED', str(exc), 502) from exc

                    store.mark_hpc_reconcile(username, submission_token)
                    if isinstance(exc, RemoteDisconnected):
                        raise GatewayError(
                            'HPC_SSH_DISCONNECTED',
                            '云网关连接超算集群暂时中断，预留已保留以待对账，可稍后恢复。' + str(exc),
                            503,
                        ) from exc
                    raise GatewayError(
                        'HPC_SUBMISSION_UNKNOWN',
                        '远端超算提交结果待确认，预留与暂存已保留待对账：' + str(exc),
                        503,
                    ) from exc

                result_outcome = result.get('outcome')
                if result_outcome not in ('accepted', 'not_submitted', 'reconcile_required'):
                    if result.get('job_id') and str(result['job_id']).isdigit():
                        result_outcome = 'accepted'
                    elif result.get('state') == 'rejected':
                        result_outcome = 'not_submitted'
                    else:
                        result_outcome = 'reconcile_required'

                if result_outcome == 'accepted' and result.get('job_id'):
                    updated = store.record_hpc(username, submission_token, job_id=str(result['job_id']))
                elif result_outcome == 'not_submitted':
                    rollback_owned_unsubmitted()
                    updated = store.account_summary(username)
                else:
                    updated = store.mark_hpc_reconcile(username, submission_token)
                return {'submission': result, 'account': updated}

        return {
            'submission': _existing_hpc_submission_payload(user_jobs_root, plan_id, submission_token, {}),
            'account': store.account_summary(username),
        }

    @app.get('/api/gateway/v1/hpc/jobs/{plan_id}/submissions/{submission_token}/poll')
    def hpc_poll(plan_id: str, submission_token: str, token: str = Depends(extract_bearer)):
        account = store.verify_token(token)
        username = account['username']
        try:
            plan_uuid = str(UUID(plan_id))
            sub_uuid = str(UUID(submission_token))
        except ValueError as exc:
            raise GatewayError('INVALID_SUBMISSION_ID', '超算作业计划或提交标识格式无效。', 422) from exc
        directory, alloc = resolve_owned_plan_directory(username, plan_uuid, sub_uuid)
        with try_submission_token_lock(sub_uuid) as acquired:
            if not acquired:
                return {
                    'accounting': _existing_hpc_submission_payload(account_jobs_root(staging_root, username), plan_uuid, sub_uuid, alloc),
                    'account': store.account_summary(username),
                }
            # Re-read the ownership record after acquiring the same lock as submit.
            alloc = store.assert_hpc_owner(username, plan_uuid, sub_uuid)
            slurm, _ = build_slurm(username, current_hpc_profile(), remote_scope=alloc['remote_scope'])
            try:
                accounting = slurm.poll(directory, sub_uuid)
            except RemoteDisconnected as exc:
                raise GatewayError('HPC_SSH_DISCONNECTED', '超算集群状态查询暂时中断：' + str(exc), 503) from exc
            updated = reconcile_hpc(username, sub_uuid, accounting)
        return {'accounting': accounting, 'account': updated}

    @app.post('/api/gateway/v1/hpc/jobs/{plan_id}/submissions/{submission_token}/cancel')
    def hpc_cancel(plan_id: str, submission_token: str, token: str = Depends(extract_bearer)):
        account = store.verify_token(token)
        username = account['username']
        try:
            plan_uuid = str(UUID(plan_id))
            sub_uuid = str(UUID(submission_token))
        except ValueError as exc:
            raise GatewayError('INVALID_SUBMISSION_ID', '超算作业计划或提交标识格式无效。', 422) from exc
        directory, alloc = resolve_owned_plan_directory(username, plan_uuid, sub_uuid)
        slurm, _ = build_slurm(username, current_hpc_profile(), remote_scope=alloc['remote_scope'])
        try:
            accounting = slurm.cancel(directory, sub_uuid)
        except RemoteDisconnected as exc:
            raise GatewayError('HPC_SSH_DISCONNECTED', '超算集群取消请求暂时中断：' + str(exc), 503) from exc
        except Exception as exc:
            raise GatewayError('HPC_CANCEL_FAILED', str(exc), 502) from exc
        if isinstance(accounting, dict) and ('actual_cpu_seconds' in accounting or accounting.get('terminal')):
            updated = store.record_hpc(
                username,
                sub_uuid,
                job_id=accounting.get('job_id'),
                actual_seconds=accounting.get('actual_cpu_seconds'),
                terminal=bool(accounting.get('terminal')),
            )
        else:
            updated = store.account_summary(username)
        return {'accounting': accounting, 'account': updated}

    @app.post('/api/gateway/v1/hpc/jobs/{plan_id}/submissions/{submission_token}/collect')
    def hpc_collect(plan_id: str, submission_token: str, token: str = Depends(extract_bearer)):
        account = store.verify_token(token)
        username = account['username']
        try:
            plan_uuid = str(UUID(plan_id))
            sub_uuid = str(UUID(submission_token))
        except ValueError as exc:
            raise GatewayError('INVALID_SUBMISSION_ID', '超算作业计划或提交标识格式无效。', 422) from exc
        directory, alloc = resolve_owned_plan_directory(username, plan_uuid, sub_uuid)
        slurm, _ = build_slurm(username, current_hpc_profile(), remote_scope=alloc['remote_scope'])
        folder = directory / 'submissions' / sub_uuid
        folder.mkdir(parents=True, exist_ok=True)
        try:
            accounting = slurm.poll(directory, sub_uuid)
            if not accounting.get('terminal'):
                raise GatewayError('HPC_NOT_TERMINAL', '超算作业尚未进入终态，请继续轮询。', 409)
            store.record_hpc(
                username,
                sub_uuid,
                job_id=accounting.get('job_id'),
                actual_seconds=accounting.get('actual_cpu_seconds'),
                terminal=True,
            )
            archive = folder / 'results.tar.gz'
            digest_marker = folder / 'results.sha256'
            if archive.is_file() and digest_marker.is_file():
                expected = digest_marker.read_text('ascii').strip()
                if sha256(archive.read_bytes()).hexdigest() == expected:
                    return FileResponse(
                        archive,
                        media_type='application/gzip',
                        filename=f'results-{sub_uuid}.tar.gz',
                        headers={'X-Artifact-SHA256': expected},
                    )
            remote_root = slurm.root + '/' + plan_uuid
            details = slurm.call('collect', remote_root, f'{remote_root}/results-{sub_uuid}.tar.gz', '--token', sub_uuid)
            slurm.download(details['path'], archive, details['sha256'])
            digest_marker.write_text(details['sha256'], encoding='ascii')
        except GatewayError:
            raise
        except RemoteDisconnected as exc:
            raise GatewayError('HPC_SSH_DISCONNECTED', '超算结果回收暂时中断：' + str(exc), 503) from exc
        except Exception as exc:
            raise GatewayError('HPC_COLLECT_FAILED', str(exc), 502) from exc

        return FileResponse(
            archive,
            media_type='application/gzip',
            filename=f'results-{sub_uuid}.tar.gz',
            headers={'X-Artifact-SHA256': details['sha256']},
        )

    return app


app = create_gateway_app()
