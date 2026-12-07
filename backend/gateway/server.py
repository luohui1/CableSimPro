"""Standalone cloud gateway FastAPI service: enterprise auth, quota ledger, AI & HPC proxy."""
from __future__ import annotations

import base64
import binascii
from hashlib import sha256
import io
import json
from math import ceil
import os
from pathlib import Path
import re
import tarfile
from tempfile import TemporaryDirectory
import time
from time import monotonic
from uuid import UUID, uuid5

from fastapi import Depends, FastAPI, Header, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
import httpx
from pydantic import Field

from .. import __version__
from ..kernel.batch_budget import BudgetLedger
from ..kernel.batch_files import atomic, digest, locked, read
from ..kernel.batch_runtime import freeze_runtime
from ..kernel.batch_slurm import RemoteDisconnected, SlurmBackend
from ..kernel.workspace import fingerprint
from ..plugin_host import PluginHostError
from ..plugin_host.registry import Registry
from ..schemas import StrictModel
from .admin import make_admin_router
from .store import GatewayError, GatewayStore
from .upstream import UpstreamManager

ROOT = Path(__file__).resolve().parents[2]
PRELOAD_NAME_RE = re.compile(r'^preload-([0-9a-f]{64})\.tar\.gz$')
MAX_PRELOAD_BYTES = 100 * 1024 * 1024
MAX_JSON_RESPONSE_BYTES = 4 * 1024 * 1024
MAX_STREAM_RESPONSE_BYTES = 16 * 1024 * 1024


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
    token = str(uuid5(
        UUID(str(plan['id'])),
        digest({
            'indices': indices,
            'task_groups': groups,
            'retry': retry,
            'retry_id': str(UUID(retry_id)) if retry and retry_id else None,
        }),
    ))
    cpus = max(
        workers,
        int(profile.get('accounting_cpus_per_task', 1)),
        ceil(memory_mb / int(profile.get('max_memory_per_cpu_mb', 6500))),
    )
    estimate = len(groups) * cpus * ceil(group_size / workers) * wall_seconds
    return token, int(estimate)


def _stage_verified_attachments(candidate: Path, declared: list, supplied_b64: dict[str, str]) -> None:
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
        expected_map[name] = item
    if set(supplied_b64.keys()) != set(expected_map.keys()):
        raise GatewayError('ATTACHMENTS_MISMATCH', '上传的初场附件列表与计划声明不一致。', 422)
    if not expected_map:
        return
    inputs_dir = candidate / 'inputs'
    inputs_dir.mkdir(parents=True, exist_ok=True)
    for name, spec in expected_map.items():
        try:
            raw = base64.b64decode(supplied_b64[name], validate=True)
        except (binascii.Error, ValueError) as exc:
            raise GatewayError('INVALID_ATTACHMENT_ENCODING', f'初场附件 {name} Base64 编码无效。', 422) from exc
        if len(raw) != spec['size'] or sha256(raw).hexdigest() != spec['sha256']:
            raise GatewayError('ATTACHMENT_DIGEST_MISMATCH', f'初场附件 {name} 摘要校验不通过。', 409)
        try:
            with tarfile.open(fileobj=io.BytesIO(raw), mode='r:gz') as archive:
                names = [m.name for m in archive.getmembers() if m.isfile()]
                if set(names) != {'snapshot.json', 'output.json', 'source.json'} or len(names) != 3:
                    raise GatewayError('UNSAFE_ATTACHMENT_CONTENT', '初场附件仅允许包含 JSON 数据快照，拒绝可执行代码。', 422)
        except tarfile.TarError as exc:
            raise GatewayError('INVALID_ATTACHMENT_ARCHIVE', f'初场附件 {name} 压缩包损坏。', 422) from exc
        (inputs_dir / name).write_bytes(raw)


def stage_trusted_job(jobs_root: Path, body: GatewayHpcSubmitRequest) -> tuple[Path, dict]:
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

    directory = jobs_root / plan_id
    jobs_root.mkdir(parents=True, exist_ok=True)
    with locked(jobs_root / 'locks' / (plan_id + '.lock'), blocking=True):
        existing_plan = directory / 'plan.json'
        if existing_plan.is_file():
            if read(directory / 'integrity.json').get('plan_sha256') != body.plan_sha256:
                raise GatewayError('PLAN_ID_CONFLICT', '相同计划编号对应不同计算内容，已拒绝覆盖。', 409)
            return directory, plan

        with TemporaryDirectory(prefix='gateway-stage-', dir=jobs_root) as scratch:
            candidate = Path(scratch)
            runtime_sha, _ = freeze_runtime(candidate, plugin_id, ROOT)
            if plan.get('runtime_sha256') != runtime_sha:
                raise GatewayError(
                    'RUNTIME_RELEASE_MISMATCH',
                    '桌面端运行时封签与企业云网关官方源码版本不一致，请更新桌面端版本。',
                    409,
                )
            if schema == 'cablesim.dataset-plan/1':
                samples = plan.get('samples') or []
                expected_ids = {str(item.get('case_id')) for item in samples if isinstance(item, dict) and item.get('case_id')}
                if set(body.inputs.keys()) != expected_ids:
                    raise GatewayError('DATASET_INPUTS_MISMATCH', '批量样本文件列表与计算计划声明不一致。', 422)
                inputs_dir = candidate / 'inputs'
                inputs_dir.mkdir(parents=True, exist_ok=True)
                for case_id, payload in body.inputs.items():
                    if '/' in case_id or '\\' in case_id or '..' in case_id:
                        raise GatewayError('UNSAFE_SAMPLE_ID', '非法样本编号。', 422)
                    if not isinstance(payload, dict) or 'case' not in payload:
                        raise GatewayError('INVALID_SAMPLE_PAYLOAD', f'样本 {case_id} 缺少 case 输入。', 422)
                    atomic(inputs_dir / f'{case_id}.json', payload)
            else:
                _stage_verified_attachments(candidate, plan.get('attachments') or [], body.attachments_b64)

            atomic(candidate / 'plan.json', plan)
            atomic(candidate / 'integrity.json', {'plan_sha256': body.plan_sha256})
            for attempt in range(6):
                try:
                    candidate.rename(directory)
                    break
                except PermissionError:
                    if os.name != 'nt' or attempt == 5 or directory.exists():
                        raise
                    time.sleep(0.2)
    return directory, plan


def _extract_sse_usage(lines: list[str]) -> tuple[int, int]:
    prompt_tokens = 0
    completion_tokens = 0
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
            continue
        usage = item.get('usage') if isinstance(item, dict) else None
        if isinstance(usage, dict):
            if isinstance(usage.get('prompt_tokens'), int) and usage['prompt_tokens'] >= 0:
                prompt_tokens = usage['prompt_tokens']
            if isinstance(usage.get('completion_tokens'), int) and usage['completion_tokens'] >= 0:
                completion_tokens = usage['completion_tokens']
    return prompt_tokens, completion_tokens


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

    def current_hpc_profile() -> dict | None:
        return read(profile_path) if profile_path.is_file() else None

    def build_slurm():
        profile = current_hpc_profile()
        if not profile:
            raise GatewayError('GATEWAY_HPC_UNCONFIGURED', '网关尚未配置超算 SSH 连接档案，请在 /admin 后台配置。', 503)
        if slurm_factory is not None:
            return slurm_factory(profile, ledger_path), profile
        return SlurmBackend(profile, BudgetLedger(ledger_path)), profile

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

    @app.exception_handler(GatewayError)
    async def gateway_error_handler(request: Request, exc: GatewayError):
        payload: dict = {'detail': {'code': exc.code, 'message': exc.message}}
        if request.url.path.startswith('/api/gateway/v1/ai/'):
            payload['error'] = {'code': exc.code, 'message': exc.message, 'type': 'gateway_error'}
        return JSONResponse(payload, status_code=exc.status)

    @app.middleware('http')
    async def size_and_headers(request: Request, call_next):
        length = request.headers.get('content-length')
        if length and (not length.isdigit() or int(length) > 150 * 1024 * 1024):
            return JSONResponse({'detail': {'code': 'REQUEST_SIZE_LIMIT', 'message': '请求体超过网关上限。'}}, status_code=413)
        response = await call_next(request)
        response.headers['Cache-Control'] = 'no-store'
        response.headers['X-Content-Type-Options'] = 'nosniff'
        return response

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
    def login(body: LoginRequest):
        session_hours = int(os.environ.get('CABLESIM_GATEWAY_SESSION_HOURS', '168'))
        session = store.authenticate(body.username, body.password, session_hours=session_hours)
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
        account = store.verify_token(token)
        ai = upstream.resolve_ai()
        if ocr and not ai['ocr_available']:
            raise GatewayError('GATEWAY_OCR_UNCONFIGURED', '企业云网关尚未配置云端文档识别密钥。', 503)
        if not ocr and not ai['available']:
            raise GatewayError('GATEWAY_AI_UNCONFIGURED', '企业云网关尚未配置云端大模型密钥。', 503)
        try:
            body = await request.json()
        except ValueError as exc:
            raise GatewayError('INVALID_JSON', '请求不是有效 JSON。', 422) from exc
        if not isinstance(body, dict):
            raise GatewayError('INVALID_JSON', '请求体须为 JSON 对象。', 422)

        idempotency = (request.headers.get('Idempotency-Key') or '').strip()[:128]
        replayed = store.replay_or_check_ai(account['username'], idempotency, units=1)
        if replayed is not None:
            response = JSONResponse(replayed['response'])
            response.headers['X-CableSim-Provider-Seconds'] = str(replayed['telemetry'].get('elapsed_seconds', 0.0))
            response.headers['X-CableSim-Idempotent-Replay'] = 'true'
            return response

        target_url = ai['ocr_endpoint'] if ocr else ai['endpoint']
        upstream_key = ai['ocr_key'] if ocr else ai['key']
        wants_stream = bool(not ocr and body.get('stream') is True)
        body = {**body, 'model': ai['ocr_model'] if ocr else ai['provider_model']}
        started = monotonic()
        headers = {'Authorization': 'Bearer ' + upstream_key}
        if idempotency:
            headers['Idempotency-Key'] = idempotency

        if wants_stream:
            usage_id = store.reserve_ai_stream(account['username'], idempotency, operation='agent', units=1)
            client = httpx.Client(timeout=httpx.Timeout(180, connect=15), transport=ai_transport, follow_redirects=False)
            upstream_resp = None
            try:
                req = client.build_request('POST', target_url, headers=headers, json=body)
                upstream_resp = client.send(req, stream=True)
                if upstream_resp.is_redirect:
                    raise GatewayError('UPSTREAM_REDIRECT_REJECTED', '上游大模型服务发生重定向，已拒绝。', 502)
                if upstream_resp.status_code >= 400:
                    raise GatewayError('UPSTREAM_HTTP_ERROR', f'上游大模型服务返回 HTTP {upstream_resp.status_code}。', 502)
            except GatewayError:
                if upstream_resp is not None:
                    upstream_resp.close()
                client.close()
                store.release_ai_stream(usage_id)
                raise
            except httpx.TimeoutException as exc:
                if upstream_resp is not None:
                    upstream_resp.close()
                client.close()
                store.release_ai_stream(usage_id)
                raise GatewayError('UPSTREAM_TIMEOUT', '上游大模型服务响应超时。', 504) from exc
            except httpx.RequestError as exc:
                if upstream_resp is not None:
                    upstream_resp.close()
                client.close()
                store.release_ai_stream(usage_id)
                raise GatewayError('UPSTREAM_DISCONNECTED', '网关无法连接上游大模型服务。', 503) from exc

            content_type = upstream_resp.headers.get('content-type', '')
            if 'text/event-stream' in content_type:
                def relay_sse():
                    total_bytes = 0
                    buffer = bytearray()
                    try:
                        for chunk in upstream_resp.iter_bytes():
                            total_bytes += len(chunk)
                            if total_bytes > MAX_STREAM_RESPONSE_BYTES:
                                err_event = {'error': {'code': 'UPSTREAM_OUTPUT_LIMIT', 'message': '上游流式响应超过大小上限。'}}
                                yield f'data: {json.dumps(err_event, ensure_ascii=False)}\n\ndata: [DONE]\n\n'.encode('utf-8')
                                break
                            buffer.extend(chunk)
                            if len(buffer) > MAX_STREAM_RESPONSE_BYTES:
                                del buffer[:-65536]
                            yield chunk
                    finally:
                        elapsed_s = round(monotonic() - started, 4)
                        lines = buffer.decode('utf-8', errors='replace').splitlines()
                        p_tok, c_tok = _extract_sse_usage(lines)
                        upstream_resp.close()
                        client.close()
                        store.finalize_ai_stream(
                            usage_id,
                            prompt_tokens=p_tok,
                            completion_tokens=c_tok,
                            telemetry={'operation': 'agent', 'elapsed_seconds': elapsed_s, 'pages': 1, 'stream': True},
                        )

                return StreamingResponse(
                    relay_sse(),
                    media_type='text/event-stream',
                    headers={'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no'},
                )

            try:
                raw = bytearray()
                for chunk in upstream_resp.iter_bytes():
                    raw.extend(chunk)
                    if len(raw) > MAX_JSON_RESPONSE_BYTES:
                        raise GatewayError('UPSTREAM_OUTPUT_LIMIT', '上游响应超过 4 MiB 上限。', 502)
                payload = json.loads(raw)
                if not isinstance(payload, dict):
                    raise ValueError('response must be JSON object')
            except GatewayError:
                store.release_ai_stream(usage_id)
                raise
            except httpx.TimeoutException as exc:
                store.release_ai_stream(usage_id)
                raise GatewayError('UPSTREAM_TIMEOUT', '上游大模型服务响应超时。', 504) from exc
            except httpx.RequestError as exc:
                store.release_ai_stream(usage_id)
                raise GatewayError('UPSTREAM_DISCONNECTED', '网关无法连接上游大模型服务。', 503) from exc
            except (ValueError, TypeError) as exc:
                store.release_ai_stream(usage_id)
                raise GatewayError('UPSTREAM_INVALID_JSON', '上游大模型返回格式无效。', 502) from exc
            finally:
                upstream_resp.close()
                client.close()

            store.release_ai_stream(usage_id)
            elapsed = round(monotonic() - started, 4)
            usage = payload.get('usage') or {}
            prompt_tokens = int(usage.get('prompt_tokens', 0) or 0)
            completion_tokens = int(usage.get('completion_tokens', 0) or 0)
            telemetry = {'operation': 'agent', 'elapsed_seconds': elapsed, 'pages': 1}
            store.record_ai(
                account['username'],
                idempotency,
                'agent',
                units=1,
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                response=payload,
                telemetry=telemetry,
            )
            out = JSONResponse(payload)
            out.headers['X-CableSim-Provider-Seconds'] = str(elapsed)
            return out

        try:
            with httpx.Client(timeout=httpx.Timeout(120, connect=15), transport=ai_transport, follow_redirects=False) as client:
                with client.stream('POST', target_url, headers=headers, json=body) as upstream_resp:
                    if upstream_resp.is_redirect:
                        raise GatewayError('UPSTREAM_REDIRECT_REJECTED', '上游大模型服务发生重定向，已拒绝。', 502)
                    if upstream_resp.status_code >= 400:
                        raise GatewayError('UPSTREAM_HTTP_ERROR', f'上游大模型服务返回 HTTP {upstream_resp.status_code}。', 502)
                    raw = bytearray()
                    for chunk in upstream_resp.iter_bytes():
                        raw.extend(chunk)
                        if len(raw) > MAX_JSON_RESPONSE_BYTES:
                            raise GatewayError('UPSTREAM_OUTPUT_LIMIT', '上游响应超过 4 MiB 上限。', 502)
            payload = json.loads(raw)
            if not isinstance(payload, dict):
                raise ValueError('response must be JSON object')
        except GatewayError:
            raise
        except httpx.TimeoutException as exc:
            raise GatewayError('UPSTREAM_TIMEOUT', '上游大模型服务响应超时。', 504) from exc
        except httpx.RequestError as exc:
            raise GatewayError('UPSTREAM_DISCONNECTED', '网关无法连接上游大模型服务。', 503) from exc
        except (ValueError, TypeError) as exc:
            raise GatewayError('UPSTREAM_INVALID_JSON', '上游大模型返回格式无效。', 502) from exc

        elapsed = round(monotonic() - started, 4)
        usage = payload.get('usage_info' if ocr else 'usage') or {}
        pages = int(usage.get('pages_processed', len(payload.get('pages', [])) if ocr else 1) or 1)
        prompt_tokens = int(usage.get('prompt_tokens', 0) or 0)
        completion_tokens = int(usage.get('completion_tokens', 0) or 0)
        telemetry = {'operation': 'ocr' if ocr else 'extraction', 'elapsed_seconds': elapsed, 'pages': max(1, pages)}
        store.record_ai(
            account['username'],
            idempotency,
            'ocr' if ocr else 'extraction',
            units=max(1, pages),
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            response=payload,
            telemetry=telemetry,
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

    @app.post('/api/gateway/v1/hpc/jobs/submit')
    def hpc_submit(body: GatewayHpcSubmitRequest, token: str = Depends(extract_bearer)):
        account = store.verify_token(token)
        slurm, profile = build_slurm()
        if body.retry and not body.retry_id:
            raise GatewayError('RETRY_ID_REQUIRED', '重试超算作业必须提供 retry_id。', 422)
        directory, plan = stage_trusted_job(staging_root, body)
        submission_token, estimate_sec = estimate_submission_seconds(
            {**plan, '_retry_flag': body.retry, '_retry_id': body.retry_id},
            body.indices,
            profile,
        )
        store.reserve_hpc(account['username'], submission_token, str(plan['id']), estimate_sec)
        try:
            result = slurm.submit(directory, body.indices, retry=body.retry, retry_id=body.retry_id)
        except RemoteDisconnected as exc:
            raise GatewayError('HPC_SSH_DISCONNECTED', '云网关连接超算集群暂时中断，预留已保留，可稍后恢复。' + str(exc), 503) from exc
        except Exception as exc:
            raise GatewayError('HPC_SUBMIT_FAILED', str(exc), 502) from exc

        if result.get('job_id'):
            updated = store.record_hpc(account['username'], submission_token, job_id=str(result['job_id']))
        elif result.get('state') == 'rejected':
            updated = store.record_hpc(account['username'], submission_token, actual_seconds=0, terminal=True)
        else:
            updated = store.account_summary(account['username'])
        return {'submission': result, 'account': updated}

    @app.get('/api/gateway/v1/hpc/jobs/{plan_id}/submissions/{submission_token}/poll')
    def hpc_poll(plan_id: str, submission_token: str, token: str = Depends(extract_bearer)):
        account = store.verify_token(token)
        try:
            plan_uuid = str(UUID(plan_id))
            sub_uuid = str(UUID(submission_token))
        except ValueError as exc:
            raise GatewayError('INVALID_SUBMISSION_ID', '超算作业计划或提交标识格式无效。', 422) from exc
        store.assert_hpc_owner(account['username'], plan_uuid, sub_uuid)
        slurm, _ = build_slurm()
        directory = staging_root / plan_uuid
        if not (directory / 'plan.json').is_file():
            raise GatewayError('HPC_JOB_MISSING', '网关未找到已冻结的计算目录。', 404)
        try:
            accounting = slurm.poll(directory, sub_uuid)
        except RemoteDisconnected as exc:
            raise GatewayError('HPC_SSH_DISCONNECTED', '超算集群状态查询暂时中断：' + str(exc), 503) from exc
        updated = store.record_hpc(
            account['username'],
            sub_uuid,
            job_id=accounting.get('job_id'),
            actual_seconds=accounting.get('actual_cpu_seconds'),
            terminal=bool(accounting.get('terminal')),
        )
        return {'accounting': accounting, 'account': updated}

    @app.post('/api/gateway/v1/hpc/jobs/{plan_id}/submissions/{submission_token}/cancel')
    def hpc_cancel(plan_id: str, submission_token: str, token: str = Depends(extract_bearer)):
        account = store.verify_token(token)
        try:
            plan_uuid = str(UUID(plan_id))
            sub_uuid = str(UUID(submission_token))
        except ValueError as exc:
            raise GatewayError('INVALID_SUBMISSION_ID', '超算作业计划或提交标识格式无效。', 422) from exc
        store.assert_hpc_owner(account['username'], plan_uuid, sub_uuid)
        slurm, _ = build_slurm()
        directory = staging_root / plan_uuid
        if not (directory / 'plan.json').is_file():
            raise GatewayError('HPC_JOB_MISSING', '网关未找到已冻结的计算目录。', 404)
        try:
            accounting = slurm.cancel(directory, sub_uuid)
        except RemoteDisconnected as exc:
            raise GatewayError('HPC_SSH_DISCONNECTED', '超算集群取消请求暂时中断：' + str(exc), 503) from exc
        except Exception as exc:
            raise GatewayError('HPC_CANCEL_FAILED', str(exc), 502) from exc
        if isinstance(accounting, dict) and ('actual_cpu_seconds' in accounting or accounting.get('terminal')):
            updated = store.record_hpc(
                account['username'],
                sub_uuid,
                job_id=accounting.get('job_id'),
                actual_seconds=accounting.get('actual_cpu_seconds'),
                terminal=bool(accounting.get('terminal')),
            )
        else:
            updated = store.account_summary(account['username'])
        return {'accounting': accounting, 'account': updated}

    @app.post('/api/gateway/v1/hpc/jobs/{plan_id}/submissions/{submission_token}/collect')
    def hpc_collect(plan_id: str, submission_token: str, token: str = Depends(extract_bearer)):
        account = store.verify_token(token)
        try:
            plan_uuid = str(UUID(plan_id))
            sub_uuid = str(UUID(submission_token))
        except ValueError as exc:
            raise GatewayError('INVALID_SUBMISSION_ID', '超算作业计划或提交标识格式无效。', 422) from exc
        store.assert_hpc_owner(account['username'], plan_uuid, sub_uuid)
        slurm, _ = build_slurm()
        directory = staging_root / plan_uuid
        folder = directory / 'submissions' / sub_uuid
        folder.mkdir(parents=True, exist_ok=True)
        try:
            accounting = slurm.poll(directory, sub_uuid)
            if not accounting.get('terminal'):
                raise GatewayError('HPC_NOT_TERMINAL', '超算作业尚未进入终态，请继续轮询。', 409)
            store.record_hpc(
                account['username'],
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
            details = slurm.call('collect', remote_root, f'{remote_root}/results-{sub_uuid}.tar.gz')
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
