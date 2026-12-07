"""HTTPS HPC client to Enterprise Cloud Gateway: uploads pure JSON plans/inputs, never local Python code."""
from __future__ import annotations

import base64
from hashlib import sha256
from pathlib import Path
import shutil
import tarfile
from uuid import UUID, uuid5

import httpx

from ..plugin_host import PluginHostError
from .batch_budget import utc_now
from .batch_files import atomic, digest, locked, read
from .batch_slurm import RemoteDisconnected
from .batch_worker import failed_sample, verify_row
from .cloud_account import build_cloud_http_client, update_cached_account


class GatewayHpcBackend:
    def __init__(self, session: dict, *, session_path: Path | None = None, transport=None):
        self.gateway_url = str(session['gateway_url']).rstrip('/')
        self.token = str(session['token'])
        self.capabilities = session.get('capabilities') or {}
        self.session_path = session_path
        self.transport = transport

    def _headers(self) -> dict[str, str]:
        return {'Authorization': 'Bearer ' + self.token}

    def _request_json(self, method: str, path: str, *, json_body: dict | None = None, timeout_s: int = 120) -> dict:
        try:
            with build_cloud_http_client(
                self.gateway_url,
                timeout=httpx.Timeout(timeout_s, connect=15),
                transport=self.transport,
            ) as client:
                response = client.request(method, self.gateway_url + path, headers=self._headers(), json=json_body)
        except (httpx.TimeoutException, httpx.HTTPError) as exc:
            raise RemoteDisconnected(str(exc)) from exc
        if response.is_redirect:
            raise PluginHostError('GATEWAY_REDIRECT_REJECTED', '企业云网关发生重定向，已中止超算请求。', 502)
        try:
            payload = response.json()
        except ValueError as exc:
            if response.status_code >= 500:
                raise RemoteDisconnected(f'HTTP {response.status_code}') from exc
            raise PluginHostError('GATEWAY_INVALID_RESPONSE', '企业云网关返回了无效的超算响应。', 502) from exc

        if response.status_code == 503:
            detail = payload.get('detail') if isinstance(payload, dict) else None
            msg = detail.get('message', str(detail)) if isinstance(detail, dict) else str(payload)
            raise RemoteDisconnected(msg)
        if response.status_code >= 400:
            detail = payload.get('detail') if isinstance(payload, dict) else {}
            code = detail.get('code', 'GATEWAY_HPC_ERROR') if isinstance(detail, dict) else 'GATEWAY_HPC_ERROR'
            msg = detail.get('message', '企业云网关拒绝了超算请求。') if isinstance(detail, dict) else str(detail)
            raise PluginHostError(code, msg, response.status_code)
        if isinstance(payload, dict) and isinstance(payload.get('account'), dict):
            update_cached_account(self.session_path, payload['account'])
        return payload

    def submit(self, directory: str | Path, indices: list[int], retry: bool = False, retry_id: str | None = None) -> dict:
        directory = Path(directory)
        plan = read(directory / 'plan.json')
        plan_sha = read(directory / 'integrity.json')['plan_sha256']
        if digest(plan) != plan_sha:
            raise PluginHostError('PLAN_INTEGRITY_FAILED', '本地冻结计划完整性校验不通过。', 409)
        indices = list(indices)
        if not indices or len(indices) != len(set(indices)) or any(type(i) is not int or not 0 <= i < len(plan['samples']) for i in indices):
            raise ValueError('Invalid sample indices')
        if retry and retry_id is None:
            raise ValueError('明确重试须携带新的 retry_id；重复点击复用同一标识。')

        limits = self.capabilities.get('slurm_limits') or {}
        resources = plan['execution']
        maximum = min(
            int(limits.get('maximum_array_tasks', 1000)),
            int(limits.get('maximum_pending_tasks', 8)),
            int(resources['slurm_parallelism']),
        )
        group_size = (len(indices) + maximum - 1) // maximum
        groups = [indices[i:i + group_size] for i in range(0, len(indices), group_size)]
        token = str(uuid5(
            UUID(plan['id']),
            digest({
                'indices': indices,
                'task_groups': groups,
                'retry': retry,
                'retry_id': str(UUID(retry_id)) if retry else None,
            }),
        ))
        folder = directory / 'submissions' / token
        folder.mkdir(parents=True, exist_ok=True)
        with locked(folder / 'client.lock'):
            saved = folder / 'submission.json'
            if saved.is_file() and read(saved).get('job_id'):
                return read(saved)

            inputs = {}
            attachments_b64 = {}
            if plan.get('schema_version') == 'cablesim.dataset-plan/1':
                for descriptor in plan['samples']:
                    cid = descriptor['case_id']
                    inputs[cid] = read(directory / 'inputs' / f'{cid}.json')
            else:
                for item in plan.get('attachments') or []:
                    name = item['name']
                    raw = (directory / 'inputs' / name).read_bytes()
                    attachments_b64[name] = base64.b64encode(raw).decode('ascii')

            try:
                payload = self._request_json(
                    'POST',
                    '/api/gateway/v1/hpc/jobs/submit',
                    json_body={
                        'plan': plan,
                        'plan_sha256': plan_sha,
                        'inputs': inputs,
                        'attachments_b64': attachments_b64,
                        'indices': indices,
                        'retry': retry,
                        'retry_id': retry_id,
                    },
                    timeout_s=180,
                )
                result = payload['submission']
                atomic(folder / 'submission.json', result)
                atomic(
                    directory / 'execution.json',
                    {
                        'state': result['state'],
                        'backend': 'slurm',
                        'gateway': self.gateway_url,
                        'token': token,
                        'job_id': result.get('job_id'),
                        'updated': utc_now(),
                        'error': result.get('message'),
                    },
                )
                return result
            except RemoteDisconnected as exc:
                atomic(
                    directory / 'execution.json',
                    {
                        'state': 'disconnected',
                        'backend': 'slurm',
                        'gateway': self.gateway_url,
                        'token': token,
                        'updated': utc_now(),
                        'error': str(exc),
                        'message': '企业云网关连接暂时中断；输入与预留已保留，恢复时按原提交标识查询，不重复提交。',
                    },
                )
                raise

    def poll(self, directory: str | Path, token: str) -> dict:
        directory = Path(directory)
        plan = read(directory / 'plan.json')
        sub_token = str(UUID(token))
        folder = directory / 'submissions' / sub_token
        folder.mkdir(parents=True, exist_ok=True)
        try:
            payload = self._request_json(
                'GET',
                f"/api/gateway/v1/hpc/jobs/{plan['id']}/submissions/{sub_token}/poll",
                timeout_s=90,
            )
            result = payload['accounting']
            atomic(folder / 'accounting.json', result)
            return result
        except RemoteDisconnected as exc:
            previous = read(directory / 'execution.json') if (directory / 'execution.json').is_file() else {}
            atomic(
                directory / 'execution.json',
                {
                    **previous,
                    'state': 'disconnected',
                    'backend': 'slurm',
                    'gateway': self.gateway_url,
                    'token': sub_token,
                    'updated': utc_now(),
                    'error': str(exc),
                },
            )
            raise

    def cancel(self, directory: str | Path, token: str) -> dict:
        directory = Path(directory)
        plan = read(directory / 'plan.json')
        sub_token = str(UUID(token))
        folder = directory / 'submissions' / sub_token
        folder.mkdir(parents=True, exist_ok=True)
        payload = self._request_json(
            'POST',
            f"/api/gateway/v1/hpc/jobs/{plan['id']}/submissions/{sub_token}/cancel",
            timeout_s=90,
        )
        accounting = payload['accounting']
        atomic(folder / 'cancellation.json', {'state': 'cancel_requested', 'token': sub_token, 'updated': utc_now()})
        if isinstance(accounting, dict) and 'accounting' in accounting:
            atomic(folder / 'accounting.json', accounting)
        return accounting

    def collect(self, directory: str | Path, token: str) -> dict:
        directory = Path(directory)
        plan = read(directory / 'plan.json')
        sub_token = str(UUID(token))
        folder = directory / 'submissions' / sub_token
        accounting = self.poll(directory, sub_token)
        if not accounting.get('terminal'):
            raise ValueError('作业尚未获得完整终态记账；保留远端结果并继续查询。')

        archive = folder / 'results.tar.gz'
        partial = folder / 'results.tar.gz.part'
        try:
            with build_cloud_http_client(
                self.gateway_url,
                timeout=httpx.Timeout(600, connect=15),
                transport=self.transport,
            ) as client:
                with client.stream(
                    'POST',
                    f"{self.gateway_url}/api/gateway/v1/hpc/jobs/{plan['id']}/submissions/{sub_token}/collect",
                    headers=self._headers(),
                ) as response:
                    if response.status_code == 503:
                        raise RemoteDisconnected('企业云网关回收超算结果暂时中断')
                    if response.status_code >= 400:
                        raw_err = response.read()
                        try:
                            detail = httpx.Response(response.status_code, content=raw_err).json().get('detail') or {}
                        except ValueError:
                            detail = {}
                        raise PluginHostError(
                            detail.get('code', 'GATEWAY_COLLECT_FAILED') if isinstance(detail, dict) else 'GATEWAY_COLLECT_FAILED',
                            detail.get('message', '从企业云网关下载超算结果失败。') if isinstance(detail, dict) else '下载超算结果失败。',
                            response.status_code,
                        )
                    expected = (response.headers.get('X-Artifact-SHA256') or '').strip()
                    if len(expected) != 64:
                        raise PluginHostError('GATEWAY_RESULT_UNSIGNED', '企业云网关未返回结果包 SHA-256 校验头。', 502)
                    hasher = sha256()
                    with partial.open('wb') as stream:
                        for chunk in response.iter_bytes():
                            hasher.update(chunk)
                            stream.write(chunk)
                    if hasher.hexdigest() != expected:
                        partial.unlink(missing_ok=True)
                        raise PluginHostError('RESULT_TRANSFER_DIGEST_MISMATCH', '下载的超算结果包摘要与网关封存值不一致。', 502)
                    partial.replace(archive)
        except (httpx.TimeoutException, httpx.HTTPError) as exc:
            partial.unlink(missing_ok=True)
            raise RemoteDisconnected(str(exc)) from exc

        replica = directory / 'replicas' / sub_token
        replica.mkdir(parents=True, exist_ok=True)
        total_size = 0
        entries = 0
        with tarfile.open(archive, 'r|gz') as bundle:
            for entry in bundle:
                total_size += entry.size
                entries += 1
                path = (replica / entry.name).resolve()
                if not entry.isfile() or not path.is_relative_to(replica.resolve()):
                    raise ValueError('远端结果含非法路径或非普通文件；原作业与结果保留，尚未导入。')
                if entry.size > 512 * 1024 * 1024 or total_size > 2 * 1024 * 1024 * 1024 or entries > 4096:
                    raise ValueError('远端结果超过回收容量（单文件 512 MiB、总计 2 GiB、4096 项）；原作业与结果保留，尚未导入。')
                path.parent.mkdir(parents=True, exist_ok=True)
                with bundle.extractfile(entry) as source, path.open('wb') as target:
                    shutil.copyfileobj(source, target, length=1024 * 1024)

        if plan.get('schema_version') in ('cablesim.native-test-plan/1', 'cablesim.remote-run-plan/1'):
            if plan.get('case_array'):
                result = {'accounting': accounting, 'evidence': str(replica / 'raw'), 'array': True}
                atomic(folder / 'collection.json', result)
                return result
            status = replica / 'raw/status.json'
            result = {
                'status': read(status) if status.is_file() else {'state': 'missing_test_result'},
                'accounting': accounting,
                'evidence': str(replica / 'raw'),
            }
            atomic(folder / 'collection.json', result)
            return result

        imported = 0
        replicated = 0
        for index in accounting['request']['indices']:
            descriptor = plan['samples'][index]
            sample_id = descriptor['case_id']
            path = replica / 'samples' / (sample_id + '.json')
            row = read(path) if path.is_file() else None
            if row is None or row['status'] in ('pending', 'running', 'interrupted'):
                group = next(i for i, g in enumerate(accounting['request']['task_groups']) if index in g)
                allocation = next((r for r in accounting['accounting'] if r['JobID'] == accounting['job_id'] + '_' + str(group)), {})
                state = allocation.get('State', 'UNKNOWN')
                failed_sample(
                    directory,
                    index,
                    'slurm',
                    'SLURM_' + state.split()[0],
                    '远端作业已结束但样本没有完整结果；输入及已有证据保留，请明确重试。',
                    allocation,
                )
                continue
            row = verify_row(row, replica)
            sample = read(directory / 'inputs' / (sample_id + '.json'))
            if row['dataset_id'] != plan['id'] or row['case_sha256'] != digest(sample['case']) or row['method'] != plan['method']:
                raise ValueError('REMOTE_INPUT_BINDING_MISMATCH')
            target = directory / 'samples' / (sample_id + '.json')
            with locked(directory / 'locks' / (sample_id + '.lock')):
                existing = read(target) if target.is_file() else None
                if existing and existing['status'] not in ('running', 'interrupted', 'pending') and not accounting['request'].get('retry'):
                    replicated += 1
                    continue
                if existing and existing['status'] in ('succeeded', 'running'):
                    replicated += 1
                    continue
                original = row['row_sha256']
                row.pop('row_sha256')
                if row.get('raw_result'):
                    source = replica / row['raw_result']
                    destination = directory / 'raw' / (sub_token + '-' + source.name)
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(source, destination)
                    row['raw_result'] = destination.relative_to(directory).as_posix()
                row['imported_from'] = {'submission_token': sub_token, 'original_row_sha256': original}
                row['row_sha256'] = digest(row)
                atomic(target, row)
                imported += 1

        details = {'sha256': expected, 'size_bytes': archive.stat().st_size}
        atomic(folder / 'collection.json', {'imported': imported, 'replicas': replicated, 'archive': details, 'updated': utc_now()})
        atomic(
            directory / 'execution.json',
            {
                'state': 'completed',
                'backend': 'slurm',
                'gateway': self.gateway_url,
                'token': sub_token,
                'updated': utc_now(),
                'job_id': accounting['job_id'],
                'imported': imported,
                'replicas': replicated,
                'actual_cpu_seconds': accounting['actual_cpu_seconds'],
            },
        )
        return {'imported': imported, 'replicas': replicated, 'accounting': accounting}
