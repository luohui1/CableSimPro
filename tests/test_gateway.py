"""End-to-end and security regression tests for Enterprise Cloud Gateway and desktop proxy."""
from __future__ import annotations

import asyncio
import base64
from copy import deepcopy
import gzip
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tarfile
from types import SimpleNamespace
from uuid import uuid4

from fastapi import HTTPException
from fastapi.testclient import TestClient
import httpcore
import httpx
import pytest

from backend.domain.migration import convert
from backend.gateway import GatewayStore, create_gateway_app
from backend.gateway.server import GatewayBoundaryMiddleware, estimate_submission_seconds
from backend.gateway.store import GatewayError
from backend.gateway.upstream import SafeAsyncOutboundBackend, SafeOutboundBackend
from backend.harness.contracts import ModelSettingsTest, ModelSettingsUpdate
from backend.harness.model_settings import ModelSettings
from backend.harness.providers import OpenAICompatibleProvider
from backend.kernel import datasheet_provider, hpc_run_worker
from backend.kernel.batch_budget import BudgetExceeded
from backend.kernel.batch_files import atomic, atomic_private, digest, encoded, read
from backend.kernel.batch_runtime import freeze_runtime
from backend.kernel.batch_slurm import RemoteDisconnected
from backend.kernel.cloud_account import (
    CLOUD_SERVICE_NAME,
    CloudAccountService,
    CloudCapabilities,
    CloudLoginRequest,
    cloud_session_path,
    update_cached_account,
    validate_gateway_url,
)
from backend.kernel.hpc_executor import HpcExecutor, request_digest
from backend.main import create_app
from backend.plugin_host.registry import Registry
from backend.schemas import Scenario
from scripts import gateway_admin

ROOT = Path(__file__).resolve().parents[1]


def make_sync_asgi_transport(app) -> httpx.MockTransport:
    client = TestClient(app)

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.raw_path.decode('ascii')
        headers = {k: v for k, v in request.headers.items() if k.lower() not in ('host', 'content-length')}
        resp = client.request(request.method, path, content=request.content, headers=headers)
        return httpx.Response(resp.status_code, headers=dict(resp.headers), content=resp.content)

    return httpx.MockTransport(handler)


def test_cloud_capabilities_do_not_invent_hpc_partition():
    assert CloudCapabilities(hpc_available=False, ai_available=False, ocr_available=False).hpc_partition == ''
    assert CloudAccountService._project_capabilities({}).hpc_partition == ''
    assert CloudAccountService._project_capabilities({'hpc_partition': 'dg-real'}).hpc_partition == 'dg-real'


class FakeSlurmBackend:
    """In-memory fake for Slurm SSH backend running behind Enterprise Cloud Gateway."""

    def __init__(self, profile: dict, _ledger_path: Path):
        self.profile = profile
        self.root = profile['remote_root'].rstrip('/')
        self.submitted: list[dict] = []
        self.cancelled: list[str] = []
        self.collect_calls: list[tuple] = []
        self._archives: dict[str, tuple[bytes, str]] = {}

    def submit(self, directory: Path, indices: list[int], retry: bool = False, retry_id: str | None = None) -> dict:
        plan = read(directory / 'plan.json')
        assert (directory / 'runtime/runtime-manifest.json').is_file()
        token, _ = estimate_submission_seconds(
            {**plan, '_retry_flag': retry, '_retry_id': retry_id},
            indices,
            self.profile,
        )
        folder = directory / 'submissions' / token
        folder.mkdir(parents=True, exist_ok=True)
        result = {'state': 'submitted', 'token': token, 'job_id': '908100'}
        atomic(folder / 'submission.json', result)
        self.submitted.append({
            'directory': directory,
            'remote_root': self.root,
            'plan': plan,
            'token': token,
            'indices': indices,
        })
        self.build_valid_research_archive(plan, token)
        return result

    def poll(self, directory: Path, token: str) -> dict:
        plan = read(directory / 'plan.json')
        sub_file = directory / 'submissions' / token / 'submission.json'
        job_id = str(read(sub_file).get('job_id') or '908100') if sub_file.is_file() else '908100'
        is_cancelled = token in self.cancelled
        return {
            'job_id': job_id,
            'terminal': True,
            'actual_cpu_seconds': 180 if is_cancelled else 720,
            'updated': '2026-12-06T12:00:00+00:00',
            'request': {'indices': [0], 'task_groups': [[0]], 'retry': False},
            'accounting': [{'JobID': f'{job_id}_0', 'State': 'CANCELLED' if is_cancelled else 'COMPLETED', 'CPUTimeRAW': '720'}],
            'plan_id': plan['id'],
            'token': token,
        }

    def cancel(self, directory: Path, token: str) -> dict:
        self.cancelled.append(token)
        return self.poll(directory, token)

    def call(self, action: str, remote_root: str, archive_target: str, *extra):
        assert action == 'collect'
        assert len(extra) == 2 and extra[0] == '--token'
        sub_token = extra[1]
        self.collect_calls.append((remote_root, archive_target, sub_token))
        _, sha = self._archives[sub_token]
        return {'path': archive_target, 'sha256': sha}

    def download(self, remote_source: str, destination: Path, expected_sha: str) -> None:
        sub_token = remote_source.rsplit('results-', 1)[-1].removesuffix('.tar.gz')
        raw_bytes, _ = self._archives[sub_token]
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(raw_bytes)
        assert sha256(destination.read_bytes()).hexdigest() == expected_sha

    def build_valid_research_archive(self, plan: dict, sub_token: str) -> None:
        manifest = plan['plugin_manifest']
        cap = next(c for c in manifest['capabilities'] if c['id'] == plan['capability'])
        run_id = 'gateway-run-001'
        run_result = {
            'run_id': run_id,
            'plugin_id': plan['plugin_id'],
            'plugin_version': manifest['version'],
            'capability': plan['capability'],
            'method_version': cap['method_version'],
            'request_sha256': request_digest(plan, run_id),
            'environment': {'python': '3.12.0', 'slurm_node': 'dg83-node01'},
            'cases': [
                {
                    'case_id': plan['cases'][0]['case_id'],
                    'status': 'succeeded',
                    'results': [],
                    'artifacts': {},
                    'artifact_digests': {},
                    'warnings': [],
                }
            ],
        }
        gz_bytes = gzip.compress(json.dumps(run_result, ensure_ascii=False, sort_keys=True).encode('utf-8'))
        status = {
            'state': 'completed',
            'plan_sha256': digest(plan),
            'runtime_sha256': plan['runtime_sha256'],
            'result_sha256': sha256(gz_bytes).hexdigest(),
        }
        status_bytes = json.dumps(status, ensure_ascii=False, sort_keys=True).encode('utf-8')
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode='w:gz') as tar:
            for name, raw in (('raw/run-result.json.gz', gz_bytes), ('raw/status.json', status_bytes)):
                info = tarfile.TarInfo(name=name)
                info.size = len(raw)
                tar.addfile(info, io.BytesIO(raw))
        archive_bytes = buf.getvalue()
        self._archives[sub_token] = (archive_bytes, sha256(archive_bytes).hexdigest())


def _build_remote_research_plan(
    *,
    plan_id: str | None = None,
    plugin_id: str = 'cablesim.simulation',
    capability: str = 'sheath-losses',
    cases: list[dict] | None = None,
    samples: list[dict] | None = None,
    case_array: bool = False,
    runtime_sha: str | None = None,
) -> tuple[dict, str]:
    plugin = Registry(ROOT / 'plugins', plugin_id=plugin_id).get(plugin_id)
    manifest = plugin.manifest.model_dump(mode='json', by_alias=True)
    if runtime_sha is None:
        from backend.gateway.server import _compute_expected_runtime_sha256
        runtime_sha = _compute_expected_runtime_sha256(plugin, ROOT)
    effective_cases = cases if cases is not None else [
        {'case_id': 'c1', 'input': {'schema_version': 'cablesim.domain/1'}, 'parameters': {}}
    ]
    effective_samples = samples if samples is not None else (
        [{'case_id': c['case_id']} for c in effective_cases] if case_array else [{'case_id': 'research-run'}]
    )
    plan = {
        'schema_version': 'cablesim.remote-run-plan/1',
        'id': plan_id or str(uuid4()),
        'request_identity': 'a' * 64,
        'operation_id': str(uuid4()),
        'research_context': {},
        'plugin_id': plugin_id,
        'capability': capability,
        'phase': 'run',
        'plugin_manifest': manifest,
        'runtime_sha256': runtime_sha,
        'cases': effective_cases,
        'reuse_artifacts': None,
        'attachments': [],
        'timeout_s': 60,
        'samples': effective_samples,
        'case_array': case_array,
        'execution': {
            'backend': 'slurm',
            'slurm_parallelism': max(1, len(effective_samples)),
            'slurm_wall_seconds': 180,
            'sample_timeout_s': 90,
            'slurm_memory_mb': 1024,
        },
    }
    return plan, digest(plan)


def _run_offline_engineering_workflows(client: TestClient) -> None:
    """Complete a real local ampacity study run, delivery report export, and cable model standard check."""
    # 1. Local ampacity calculation (cablesim.iec60287 :: reference-rating) + delivery report export.
    ws = client.post('/api/workspaces', json={})
    assert ws.status_code == 201, ws.text
    wid = ws.json()['id']
    root = f'/api/workspaces/{wid}'

    methods = client.get('/api/methods').json()
    iec = next(m for m in methods if m['method']['plugin_id'] == 'cablesim.iec60287')
    assert iec['execution_policy']['backend'] == 'local'

    sample = client.get('/api/examples/iec').json()['input']
    study_def = {
        'expected_revision': 1,
        'title': '离线载流量与报告回归',
        'input_source': 'study',
        'method_input': sample,
        'method': {**iec['method'], 'capability': 'reference-rating'},
    }
    created_study = client.post(f'{root}/studies', json=study_def)
    assert created_study.status_code == 201, created_study.text
    sid = created_study.json()['id']
    sroot = f'{root}/studies/{sid}'

    preflight = client.get(f'{sroot}/preflight', params={'expected_revision': 1, 'expected_study_revision': 1})
    assert preflight.status_code == 200, preflight.text
    lock_digest = preflight.json()['lock_digest']

    run_resp = client.post(
        f'{sroot}/runs',
        json={
            'expected_revision': 1,
            'expected_study_revision': 1,
            'scope_acknowledged': True,
            'lock_digest': lock_digest,
            'request_id': str(uuid4()),
        },
    )
    assert run_resp.status_code in (200, 201), run_resp.text
    run_data = run_resp.json()
    assert run_data['status'] == 'succeeded'
    ampacity_row = next(
        r for r in run_data['output']['cases'][0]['results']
        if r['key'] == 'ampacity' and r['status'] == 'available'
    )
    assert ampacity_row['value'] > 100.0

    delivery = client.post(
        f'{root}/deliveries/current',
        json={'run_ids': [run_data['id']], 'request_id': str(uuid4())},
    )
    assert delivery.status_code == 201, delivery.text
    delivery_id = delivery.json()['id']
    exported_file = client.get(f'{root}/deliveries/{delivery_id}/file')
    assert exported_file.status_code == 200
    assert exported_file.headers['x-artifact-sha256'] == delivery.json()['digest']
    pdf_match = re.search(r'data:application/pdf;base64,([^"\']+)', delivery.json()['html'])
    assert pdf_match is not None
    assert base64.b64decode(pdf_match.group(1), validate=True).startswith(b'%PDF-')

    # 2. Local cable model standard & specification check (cablesim.standard-check / type specification).
    models = client.get('/api/design/cable-models').json()
    target_model = next(m for m in models if m['id'] == 'system.specification-yjv22-300')
    tw = client.post(
        '/api/design/type-workspaces',
        json={'model_id': target_model['id'], 'content_sha256': target_model['content_sha256']},
    )
    assert tw.status_code in (200, 201), tw.text
    tw_id = tw.json()['id']

    from frontend.scripts.engineering_resources import bind_demo_resources

    def call_host(path: str, method: str = 'GET', body=None):
        resp = client.request(method, path, json=body)
        assert resp.status_code < 400, resp.text
        return resp.json()

    bind_demo_resources(call_host, tw_id, 'mv')
    refreshed_tw = client.get(f'/api/workspaces/{tw_id}').json()
    generated = client.post(
        f'/api/types/{tw_id}/specification/generate',
        json={
            'expected_revision': refreshed_tw['revision'],
            'request_id': str(uuid4()),
            'scope_acknowledged': True,
        },
    )
    assert generated.status_code == 200, generated.text
    assert generated.json()['status'] == 'generated', generated.text
    spec_view = client.get(f'/api/types/{tw_id}/specification').json()
    assert len(spec_view['payload']['results']) >= 3


def test_gateway_admin_cli_account_lifecycle_and_lock_free_pbkdf2(tmp_path: Path, capsys, monkeypatch):
    db_file = tmp_path / 'gateway.sqlite'
    assert gateway_admin.main([
        '--database', str(db_file),
        'create-user', '--username', 'tester01', '--password', 'StrongPass123',
        '--display-name', '电缆厂技术部', '--days', '15', '--hpc-hours', '20', '--ai-calls', '5',
    ]) == 0
    created = json.loads(capsys.readouterr().out)
    assert created['username'] == 'tester01'
    assert created['hpc_limit_core_hours'] == 20.0
    assert created['ai_limit_calls'] == 5
    assert b'StrongPass123' not in db_file.read_bytes()

    assert gateway_admin.main(['--database', str(db_file), 'list-users']) == 0
    listed = json.loads(capsys.readouterr().out)
    assert len(listed) == 1 and listed[0]['username'] == 'tester01'

    store = GatewayStore(db_file)
    # Verify PBKDF2 executes outside any write transaction and failed password never takes a write lock.
    write_tx_count = 0
    orig_tx = store.transaction

    def spy_tx(write: bool = True):
        nonlocal write_tx_count
        if write:
            write_tx_count += 1
        return orig_tx(write=write)

    monkeypatch.setattr(store, 'transaction', spy_tx)
    with pytest.raises(GatewayError) as bad_pw:
        store.authenticate('tester01', 'WrongPassword999')
    assert bad_pw.value.code == 'AUTH_INVALID'
    assert write_tx_count == 0

    auth = store.authenticate('tester01', 'StrongPass123')
    assert write_tx_count == 1
    assert auth['token'].encode('utf-8') not in db_file.read_bytes()
    verified = store.verify_token(auth['token'])
    assert verified['display_name'] == '电缆厂技术部'

    assert gateway_admin.main(['--database', str(db_file), 'disable-user', '--username', 'tester01']) == 0
    capsys.readouterr()
    with pytest.raises(GatewayError) as exc:
        store.verify_token(auth['token'])
    assert exc.value.code in ('SESSION_INVALID', 'ACCOUNT_DISABLED')


def test_offline_core_workflows_signed_out_and_signed_in_gateway_down(tmp_path: Path, monkeypatch):
    """Cover Issue 8 & Non-blocking 1: local ampacity, PDF export, and model standard check both signed-out and signed-in offline."""
    monkeypatch.delenv('MISTRAL_API_KEY', raising=False)
    monkeypatch.delenv('CABLESIM_DATASHEET_API_KEY', raising=False)
    monkeypatch.delenv('CABLESIM_DATASHEET_BASE_URL', raising=False)
    monkeypatch.delenv('CABLESIM_GATEWAY_URL', raising=False)

    def unreachable_transport(_req: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError('gateway offline')

    # Group A: Never signed in, gateway completely unreachable.
    db_signed_out = tmp_path / 'signed-out/engineering.sqlite'
    app_out = create_app(db_signed_out)
    app_out.state.research.executor.profile = tmp_path / 'no-local-hpc.json'
    app_out.state.batches.profile = tmp_path / 'no-local-hpc.json'
    app_out.state.cloud_account.transport = httpx.MockTransport(unreachable_transport)

    with TestClient(app_out) as client:
        openapi = client.get('/openapi.json').json()
        assert '/api/cloud-account' in openapi['paths']
        assert client.get('/api/health', headers={'Host': 'evil.example.com'}).status_code == 403
        assert client.get('/api/cloud-account').json()['status'] == 'signed_out'

        harness = app_out.state.harness
        cloud_ops = [card for _, card, _ in harness.platform.catalog().values() if card['path'].startswith('/api/cloud-account')]
        assert len(cloud_ops) == 3 and all(card['mode'] == 'human' for card in cloud_ops)

        login_res = client.post('/api/cloud-account/login', json={
            'gateway_url': 'https://gateway.example.com',
            'username': 'engineer01',
            'password': 'Password123',
        })
        assert login_res.status_code == 503
        assert login_res.json()['detail']['code'] == 'GATEWAY_UNREACHABLE'
        assert not (db_signed_out.parent / 'cloud-session.json').exists()

        _run_offline_engineering_workflows(client)

    # Group B: Signed in while gateway advertised overbroad remote_plugins (including local plugins!), then gateway goes offline.
    hpc_profile = tmp_path / 'gw-overbroad-hpc.json'
    atomic(hpc_profile, {
        'cluster_name': '测试超算集群',
        'ssh_alias': 'scnet',
        'partition': 'dg83',
        'remote_root': '/work/cablesim/jobs',
        'python': '/work/env/bin/python',
        # Misconfigured/malicious gateway advertising local/either plugins alongside slurm plugins:
        'remote_plugins': [
            'cablesim.iec60287',
            'cablesim.thermal-network',
            'cablesim.standard-check',
            'cablesim.hybrid-rating',
            'cablesim.simulation',
        ],
    })
    gw_app = create_gateway_app(tmp_path / 'gw.sqlite', hpc_profile=hpc_profile, jobs_root=tmp_path / 'gw-jobs')
    gw_app.state.store.create_account('offline_eng', 'OfflinePass123', hpc_core_hours=20.0, ai_calls=50)
    online_transport = make_sync_asgi_transport(gw_app)

    db_signed_in = tmp_path / 'signed-in/engineering.sqlite'
    app_in = create_app(db_signed_in)
    app_in.state.research.executor.profile = tmp_path / 'no-local-hpc.json'
    app_in.state.batches.profile = tmp_path / 'no-local-hpc.json'
    app_in.state.cloud_account.transport = online_transport

    with TestClient(app_in) as client:
        logged = client.post('/api/cloud-account/login', json={
            'gateway_url': 'https://gw.cablesim.example.com',
            'username': 'offline_eng',
            'password': 'OfflinePass123',
        })
        assert logged.status_code == 200 and logged.json()['status'] == 'signed_in'

        # Verify Issue 8: desktop filters routing strictly by local plugin contract (solver == 'slurm').
        exec_in = app_in.state.research.executor
        assert exec_in.required('cablesim.iec60287', 'steady-rating') is False
        assert exec_in.required('cablesim.thermal-network', 'steady-rating') is False
        assert exec_in.required('cablesim.standard-check', 'dimensions') is False
        assert exec_in.required('cablesim.hybrid-rating', 'steady-rating') is False
        assert exec_in.required('cablesim.hybrid-rating', 'training-sample') is True
        assert exec_in.required('cablesim.simulation', 'sheath-losses') is True
        prof = client.get('/api/hpc/profile').json()
        assert prof['remote_plugins'] == ['cablesim.simulation']
        assert prof['remote_capabilities'] == {
            'cablesim.hybrid-rating': ['physics-comparison', 'train-model', 'training-sample']
        }

        # Now disconnect the gateway completely!
        offline = httpx.MockTransport(unreachable_transport)
        app_in.state.cloud_account.transport = offline
        app_in.state.research.executor.gateway_transport = offline
        app_in.state.batches.gateway_transport = offline

        status_offline = client.get('/api/cloud-account?refresh=true').json()
        assert status_offline['status'] == 'signed_in'
        assert status_offline['gateway_reachable'] is False

        # Local ampacity, PDF delivery export, and model standard check all complete offline!
        _run_offline_engineering_workflows(client)


def test_desktop_login_and_datasheet_ai_proxy_with_idempotency_and_quota(tmp_path: Path, monkeypatch):
    monkeypatch.delenv('MISTRAL_API_KEY', raising=False)
    monkeypatch.delenv('CABLESIM_DATASHEET_BASE_URL', raising=False)
    monkeypatch.delenv('CABLESIM_DATASHEET_API_KEY', raising=False)
    monkeypatch.setenv('GATEWAY_AI_API_KEY', 'server-only-ai-secret-key')
    monkeypatch.setenv('GATEWAY_OCR_API_KEY', 'server-only-ocr-secret-key')

    upstream_calls = []

    def mock_upstream(request: httpx.Request) -> httpx.Response:
        upstream_calls.append((str(request.url), request.headers['Authorization']))
        if str(request.url).endswith('/ocr'):
            assert request.headers['Authorization'] == 'Bearer server-only-ocr-secret-key'
            return httpx.Response(200, json={
                'model': 'mistral-ocr-4-1',
                'pages': [{'blocks': [{'text': '300', 'bbox': [10, 10, 50, 20]}]}],
                'usage_info': {'pages_processed': 1},
            })
        assert request.headers['Authorization'] == 'Bearer server-only-ai-secret-key'
        return httpx.Response(200, json={
            'model': 'mistral-medium-2604',
            'choices': [{'message': {'content': '{"candidates":[],"issues":[]}'}}],
            'usage': {'prompt_tokens': 120, 'completion_tokens': 30},
        })

    gw_db = tmp_path / 'gw.sqlite'
    gw_app = create_gateway_app(
        gw_db,
        hpc_profile=tmp_path / 'missing-hpc.json',
        jobs_root=tmp_path / 'gw-jobs',
        ai_transport=httpx.MockTransport(mock_upstream),
    )
    gw_app.state.store.create_account('trial01', 'TrialPass999', hpc_core_hours=10.0, ai_calls=2)
    asgi_transport = make_sync_asgi_transport(gw_app)

    desktop_db = tmp_path / 'desktop/engineering.sqlite'
    cloud_service = CloudAccountService(desktop_db, transport=asgi_transport)
    assert cloud_service.status().status == 'signed_out'
    assert datasheet_provider.configuration(cloud_service.session_file)['available'] is False

    logged_in = cloud_service.login(CloudLoginRequest(
        gateway_url='https://gw.cablesim.example.com',
        username='trial01',
        password='TrialPass999',
    ))
    assert logged_in.status == 'signed_in'
    assert logged_in.account is not None and logged_in.account.ai_remaining_calls == 2

    raw_session_text = cloud_service.session_file.read_text('utf-8')
    assert cloud_service.session_file == desktop_db.parent / 'cloud-session.json'
    assert 'TrialPass999' not in raw_session_text
    assert 'server-only-ai-secret-key' not in raw_session_text
    assert 'server-only-ocr-secret-key' not in raw_session_text

    provider = datasheet_provider.configuration(cloud_service.session_file)
    assert provider['available'] is True
    assert provider['service'] == CLOUD_SERVICE_NAME
    assert 'server-only' not in json.dumps(provider)

    # Call 1 + idempotent replay with same request_id & same body -> 1 upstream call, 1 unit charged.
    reply1, _ = datasheet_provider.completion(
        provider, 'extract cable data', 'req-same-001', transport=asgi_transport, session_path=cloud_service.session_file
    )
    reply2, _ = datasheet_provider.completion(
        provider, 'extract cable data', 'req-same-001', transport=asgi_transport, session_path=cloud_service.session_file
    )
    assert reply1 == reply2 == '{"candidates":[],"issues":[]}'
    assert len(upstream_calls) == 1

    # Reusing the same Idempotency-Key with a DIFFERENT prompt/body must fail with 409 IDEMPOTENCY_KEY_CONFLICT!
    with pytest.raises(HTTPException) as conflict_exc:
        datasheet_provider.completion(
            provider, 'different tampered prompt', 'req-same-001', transport=asgi_transport, session_path=cloud_service.session_file
        )
    assert conflict_exc.value.detail['code'] == 'IDEMPOTENCY_KEY_CONFLICT'

    refreshed = cloud_service.status(refresh=True)
    assert refreshed.account is not None and refreshed.account.ai_used_calls == 1

    # Call 2 (single-image OCR) reserves & settles 1 unit, consuming the 2nd and final quota unit.
    ocr_resp, _ = datasheet_provider.request(
        provider,
        {'model': 'mistral-ocr-4-1', 'document': {'type': 'image_url', 'image_url': 'data:image/png;base64,AA=='}},
        'req-ocr-002',
        ocr=True,
        transport=asgi_transport,
        session_path=cloud_service.session_file,
    )
    assert len(ocr_resp['pages']) == 1

    # Call 3 exceeds the 2-call quota and returns HTTP 403 with AI_QUOTA_EXCEEDED in Chinese.
    with pytest.raises(HTTPException) as quota_exc:
        datasheet_provider.completion(
            provider, 'over quota call', 'req-003', transport=asgi_transport, session_path=cloud_service.session_file
        )
    assert quota_exc.value.status_code == 403
    assert quota_exc.value.detail['code'] == 'AI_QUOTA_EXCEEDED'
    assert '额度已用尽' in quota_exc.value.detail['message']

    desktop_app = create_app(desktop_db)
    desktop_app.state.cloud_account.transport = asgi_transport
    with TestClient(desktop_app) as client:
        res = client.get('/api/cloud-account')
        assert res.status_code == 200 and res.json()['status'] == 'signed_in'
        out = client.post('/api/cloud-account/logout')
        assert out.status_code == 200 and out.json()['status'] == 'signed_out'


def test_ai_and_ocr_transactional_concurrency_bounded_pages_and_stream_json_settlement(tmp_path: Path, monkeypatch):
    """Cover Issue 3 & Issue 11: concurrent quota race, in-flight idempotency, bounded OCR pages, stream JSON fallback, non-blocking async."""
    monkeypatch.setenv('GATEWAY_AI_BASE_URL', 'https://opencode.ai/inference/openai/v1')
    monkeypatch.setenv('GATEWAY_AI_API_KEY', 'sk-ai-secret-1111')
    monkeypatch.setenv('GATEWAY_AI_MODEL', 'deepseek-v4.1-flash')
    monkeypatch.setenv('GATEWAY_OCR_BASE_URL', 'https://api.mistral.ai/v1')
    monkeypatch.setenv('GATEWAY_OCR_API_KEY', 'sk-ocr-secret-2222')
    monkeypatch.setenv('GATEWAY_OCR_MODEL', 'mistral-ocr-4-1')

    gate = asyncio.Event()
    entered = asyncio.Event()
    upstream_hits = 0

    class AsyncSlowTransport(httpx.AsyncBaseTransport):
        async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
            nonlocal upstream_hits
            upstream_hits += 1
            await request.aread()
            body = json.loads(request.content.decode('utf-8'))
            if str(request.url).endswith('/ocr'):
                requested_pages = body.get('pages') or [0]
                actual = min(len(requested_pages), 2)
                return httpx.Response(200, json={
                    'model': body['model'],
                    'pages': [{'blocks': [{'text': f'p{i}'}]} for i in range(actual)],
                    'usage_info': {'pages_processed': actual},
                })
            if body.get('messages', [{}])[0].get('content') == 'slow':
                entered.set()
                await gate.wait()
            # Even when stream=True is requested, test plain JSON fallback when content == 'json-fallback'!
            return httpx.Response(200, json={
                'model': body['model'],
                'choices': [{'message': {'content': 'ok'}}],
                'usage': {'prompt_tokens': 10, 'completion_tokens': 5},
            })

    gw_app = create_gateway_app(
        tmp_path / 'gw-race.sqlite',
        hpc_profile=tmp_path / 'no-hpc.json',
        jobs_root=tmp_path / 'jobs',
        ai_transport=AsyncSlowTransport(),
    )
    gw_app.state.store.create_account('raceuser', 'RacePass123', ai_calls=1)
    gw_app.state.store.create_account('ocruser', 'RacePass123', ai_calls=4)
    race_token = gw_app.state.store.authenticate('raceuser', 'RacePass123')['token']
    ocr_token = gw_app.state.store.authenticate('ocruser', 'RacePass123')['token']

    async def exercise_concurrency():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=gw_app), base_url='https://gw.local') as ac:
            # 1. Start 1 slow request holding raceuser's ONLY quota unit (ai_calls=1).
            t1 = asyncio.create_task(ac.post(
                '/api/gateway/v1/ai/v1/chat/completions',
                headers={'Authorization': f'Bearer {race_token}', 'Idempotency-Key': 'idem-slow-1'},
                json={'messages': [{'role': 'user', 'content': 'slow'}]},
            ))
            await entered.wait()

            # 2. Issue 11: While slow upstream is pending on the single event loop, health/auth/me respond immediately!
            h = await asyncio.wait_for(ac.get('/api/gateway/v1/health'), timeout=2.0)
            assert h.status_code == 200
            me_res = await asyncio.wait_for(
                ac.get('/api/gateway/v1/auth/me', headers={'Authorization': f'Bearer {ocr_token}'}),
                timeout=2.0,
            )
            assert me_res.status_code == 200

            # 3. Issue 3: Same Idempotency-Key while first request is still in-flight -> 409 IDEMPOTENCY_IN_PROGRESS (no extra upstream hit!).
            dup = await ac.post(
                '/api/gateway/v1/ai/v1/chat/completions',
                headers={'Authorization': f'Bearer {race_token}', 'Idempotency-Key': 'idem-slow-1'},
                json={'messages': [{'role': 'user', 'content': 'slow'}]},
            )
            assert dup.status_code == 409 and dup.json()['detail']['code'] == 'IDEMPOTENCY_IN_PROGRESS'

            # 4. Issue 3: Concurrent second request with a different key for raceuser's last unit -> 403 AI_QUOTA_EXCEEDED upfront!
            over = await ac.post(
                '/api/gateway/v1/ai/v1/chat/completions',
                headers={'Authorization': f'Bearer {race_token}', 'Idempotency-Key': 'idem-second'},
                json={'messages': [{'role': 'user', 'content': 'fast'}]},
            )
            assert over.status_code == 403 and over.json()['detail']['code'] == 'AI_QUOTA_EXCEEDED'
            assert upstream_hits == 1

            gate.set()
            r1 = await t1
            assert r1.status_code == 200

            # 5. OCR bounded page validation & reservation (ocruser has 4 calls).
            unbounded_pdf = await ac.post(
                '/api/gateway/v1/ai/v1/ocr',
                headers={'Authorization': f'Bearer {ocr_token}'},
                json={'document': {'type': 'document_url', 'document_url': 'https://docs.example.com/cable.pdf'}},
            )
            assert unbounded_pdf.status_code == 422 and unbounded_pdf.json()['detail']['code'] == 'OCR_PAGES_REQUIRED'

            too_many_pages = await ac.post(
                '/api/gateway/v1/ai/v1/ocr',
                headers={'Authorization': f'Bearer {ocr_token}'},
                json={
                    'document': {'type': 'document_url', 'document_url': 'https://docs.example.com/cable.pdf'},
                    'pages': list(range(25)),
                },
            )
            assert too_many_pages.status_code == 422 and too_many_pages.json()['detail']['code'] == 'OCR_PAGE_LIMIT_EXCEEDED'

            # Requesting 5 pages when ocruser only has 4 calls -> rejected BEFORE calling upstream!
            hits_before = upstream_hits
            over_pages = await ac.post(
                '/api/gateway/v1/ai/v1/ocr',
                headers={'Authorization': f'Bearer {ocr_token}'},
                json={
                    'document': {'type': 'document_url', 'document_url': 'https://docs.example.com/cable.pdf'},
                    'pages': [0, 1, 2, 3, 4],
                },
            )
            assert over_pages.status_code == 403 and over_pages.json()['detail']['code'] == 'AI_QUOTA_EXCEEDED'
            assert upstream_hits == hits_before

            # Requesting 3 pages reserves 3 units; upstream returns 2 processed pages -> settles original row to 2 units!
            ok_ocr = await ac.post(
                '/api/gateway/v1/ai/v1/ocr',
                headers={'Authorization': f'Bearer {ocr_token}', 'Idempotency-Key': 'ocr-bounded-1'},
                json={
                    'document': {'type': 'document_url', 'document_url': 'https://docs.example.com/cable.pdf'},
                    'pages': [0, 1, 2],
                },
            )
            assert ok_ocr.status_code == 200
            usage = gw_app.state.store.account_usage('ocruser')
            assert usage['account']['ai_used_calls'] == 2
            assert usage['account']['ai_remaining_calls'] == 2
            assert len(usage['ai_calls']) == 1 and usage['ai_calls'][0]['units'] == 2

            # 6. Stream request (stream=True) receiving plain application/json settles original reservation directly!
            stream_json = await ac.post(
                '/api/gateway/v1/ai/v1/chat/completions',
                headers={'Authorization': f'Bearer {ocr_token}', 'Idempotency-Key': 'stream-json-1'},
                json={'stream': True, 'messages': [{'role': 'user', 'content': 'json-fallback'}]},
            )
            assert stream_json.status_code == 200
            usage2 = gw_app.state.store.account_usage('ocruser')
            assert usage2['account']['ai_used_calls'] == 3
            assert len(usage2['ai_calls']) == 2

            # Replaying the settled stream-JSON request returns cached JSON with 0 extra upstream hits!
            hits_before_replay = upstream_hits
            replayed = await ac.post(
                '/api/gateway/v1/ai/v1/chat/completions',
                headers={'Authorization': f'Bearer {ocr_token}', 'Idempotency-Key': 'stream-json-1'},
                json={'stream': True, 'messages': [{'role': 'user', 'content': 'json-fallback'}]},
            )
            assert replayed.status_code == 200 and replayed.headers.get('X-CableSim-Idempotent-Replay') == 'true'
            assert upstream_hits == hits_before_replay

    asyncio.run(exercise_concurrency())


def test_inbound_streaming_body_limit_without_content_length(tmp_path: Path, monkeypatch):
    """Cover Issue 11: cumulative received byte cap triggers 413 even when Content-Length header is omitted."""
    monkeypatch.setattr(GatewayBoundaryMiddleware, '_limit_for_path', staticmethod(lambda _p: 1024))
    gw_app = create_gateway_app(tmp_path / 'gw-limit.sqlite', hpc_profile=tmp_path / 'no-hpc.json', jobs_root=tmp_path / 'jobs')
    gw_app.state.store.create_account('u1', 'StrongPass123')
    token = gw_app.state.store.authenticate('u1', 'StrongPass123')['token']

    chunks_read = 0

    async def send_chunked_without_content_length():
        nonlocal chunks_read
        # Build raw ASGI call with no content-length header and streaming chunks > 1024 bytes.
        body_chunks = [b'{"data":"' + (b'x' * 600), b'y' * 600, b'z' * 600 + b'"}']
        idx = 0
        sent_messages = []

        async def receive():
            nonlocal idx, chunks_read
            if idx < len(body_chunks):
                chunk = body_chunks[idx]
                idx += 1
                chunks_read += 1
                return {'type': 'http.request', 'body': chunk, 'more_body': idx < len(body_chunks)}
            return {'type': 'http.request', 'body': b'', 'more_body': False}

        async def send(msg):
            sent_messages.append(msg)

        scope = {
            'type': 'http',
            'asgi': {'version': '3.0'},
            'http_version': '1.1',
            'method': 'POST',
            'scheme': 'https',
            'path': '/api/gateway/v1/ai/v1/chat/completions',
            'raw_path': b'/api/gateway/v1/ai/v1/chat/completions',
            'query_string': b'',
            'headers': [
                (b'host', b'gw.example.com'),
                (b'content-type', b'application/json'),
                (b'authorization', f'Bearer {token}'.encode('ascii')),
            ],
            'client': ('127.0.0.1', 12345),
            'server': ('gw.example.com', 443),
        }
        # Give upstream an active AI key so proxy_ai reaches await request.json() and reads stream.
        os.environ['GATEWAY_AI_API_KEY'] = 'sk-test-stream-cap'
        try:
            await gw_app(scope, receive, send)
        finally:
            os.environ.pop('GATEWAY_AI_API_KEY', None)
        return sent_messages

    messages = asyncio.run(send_chunked_without_content_length())
    start_msg = next(m for m in messages if m['type'] == 'http.response.start')
    body_msg = b''.join(m.get('body', b'') for m in messages if m['type'] == 'http.response.body')
    assert start_msg['status'] == 413
    assert json.loads(body_msg)['detail']['code'] == 'REQUEST_SIZE_LIMIT'
    # Stopped reading after chunk 2 crossed 1024 bytes, before chunk 3!
    assert chunks_read == 2


def test_model_settings_use_signed_in_cloud_without_local_configuration(tmp_path, monkeypatch):
    database = tmp_path / 'engineering.sqlite'
    monkeypatch.setenv('CABLESIM_CLOUD_SESSION', str(tmp_path / 'cloud-session.json'))
    monkeypatch.setattr(ModelSettings, 'environment', staticmethod(
        lambda: {'base_url': '', 'model': '', 'api_key': ''}))
    settings = ModelSettings(SimpleNamespace(path=database))
    settings.values = {}
    assert settings.resolve()['source'] == 'none'

    atomic_private(cloud_session_path(database), {
        'gateway_url': 'https://gw.cablesim.example.com',
        'token': 'test-session-token',
        'account': {'status': 'active'},
        'capabilities': {'ai_available': True, 'provider_model': 'trial-model'},
    })

    assert settings.resolve() == {
        'source': 'cloud_account',
        'base_url': 'https://gw.cablesim.example.com/api/gateway/v1/ai/v1',
        'model': 'trial-model',
        'api_key': 'test-session-token',
        'key_source': 'cloud_account',
    }


def test_fusion_agent_model_settings_and_sse_streaming_via_cloud_gateway(tmp_path: Path, monkeypatch):
    for var in ('CABLESIM_LLM_BASE_URL', 'CABLESIM_LLM_MODEL', 'CABLESIM_LLM_API_KEY',
                'CABLE_STUDIO_MODEL_BASE_URL', 'CABLE_STUDIO_MODEL_ID', 'CABLE_STUDIO_MODEL_API_KEY'):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv('GATEWAY_AI_BASE_URL', 'https://opencode.ai/inference/openai/v1')
    monkeypatch.setenv('GATEWAY_AI_API_KEY', 'sk-gateway-upstream-secret-9999')
    monkeypatch.setenv('GATEWAY_AI_MODEL', 'deepseek-v4.1-flash')

    def mock_sse_upstream(request: httpx.Request) -> httpx.Response:
        assert request.headers['Authorization'] == 'Bearer sk-gateway-upstream-secret-9999'
        body = json.loads(request.content.decode('utf-8'))
        assert body['model'] == 'deepseek-v4.1-flash'
        if not body.get('stream'):
            return httpx.Response(200, json={
                'model': 'deepseek-v4.1-flash',
                'choices': [{'message': {'content': '好'}, 'finish_reason': 'stop'}],
                'usage': {'prompt_tokens': 8, 'completion_tokens': 2},
            })
        sse = (
            'data: {"choices":[{"delta":{"reasoning_content":"核对输入"},"finish_reason":null}]}\n\n'
            'data: {"choices":[{"delta":{"content":"载流量核验完成。"},"finish_reason":"stop"}],"usage":{"prompt_tokens":64,"completion_tokens":18}}\n\n'
            'data: [DONE]\n\n'
        )
        return httpx.Response(200, headers={'Content-Type': 'text/event-stream'}, content=sse.encode('utf-8'))

    gw_app = create_gateway_app(
        tmp_path / 'gw-agent.sqlite',
        hpc_profile=tmp_path / 'no-hpc.json',
        jobs_root=tmp_path / 'gw-jobs',
        ai_transport=httpx.MockTransport(mock_sse_upstream),
    )
    gw_app.state.store.create_account('agent01', 'AgentPass123', hpc_core_hours=5.0, ai_calls=3)
    asgi_transport = make_sync_asgi_transport(gw_app)

    desktop_db = tmp_path / 'desktop-agent/engineering.sqlite'
    desktop_app = create_app(desktop_db)
    desktop_app.state.cloud_account.transport = asgi_transport
    desktop_app.state.harness.model = OpenAICompatibleProvider(desktop_app.state.harness.settings, transport=asgi_transport)

    with TestClient(desktop_app) as client:
        assert client.get('/api/agent/settings').json()['configured'] is False

        login = client.post('/api/cloud-account/login', json={
            'gateway_url': 'https://gw.cablesim.example.com',
            'username': 'agent01',
            'password': 'AgentPass123',
        })
        assert login.status_code == 200
        saved_token = json.loads((desktop_db.parent / 'cloud-session.json').read_text('utf-8'))['token']

        pub = client.get('/api/agent/settings').json()
        assert pub['configured'] is True
        assert pub['source'] == 'environment'
        assert pub['key_source'] == 'environment'
        assert pub['key_hint'] is None
        assert pub['model'] == 'deepseek-v4.1-flash'
        assert saved_token not in json.dumps(pub)
        assert 'sk-gateway-upstream-secret-9999' not in json.dumps(pub)

        resolved = desktop_app.state.harness.settings.resolve()
        assert resolved['source'] == 'cloud_account'

        probe = desktop_app.state.harness.test_model(ModelSettingsTest())
        assert probe['ok'] is True and probe['model'] == 'deepseek-v4.1-flash'

        foreign_probe = desktop_app.state.harness.test_model(ModelSettingsTest(base_url='https://other.example.com/v1'))
        assert foreign_probe['ok'] is False and foreign_probe['code'] == 'LLM_NOT_CONFIGURED'

        reply = desktop_app.state.harness.model.reply([{'role': 'user', 'content': '总结当前研究'}], tools=[], timeout_s=30)
        assert reply.text == '载流量核验完成。'
        assert reply.reasoning == '核对输入'
        assert reply.usage == {'prompt_tokens': 64, 'completion_tokens': 18}

        usage = gw_app.state.store.account_usage('agent01')
        assert usage['account']['ai_used_calls'] == 2
        assert usage['account']['ai_total_tokens'] == (8 + 2) + (64 + 18)

        desktop_app.state.harness.settings.update(ModelSettingsUpdate(
            base_url='https://custom.example.com/v1',
            model='custom-local-choice',
            api_key='sk-user-explicit-1234',
        ))
        assert desktop_app.state.harness.settings.resolve()['source'] == 'settings'


def test_gateway_hpc_account_isolation_presubmit_rollback_and_scoped_collect(tmp_path: Path, monkeypatch):
    """Cover Issues 1 & 4: atomic plan ownership, per-account local/remote dirs, pre-submit rollback vs unknown retention, scoped collect."""
    hpc_profile_path = tmp_path / 'gw-hpc-config.json'
    atomic(hpc_profile_path, {
        'cluster_name': '国家超算互联网 · 东方超算云',
        'ssh_alias': 'dongfang-dg83',
        'partition': 'dg83',
        'remote_root': '/home/hpcuser/cablesim/jobs',
        'python': '/opt/python/bin/python',
        'remote_plugins': ['cablesim.simulation'],
        'maximum_array_tasks': 8,
        'maximum_pending_tasks': 4,
        'accounting_cpus_per_task': 1,
        'max_memory_per_cpu_mb': 6500,
    })
    backends_by_root: dict[str, FakeSlurmBackend] = {}
    submit_override = {'fn': None}

    def make_fake_slurm(profile, ledger_path):
        root = profile['remote_root']
        if root not in backends_by_root:
            backends_by_root[root] = FakeSlurmBackend(profile, ledger_path)
        inst = backends_by_root[root]
        if submit_override['fn'] is not None:
            inst.submit = submit_override['fn']
        return inst

    staged_root = tmp_path / 'gw-staged-jobs'
    gw_app = create_gateway_app(
        tmp_path / 'gw-hpc.sqlite',
        hpc_profile=hpc_profile_path,
        jobs_root=staged_root,
        slurm_factory=make_fake_slurm,
    )
    gw_app.state.store.create_account('hpcuser01', 'HpcSecret123', hpc_core_hours=20.0, ai_calls=10)
    gw_app.state.store.create_account('hpcuser02', 'HpcSecret123', hpc_core_hours=20.0, ai_calls=10)
    gw_app.state.store.create_account('tinyquota', 'HpcSecret123', hpc_core_hours=0.01, ai_calls=10)
    asgi_transport = make_sync_asgi_transport(gw_app)

    session_db = tmp_path / 'client/engineering.sqlite'
    cloud_service = CloudAccountService(session_db, transport=asgi_transport)

    # 1. Issue 4: Zero/insufficient quota account is rejected BEFORE staging — leaves ZERO directories on disk!
    cloud_service.login(CloudLoginRequest(
        gateway_url='https://gw.cablesim.example.com',
        username='tinyquota',
        password='HpcSecret123',
    ))
    hpc_exec = HpcExecutor(
        profile=tmp_path / 'no-local-ssh.json',
        root=tmp_path / 'client-runs',
        ledger=tmp_path / 'client-budget.sqlite',
        session_path=cloud_service.session_file,
        gateway_transport=asgi_transport,
    )
    assert hpc_exec.required('cablesim.simulation', 'sheath-losses') is True
    assert hpc_exec.profile_status()['configured'] is True
    assert hpc_exec.local_profile_status()['configured'] is False

    with pytest.raises(Exception) as over_exc:
        hpc_exec.run('cablesim.simulation', 'sheath-losses', [{'case_id': 'c1', 'input': {'schema_version': 'cablesim.domain/1'}, 'parameters': {}}])
    assert getattr(over_exc.value, 'code', '') == 'HPC_QUOTA_EXCEEDED'
    assert not staged_root.exists() or list(staged_root.rglob('plan.json')) == []

    # 2. Issue 4: Pre-submit cluster BudgetExceeded releases account reservation AND cleans up staged directory!
    gw_client = TestClient(gw_app)
    token_u1 = gw_app.state.store.authenticate('hpcuser01', 'HpcSecret123')['token']
    token_u2 = gw_app.state.store.authenticate('hpcuser02', 'HpcSecret123')['token']

    plan_budget_fail, sha_budget_fail = _build_remote_research_plan()

    def raise_cluster_budget(*_a, **_kw):
        raise BudgetExceeded('cluster 20000 core-h exhausted')

    submit_override['fn'] = raise_cluster_budget
    res_budget = gw_client.post(
        '/api/gateway/v1/hpc/jobs/submit',
        headers={'Authorization': f'Bearer {token_u1}'},
        json={'plan': plan_budget_fail, 'plan_sha256': sha_budget_fail, 'indices': [0]},
    )
    submit_override['fn'] = None
    assert res_budget.status_code == 409 and res_budget.json()['detail']['code'] == 'CLUSTER_BUDGET_EXCEEDED'
    assert gw_app.state.store.account_summary('hpcuser01')['hpc_used_core_hours'] == 0.0
    assert not (staged_root / 'accounts/hpcuser01' / plan_budget_fail['id']).exists()

    # 3. Issue 4: Unknown remote submission outcome (SSH disconnected during sbatch) retains reservation & directory for reconciliation!
    plan_unknown, sha_unknown = _build_remote_research_plan()

    def raise_unknown_disconnect(*_a, **_kw):
        err = RemoteDisconnected('ssh dropped after sbatch command sent')
        err.submission_attempted = True
        raise err

    submit_override['fn'] = raise_unknown_disconnect
    res_unknown = gw_client.post(
        '/api/gateway/v1/hpc/jobs/submit',
        headers={'Authorization': f'Bearer {token_u1}'},
        json={'plan': plan_unknown, 'plan_sha256': sha_unknown, 'indices': [0]},
    )
    submit_override['fn'] = None
    assert res_unknown.status_code == 503 and res_unknown.json()['detail']['code'] == 'HPC_SSH_DISCONNECTED'
    assert gw_app.state.store.account_summary('hpcuser01')['hpc_used_core_hours'] > 0.0
    assert (staged_root / 'accounts/hpcuser01' / plan_unknown['id'] / 'plan.json').is_file()

    # Cleanly settle the unknown job via a freshly created hpcuser01 run (resetting backends override).
    backends_by_root.clear()

    # 4. Reject unsupported plan schema.
    evil_plan = {'schema_version': 'cablesim.evil-script/1', 'id': str(uuid4()), 'code': 'import os'}
    rejected = gw_client.post(
        '/api/gateway/v1/hpc/jobs/submit',
        headers={'Authorization': f'Bearer {token_u1}'},
        json={'plan': evil_plan, 'plan_sha256': digest(evil_plan), 'indices': [0]},
    )
    assert rejected.status_code == 422 and rejected.json()['detail']['code'] == 'UNSUPPORTED_PLAN_SCHEMA'

    # 5. Full submit -> poll -> collect round-trip for hpcuser01, verifying per-account local & remote isolation!
    cloud_service.login(CloudLoginRequest(
        gateway_url='https://gw.cablesim.example.com',
        username='hpcuser01',
        password='HpcSecret123',
    ))
    op_id = '11111111-2222-3333-4444-555555555555'
    run_res = hpc_exec.for_operation(op_id).run(
        'cablesim.simulation',
        'sheath-losses',
        [{'case_id': 'c1', 'input': {'schema_version': 'cablesim.domain/1'}, 'parameters': {}}],
    )
    assert run_res.plugin_id == 'cablesim.simulation'
    assert run_res.environment['remote_execution']['job_id'] == '908100'
    assert run_res.environment['remote_execution']['actual_cpu_seconds'] == 720

    u1_remote_root = '/home/hpcuser/cablesim/jobs/accounts/hpcuser01/jobs'
    assert u1_remote_root in backends_by_root
    submitted_entry = backends_by_root[u1_remote_root].submitted[0]
    owned_plan = submitted_entry['plan']
    owned_plan_id = owned_plan['id']
    owned_sub_token = submitted_entry['token']
    assert submitted_entry['directory'] == (staged_root / 'accounts/hpcuser01' / owned_plan_id).resolve()

    # 6. Issue 1: Account B (hpcuser02) cannot reuse, overwrite, poll, cancel, or collect Account A's plan_id (even with a new retry_id)!
    hijack_submit = gw_client.post(
        '/api/gateway/v1/hpc/jobs/submit',
        headers={'Authorization': f'Bearer {token_u2}'},
        json={
            'plan': owned_plan,
            'plan_sha256': digest(owned_plan),
            'indices': [0],
            'retry': True,
            'retry_id': str(uuid4()),
        },
    )
    assert hijack_submit.status_code == 403 and hijack_submit.json()['detail']['code'] == 'PLAN_OWNER_CONFLICT'
    assert not (staged_root / 'accounts/hpcuser02' / owned_plan_id).exists()
    assert gw_client.get(
        f'/api/gateway/v1/hpc/jobs/{owned_plan_id}/submissions/{owned_sub_token}/poll',
        headers={'Authorization': f'Bearer {token_u2}'},
    ).status_code == 404
    assert gw_client.post(
        f'/api/gateway/v1/hpc/jobs/{owned_plan_id}/submissions/{owned_sub_token}/collect',
        headers={'Authorization': f'Bearer {token_u2}'},
    ).status_code == 404

    cancel_receipt = hpc_exec.request_cancel(op_id, 'cablesim.simulation', 'sheath-losses')
    assert cancel_receipt['state'] == 'cancel_requested'
    assert len(backends_by_root[u1_remote_root].cancelled) == 1

    # 7. Issue 1: batch_remote_agent.collect(..., token=sub_token) packs ONLY authorized submission & sample scope!
    if sys.platform == 'win32':
        monkeypatch.setitem(sys.modules, 'fcntl', SimpleNamespace(flock=lambda *_a, **_kw: None, LOCK_EX=2))
    from backend.kernel import batch_remote_agent
    if sys.platform == 'win32':
        monkeypatch.setattr(batch_remote_agent, 'fcntl', SimpleNamespace(flock=lambda *_a, **_kw: None, LOCK_EX=2), raising=False)
    remote_job_dir = tmp_path / 'remote-scoped-job'
    tok_a = str(uuid4())
    tok_b = str(uuid4())
    atomic(remote_job_dir / 'plan.json', {
        'schema_version': 'cablesim.dataset-plan/1',
        'id': str(uuid4()),
        'samples': [{'case_id': 'sample-000000'}, {'case_id': 'sample-000001'}],
    })
    atomic(remote_job_dir / 'submissions' / tok_a / 'submission.json', {
        'token': tok_a,
        'job_id': '1001',
        'request': {'indices': [0]},
    })
    atomic(remote_job_dir / 'submissions' / tok_b / 'submission.json', {
        'token': tok_b,
        'job_id': '1002',
        'request': {'indices': [1]},
    })
    for cid in ('sample-000000', 'sample-000001'):
        atomic(remote_job_dir / 'samples' / f'{cid}.json', {'sample_id': cid, 'raw_result': f'raw/{cid}-attempt-1.json.gz'})
        (remote_job_dir / 'raw').mkdir(parents=True, exist_ok=True)
        (remote_job_dir / 'raw' / f'{cid}-attempt-1.json.gz').write_bytes(b'gz')
        atomic(remote_job_dir / 'attempts' / cid / '1.json', {'attempt': 1})
        atomic(remote_job_dir / 'worker-errors' / f'{cid}.json', {'code': 'NONE'})

    out_tar = tmp_path / 'scoped-a.tar.gz'
    batch_remote_agent.collect(remote_job_dir, out_tar, token=tok_a)
    with tarfile.open(out_tar, 'r:gz') as tf:
        packed_names = set(tf.getnames())
    assert f'submissions/{tok_a}/submission.json' in packed_names
    assert 'samples/sample-000000.json' in packed_names
    assert 'raw/sample-000000-attempt-1.json.gz' in packed_names
    assert 'attempts/sample-000000/1.json' in packed_names
    assert f'submissions/{tok_b}/submission.json' not in packed_names
    assert 'samples/sample-000001.json' not in packed_names
    assert 'raw/sample-000001-attempt-1.json.gz' not in packed_names
    assert 'attempts/sample-000001/1.json' not in packed_names
    assert 'worker-errors/sample-000001.json' not in packed_names


def test_case_id_traversal_rejected_at_gateway_and_worker_before_first_write(tmp_path: Path, monkeypatch):
    """Cover Issue 2: inbound case_id charset/length/uniqueness/samples check AND worker pre-write path confinement."""
    hpc_profile_path = tmp_path / 'hpc.json'
    atomic(hpc_profile_path, {
        'ssh_alias': 'dg83',
        'partition': 'dg83',
        'remote_root': '/work/jobs',
        'python': '/opt/py',
        'remote_plugins': ['cablesim.simulation'],
    })
    staged_root = tmp_path / 'staged'
    gw_app = create_gateway_app(
        tmp_path / 'gw.sqlite',
        hpc_profile=hpc_profile_path,
        jobs_root=staged_root,
        slurm_factory=lambda p, l: FakeSlurmBackend(p, l),
    )
    gw_app.state.store.create_account('sec01', 'SecPass123', hpc_core_hours=10.0)
    token = gw_app.state.store.authenticate('sec01', 'SecPass123')['token']
    client = TestClient(gw_app)

    bad_specs = [
        # Path traversal
        ([{'case_id': '../../escape', 'input': {}, 'parameters': {}}], [{'case_id': '../../escape'}], True, 'UNSAFE_CASE_ID'),
        # Over-length (>80)
        ([{'case_id': 'a' * 81, 'input': {}, 'parameters': {}}], [{'case_id': 'research-run'}], False, 'UNSAFE_CASE_ID'),
        # Disallowed characters
        ([{'case_id': 'case.bad/1', 'input': {}, 'parameters': {}}], [{'case_id': 'research-run'}], False, 'UNSAFE_CASE_ID'),
        # Duplicate case_ids
        (
            [{'case_id': 'dup1', 'input': {}, 'parameters': {}}, {'case_id': 'dup1', 'input': {}, 'parameters': {}}],
            [{'case_id': 'dup1'}, {'case_id': 'dup2'}],
            True,
            'UNSAFE_CASE_ID',
        ),
        # Mismatch between cases and samples in array plan
        (
            [{'case_id': 'c1', 'input': {}, 'parameters': {}}, {'case_id': 'c2', 'input': {}, 'parameters': {}}],
            [{'case_id': 'c1'}, {'case_id': 'other'}],
            True,
            'CASES_SAMPLES_MISMATCH',
        ),
    ]
    for cases, samples, is_array, expected_code in bad_specs:
        bad_plan, bad_sha = _build_remote_research_plan(cases=cases, samples=samples, case_array=is_array)
        res = client.post(
            '/api/gateway/v1/hpc/jobs/submit',
            headers={'Authorization': f'Bearer {token}'},
            json={'plan': bad_plan, 'plan_sha256': bad_sha, 'indices': [0]},
        )
        assert res.status_code == 422, res.text
        assert res.json()['detail']['code'] == expected_code

    assert not staged_root.exists() or list(staged_root.rglob('*')) == []

    # Worker defense-in-depth: tampered plan on disk with '../../outside-victim' fails BEFORE creating directories or status.json!
    worker_job = tmp_path / 'nest/worker-job'
    worker_job.mkdir(parents=True)
    runtime_dir = worker_job / 'runtime'
    runtime_dir.mkdir()
    dummy_file = runtime_dir / 'placeholder.txt'
    dummy_file.write_bytes(b'verified')
    runtime_manifest = {
        'schema_version': 'cablesim.batch-runtime/1',
        'files': {'placeholder.txt': sha256(b'verified').hexdigest()},
    }
    atomic(runtime_dir / 'runtime-manifest.json', runtime_manifest)
    tampered_plan = {
        'schema_version': 'cablesim.remote-run-plan/1',
        'id': str(uuid4()),
        'plugin_id': 'cablesim.simulation',
        'capability': 'sheath-losses',
        'phase': 'run',
        'runtime_sha256': digest(runtime_manifest),
        'case_array': True,
        'cases': [{'case_id': '../../outside-victim', 'input': {}, 'parameters': {}}],
        'samples': [{'case_id': '../../outside-victim'}],
    }
    atomic(worker_job / 'plan.json', tampered_plan)
    atomic(worker_job / 'integrity.json', {'plan_sha256': digest(tampered_plan)})

    monkeypatch.setenv('SLURM_JOB_ID', '777')
    monkeypatch.setattr(sys, 'argv', ['hpc_run_worker.py', str(worker_job), '--index', '0'])
    with pytest.raises(RuntimeError, match='case_id invalid'):
        hpc_run_worker.main()
    assert not (tmp_path / 'outside-victim').exists()
    assert not (tmp_path / 'nest/outside-victim').exists()
    assert list(tmp_path.rglob('status.json')) == []


def test_upstream_origin_credential_binding_and_empty_env_defaults(tmp_path: Path, monkeypatch):
    """Cover Issue 5 & Non-blocking 3: changing AI or OCR origin clears old key & demands new key; empty env vars keep defaults."""
    # Non-blocking 3: Copying .env.example with empty GATEWAY_AI_BASE_URL / GATEWAY_AI_MODEL and setting MISTRAL_API_KEY works!
    monkeypatch.setenv('GATEWAY_ADMIN_PASSWORD', 'SuperAdminSecret#2026')
    monkeypatch.setenv('MISTRAL_API_KEY', 'mistral-env-secret-key-0001')
    monkeypatch.setenv('GATEWAY_AI_BASE_URL', '')
    monkeypatch.setenv('GATEWAY_AI_API_KEY', '')
    monkeypatch.setenv('GATEWAY_AI_MODEL', '')
    monkeypatch.setenv('GATEWAY_OCR_BASE_URL', '')
    monkeypatch.setenv('GATEWAY_OCR_API_KEY', '')
    monkeypatch.setenv('GATEWAY_OCR_MODEL', '')

    observed_auth: list[tuple[str, str]] = []

    def mock_upstream(req: httpx.Request) -> httpx.Response:
        observed_auth.append((str(req.url), req.headers.get('Authorization', '')))
        if str(req.url).endswith('/ocr'):
            return httpx.Response(200, json={
                'model': 'mistral-ocr-4-1',
                'pages': [{'blocks': [{'text': 'ok'}]}],
                'usage_info': {'pages_processed': 1},
            })
        return httpx.Response(200, json={
            'model': 'custom-m',
            'choices': [{'message': {'content': '{"ok": true}'}}],
            'usage': {'prompt_tokens': 5, 'completion_tokens': 2},
        })

    gw_app = create_gateway_app(
        tmp_path / 'gw-origin.sqlite',
        hpc_profile=tmp_path / 'no-hpc.json',
        jobs_root=tmp_path / 'jobs',
        ai_transport=httpx.MockTransport(mock_upstream),
    )
    gw_app.state.store.create_account('u1', 'UserPass123', ai_calls=10)
    user_token = gw_app.state.store.authenticate('u1', 'UserPass123')['token']
    client = TestClient(gw_app)

    health = client.get('/api/gateway/v1/health').json()
    assert health['ai_available'] is True and health['ocr_available'] is True

    assert client.post('/api/gateway/v1/admin/login', json={'password': 'SuperAdminSecret#2026'}).status_code == 200
    admin_headers = {'X-CableSim-Admin': '1'}

    # Same-origin model change on api.mistral.ai without re-entering key is allowed.
    same_origin = client.put('/api/gateway/v1/admin/upstream/ai', headers=admin_headers, json={
        'provider_name': 'Mistral',
        'base_url': 'https://api.mistral.ai/v1',
        'api_key': '',
        'model': 'mistral-large-latest',
        'ocr_base_url': 'https://api.mistral.ai/v1',
        'ocr_api_key': '',
        'ocr_model': 'mistral-ocr-4-1',
    })
    assert same_origin.status_code == 200 and same_origin.json()['ai']['available'] is True

    # Cross-origin AI base_url change WITHOUT new api_key -> 422 AI_KEY_REQUIRED and clears old AI key!
    cross_ai = client.put('/api/gateway/v1/admin/upstream/ai', headers=admin_headers, json={
        'provider_name': 'NewService',
        'base_url': 'https://new-ai.example.com/v1',
        'api_key': '',
        'model': 'new-model',
        'ocr_base_url': 'https://api.mistral.ai/v1',
        'ocr_api_key': '',
        'ocr_model': 'mistral-ocr-4-1',
    })
    assert cross_ai.status_code == 422 and cross_ai.json()['detail']['code'] == 'AI_KEY_REQUIRED'
    view_after_ai_change = client.get('/api/gateway/v1/admin/upstream', headers=admin_headers).json()['ai']
    assert view_after_ai_change['base_url'] == 'https://new-ai.example.com/v1'
    assert view_after_ai_change['has_api_key'] is False
    assert view_after_ai_change['available'] is False
    # Probe & proxy refuse and NEVER leak mistral-env-secret-key-0001 to new-ai.example.com!
    assert client.post('/api/gateway/v1/admin/upstream/ai/test', headers=admin_headers).status_code == 422
    assert client.post(
        '/api/gateway/v1/ai/v1/chat/completions',
        headers={'Authorization': f'Bearer {user_token}'},
        json={'messages': [{'role': 'user', 'content': 'hi'}]},
    ).status_code == 503
    assert observed_auth == []

    # Supplying the new AI key for new-ai.example.com, while changing OCR origin to new-ocr.example.com WITHOUT ocr_api_key -> 422 OCR_KEY_REQUIRED & clears OCR key!
    cross_ocr = client.put('/api/gateway/v1/admin/upstream/ai', headers=admin_headers, json={
        'provider_name': 'NewService',
        'base_url': 'https://new-ai.example.com/v1',
        'api_key': 'sk-new-ai-key-7777',
        'model': 'new-model',
        'ocr_base_url': 'https://new-ocr.example.com/v1',
        'ocr_api_key': '',
        'ocr_model': 'custom-ocr',
    })
    assert cross_ocr.status_code == 422 and cross_ocr.json()['detail']['code'] == 'OCR_KEY_REQUIRED'
    view_after_ocr_change = client.get('/api/gateway/v1/admin/upstream', headers=admin_headers).json()['ai']
    assert view_after_ocr_change['has_ocr_key'] is False
    assert view_after_ocr_change['ocr_available'] is False
    assert client.post(
        '/api/gateway/v1/ai/v1/ocr',
        headers={'Authorization': f'Bearer {user_token}'},
        json={'document': {'type': 'image_url', 'image_url': 'data:image/png;base64,AA=='}},
    ).status_code == 503
    assert all('new-ocr.example.com' not in u for u, _ in observed_auth)


def test_outbound_dns_ip_policy_and_desktop_loopback_verification(tmp_path: Path, monkeypatch):
    """Cover Issue 6: DNS-resolved private/loopback/metadata blocking, IP pinning in connect_tcp, and removal of testserver HTTP."""
    # 1. Desktop HTTP exception rejects 'testserver' and unverified 'localhost', accepts verified loopback only.
    with pytest.raises(HTTPException) as ts_exc:
        validate_gateway_url('http://testserver')
    assert ts_exc.value.status_code == 422
    with pytest.raises(HTTPException):
        validate_gateway_url('http://testserver:8200')
    with pytest.raises(HTTPException):
        validate_gateway_url('http://gateway.corp.internal:8200')

    assert validate_gateway_url('http://127.0.0.1:8200/') == 'http://127.0.0.1:8200'
    assert validate_gateway_url('http://[::1]:8200/') == 'http://[::1]:8200'

    # If 'localhost' resolves to a non-loopback address in NSS/DNS, HTTP is rejected!
    monkeypatch.setattr(
        socket,
        'getaddrinfo',
        lambda host, port, *a, **kw: [(socket.AF_INET, socket.SOCK_STREAM, 0, '', ('10.0.0.50', port))],
    )
    with pytest.raises(HTTPException):
        validate_gateway_url('http://localhost:8200')

    # 2. Gateway outbound policy enforces actual resolved DNS IPs on both probe_ai and proxy_ai (ai_transport=None) and pins IP!
    monkeypatch.setenv('GATEWAY_ADMIN_PASSWORD', 'SuperAdminSecret#2026')
    monkeypatch.setenv('GATEWAY_AI_BASE_URL', 'https://rebind.attacker.example/v1')
    monkeypatch.setenv('GATEWAY_AI_API_KEY', 'sk-bound-to-attacker-test')
    monkeypatch.setenv('GATEWAY_AI_MODEL', 'test-model')

    gw_app = create_gateway_app(
        tmp_path / 'gw-ssrf.sqlite',
        hpc_profile=tmp_path / 'no-hpc.json',
        jobs_root=tmp_path / 'jobs',
        ai_transport=None,
    )
    gw_app.state.store.create_account('u1', 'UserPass123', ai_calls=5)
    user_token = gw_app.state.store.authenticate('u1', 'UserPass123')['token']
    client = TestClient(gw_app)
    assert client.post('/api/gateway/v1/admin/login', json={'password': 'SuperAdminSecret#2026'}).status_code == 200

    for forbidden_ip in ('10.0.0.8', '192.168.1.1', '169.254.169.254', '127.0.0.1', '100.64.0.10', '::ffff:169.254.169.254'):
        family = socket.AF_INET6 if ':' in forbidden_ip else socket.AF_INET
        monkeypatch.setattr(
            socket,
            'getaddrinfo',
            lambda host, port, *a, _ip=forbidden_ip, _fam=family, **kw: [(_fam, socket.SOCK_STREAM, 0, '', (_ip, port))],
        )
        probe = client.post('/api/gateway/v1/admin/upstream/ai/test', headers={'X-CableSim-Admin': '1'})
        assert probe.status_code == 502 and probe.json()['detail']['code'] == 'UNSAFE_UPSTREAM_URL'

        proxy = client.post(
            '/api/gateway/v1/ai/v1/chat/completions',
            headers={'Authorization': f'Bearer {user_token}'},
            json={'messages': [{'role': 'user', 'content': 'hello'}]},
        )
        assert proxy.status_code == 502 and proxy.json()['detail']['code'] == 'UNSAFE_UPSTREAM_URL'

    # 3. Verify SafeOutboundBackend & SafeAsyncOutboundBackend pass the pinned global IP (not the hostname) to inner connect_tcp!
    connected_targets: list[tuple[str, int]] = []

    class DummyInnerSync(httpcore.NetworkBackend):
        def connect_tcp(self, host: str, port: int, timeout=None, local_address=None, socket_options=None):
            connected_targets.append((host, port))
            raise httpcore.ConnectError('stop after verifying pinned IP')

    class DummyInnerAsync(httpcore.AsyncNetworkBackend):
        async def connect_tcp(self, host: str, port: int, timeout=None, local_address=None, socket_options=None):
            connected_targets.append((host, port))
            raise httpcore.ConnectError('stop after verifying pinned IP')

    monkeypatch.setattr(
        socket,
        'getaddrinfo',
        lambda host, port, *a, **kw: [(socket.AF_INET, socket.SOCK_STREAM, 0, '', ('93.184.216.34', port))],
    )
    with pytest.raises(httpcore.ConnectError):
        SafeOutboundBackend(DummyInnerSync()).connect_tcp('api.public.example', 443)
    assert connected_targets[-1] == ('93.184.216.34', 443)

    async def verify_async_pin():
        loop = asyncio.get_running_loop()
        orig_getaddrinfo = loop.getaddrinfo
        loop.getaddrinfo = lambda host, port, *a, **kw: asyncio.sleep(
            0, result=[(socket.AF_INET, socket.SOCK_STREAM, 0, '', ('93.184.216.34', port))]
        )
        try:
            with pytest.raises(httpcore.ConnectError):
                await SafeAsyncOutboundBackend(DummyInnerAsync()).connect_tcp('api.public.example', 443)
        finally:
            loop.getaddrinfo = orig_getaddrinfo

    asyncio.run(verify_async_pin())
    assert connected_targets == [('93.184.216.34', 443), ('93.184.216.34', 443)]


def test_private_file_permissions_preserved_on_login_and_token_usage_refresh(tmp_path: Path):
    """Cover Issue 7: atomic_private restricts temporary and final files to current OS user across login & refresh."""
    gw_app = create_gateway_app(tmp_path / 'gw.sqlite', hpc_profile=tmp_path / 'no-hpc.json', jobs_root=tmp_path / 'jobs')
    gw_app.state.store.create_account('priv01', 'PrivPass123', hpc_core_hours=10.0, ai_calls=10)
    transport = make_sync_asgi_transport(gw_app)

    session_db = tmp_path / 'client/engineering.sqlite'
    service = CloudAccountService(session_db, transport=transport)
    service.login(CloudLoginRequest(
        gateway_url='https://gw.cablesim.example.com',
        username='priv01',
        password='PrivPass123',
    ))

    def assert_owner_only(target: Path) -> None:
        assert target.is_file()
        if os.name == 'nt':
            proc = subprocess.run(['icacls', str(target)], capture_output=True, text=True, check=True)
            acl_text = proc.stdout
            for broad_principal in ('BUILTIN\\Users', 'Everyone', 'NT AUTHORITY\\Authenticated Users'):
                assert broad_principal not in acl_text, acl_text
            current_user = os.environ.get('USERNAME') or ''
            if current_user:
                assert current_user.lower() in acl_text.lower(), acl_text
        else:
            assert (target.stat().st_mode & 0o777) == 0o600

    assert_owner_only(service.session_file)

    # Simulate HPC response calling update_cached_account: permissions/DACL MUST remain owner-only!
    saved_before = read(service.session_file)
    update_cached_account(service.session_file, {**saved_before['account'], 'hpc_used_core_hours': 1.5})
    assert read(service.session_file)['account']['hpc_used_core_hours'] == 1.5
    assert_owner_only(service.session_file)

    secret_probe = tmp_path / 'secret-probe.json'
    atomic_private(secret_probe, {'secret': 'ok'})
    assert_owner_only(secret_probe)


def test_gateway_web_admin_trusted_proxy_rate_limit_and_deploy_hygiene(tmp_path: Path, monkeypatch):
    """Cover Issues 9 & 10: loopback compose binding, named volume, .dockerignore/.gitignore, and trusted-proxy rate limits."""
    # 1. Verify compose.yaml, .dockerignore, and git check-ignore (Issues 9 & 10).
    compose_text = (ROOT / 'compose.yaml').read_text('utf-8')
    assert '${GATEWAY_BIND_HOST:-127.0.0.1}:${GATEWAY_BIND_PORT:-8200}:8200' in compose_text
    assert 'cablesim-gateway-data:/var/lib/cablesim-gateway' in compose_text
    assert './gateway-data' not in compose_text
    assert '~/.ssh' not in compose_text

    dockerignore_lines = {
        line.strip() for line in (ROOT / '.dockerignore').read_text('utf-8').splitlines() if line.strip()
    }
    assert {'.env', 'gateway-data', '*.pem', '*.key', 'upstream-ai.json', 'upstream_ssh_config'} <= dockerignore_lines

    ignored = subprocess.run(
        ['git', 'check-ignore', 'gateway-data/upstream-ai.json', 'gateway-data/upstream_hpc_id_rsa', '.env'],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    assert ignored.returncode == 0
    assert len(ignored.stdout.strip().splitlines()) == 3

    # 2. Admin & enterprise login rate limits ignore spoofed X-Forwarded-For from untrusted direct peers!
    monkeypatch.setenv('GATEWAY_ADMIN_PASSWORD', '<replace-with-strong-admin-password>')
    monkeypatch.delenv('MISTRAL_API_KEY', raising=False)
    monkeypatch.delenv('GATEWAY_AI_API_KEY', raising=False)
    monkeypatch.delenv('CABLESIM_GATEWAY_DIR', raising=False)
    monkeypatch.delenv('GATEWAY_TRUSTED_PROXIES', raising=False)

    routed: list[tuple[str, str, str]] = []

    def mock_ai_upstream(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode('utf-8'))
        routed.append((str(request.url), request.headers.get('Authorization', ''), body.get('model', '')))
        return httpx.Response(200, json={
            'model': body['model'],
            'choices': [{'message': {'content': '{"ok": true}'}}],
            'usage': {'prompt_tokens': 25, 'completion_tokens': 8},
        })

    hpc_profile_file = tmp_path / 'hpc-config.json'
    gw_app = create_gateway_app(
        tmp_path / 'gw-admin.sqlite',
        hpc_profile=hpc_profile_file,
        jobs_root=tmp_path / 'jobs',
        ai_transport=httpx.MockTransport(mock_ai_upstream),
    )
    gw_app.state.store.create_account('loginuser', 'CorrectPass123')

    direct_attacker = TestClient(gw_app, client=('198.51.100.77', 40001))
    page = direct_attacker.get('/admin')
    assert page.status_code == 200
    assert 'style="' not in page.text
    assert "script-src 'self' 'nonce-" in page.headers['content-security-policy']

    sess = direct_attacker.get('/api/gateway/v1/admin/session').json()
    assert sess['configured'] is False and sess['authenticated'] is False
    assert direct_attacker.post('/api/gateway/v1/admin/login', json={'password': '<replace-with-strong-admin-password>'}).status_code == 503

    monkeypatch.setenv('GATEWAY_ADMIN_PASSWORD', 'SuperAdminSecret#2026')
    # Attacker rotates X-Forwarded-For on EVERY attempt from direct untrusted IP 198.51.100.77 -> STILL rate-limited!
    for idx in range(8):
        bad = direct_attacker.post(
            '/api/gateway/v1/admin/login',
            json={'password': 'wrong-password'},
            headers={'X-Forwarded-For': f'203.0.113.{idx + 1}'},
        )
        assert bad.status_code == 401
    throttled = direct_attacker.post(
        '/api/gateway/v1/admin/login',
        json={'password': 'SuperAdminSecret#2026'},
        headers={'X-Forwarded-For': '203.0.113.250'},
    )
    assert throttled.status_code == 429 and throttled.json()['detail']['code'] == 'ADMIN_RATE_LIMITED'

    # Enterprise /auth/login also rate-limits direct attacker rotating X-Forwarded-For!
    ent_attacker = TestClient(gw_app, client=('198.51.100.88', 40002))
    for idx in range(8):
        bad_ent = ent_attacker.post(
            '/api/gateway/v1/auth/login',
            json={'username': 'loginuser', 'password': 'wrong-password'},
            headers={'X-Forwarded-For': f'192.0.2.{idx + 1}'},
        )
        assert bad_ent.status_code == 401
    throttled_ent = ent_attacker.post(
        '/api/gateway/v1/auth/login',
        json={'username': 'loginuser', 'password': 'CorrectPass123'},
        headers={'X-Forwarded-For': '192.0.2.200'},
    )
    assert throttled_ent.status_code == 429 and throttled_ent.json()['detail']['code'] == 'AUTH_RATE_LIMITED'

    # 3. Behind a configured trusted reverse proxy (127.0.0.1), rightmost untrusted hop in XFF is used (spoofed left hop ignored)!
    monkeypatch.setenv('GATEWAY_TRUSTED_PROXIES', '127.0.0.1,::1')
    http_proxy_probe = TestClient(gw_app, base_url='http://127.0.0.1:8200', client=('127.0.0.1', 50000))
    proto_ok = http_proxy_probe.post(
        '/api/gateway/v1/admin/login',
        json={'password': 'SuperAdminSecret#2026'},
        headers={'X-Forwarded-For': '198.51.100.9', 'X-Forwarded-Proto': 'https'},
    )
    assert proto_ok.status_code == 200 and 'secure' in proto_ok.headers.get('set-cookie', '').lower()

    proxy_client = TestClient(gw_app, base_url='https://gw.cablesim.example.com', client=('127.0.0.1', 50000))
    for idx in range(8):
        bad_via_proxy = proxy_client.post(
            '/api/gateway/v1/admin/login',
            json={'password': 'wrong-password'},
            headers={'X-Forwarded-For': f'10.20.30.{idx}, 203.0.113.99'},
        )
        assert bad_via_proxy.status_code == 401
    assert proxy_client.post(
        '/api/gateway/v1/admin/login',
        json={'password': 'SuperAdminSecret#2026'},
        headers={'X-Forwarded-For': '9.9.9.9, 203.0.113.99'},
    ).status_code == 429

    # Legitimate operator behind the same trusted proxy (different real rightmost client IP 198.51.100.10) succeeds!
    ok = proxy_client.post(
        '/api/gateway/v1/admin/login',
        json={'password': 'SuperAdminSecret#2026'},
        headers={'X-Forwarded-For': '198.51.100.10', 'X-Forwarded-Proto': 'https'},
    )
    assert ok.status_code == 200 and ok.json()['authenticated'] is True
    assert 'cablesim_admin_session' in ok.cookies
    assert 'secure' in ok.headers.get('set-cookie', '').lower()

    csrf_blocked = proxy_client.post(
        '/api/gateway/v1/admin/accounts',
        headers={'X-Forwarded-For': '198.51.100.10'},
        json={'username': 'customer01', 'password': 'CustomerPass123'},
    )
    assert csrf_blocked.status_code == 403 and csrf_blocked.json()['detail']['code'] == 'ADMIN_CSRF_REJECTED'

    admin_headers = {'X-CableSim-Admin': '1', 'X-Forwarded-For': '198.51.100.10'}
    created = proxy_client.post('/api/gateway/v1/admin/accounts', headers=admin_headers, json={
        'username': 'customer01',
        'password': 'CustomerPass123',
        'display_name': '某电缆厂技术中心',
        'valid_days': 45,
        'hpc_core_hours': 80.0,
        'ai_calls': 300,
    })
    assert created.status_code == 201

    ssrf = proxy_client.put('/api/gateway/v1/admin/upstream/ai', headers=admin_headers, json={
        'provider_name': 'Bad',
        'base_url': 'http://169.254.169.254/latest/meta-data',
        'api_key': 'sk-secret-value-1234',
        'model': 'deepseek-v4.1-flash',
    })
    assert ssrf.status_code == 422

    bad_ssh = proxy_client.put('/api/gateway/v1/admin/upstream/hpc', headers=admin_headers, json={
        'cluster_name': 'Bad HPC',
        'ssh_host': '-oProxyCommand=evil',
        'ssh_port': 65032,
        'ssh_user': 'hpc_user',
        'ssh_private_key': '-----BEGIN OPENSSH PRIVATE KEY-----\nTESTKEY\n-----END OPENSSH PRIVATE KEY-----',
        'partition': 'dg83',
        'remote_root': '/work/cablesim/jobs',
        'python_path': '/work/cablesim/env/bin/python',
    })
    assert bad_ssh.status_code == 422

    raw_oc_key = 'sk-opencode-test-key-9876'
    raw_ocr_key = 'mistral-ocr-secret-4321'
    saved_ai = proxy_client.put('/api/gateway/v1/admin/upstream/ai', headers=admin_headers, json={
        'provider_name': 'OpenCode API',
        'base_url': 'https://opencode.ai/inference/openai/v1',
        'api_key': raw_oc_key,
        'model': 'deepseek-v4.1-flash',
        'ocr_base_url': 'https://api.mistral.ai/v1',
        'ocr_api_key': raw_ocr_key,
        'ocr_model': 'mistral-ocr-4-1',
    })
    assert saved_ai.status_code == 200 and saved_ai.json()['capabilities']['ai_available'] is True
    assert proxy_client.post('/api/gateway/v1/admin/upstream/ai/test', headers=admin_headers).status_code == 200

    raw_pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nSUPER_SECRET_PEM_MATERIAL\n-----END OPENSSH PRIVATE KEY-----'
    saved_hpc = proxy_client.put('/api/gateway/v1/admin/upstream/hpc', headers=admin_headers, json={
        'cluster_name': '国家超算互联网 · 东方超算云',
        'ssh_host': 'zzeshell.scnet.cn',
        'ssh_port': 65032,
        'ssh_user': 'hpc_user',
        'ssh_private_key': raw_pem,
        'partition': 'dg83',
        'gres': 'dcu:1',
        'remote_root': '/work/cablesim/jobs',
        'python_path': '/work/cablesim/env/bin/python',
    })
    assert saved_hpc.status_code == 200
    assert saved_hpc.json()['capabilities']['hpc_available'] is True
    assert 'cablesim.simulation' in saved_hpc.json()['capabilities']['remote_capabilities']

    view_text = proxy_client.get('/api/gateway/v1/admin/upstream', headers=admin_headers).text
    assert raw_oc_key not in view_text
    assert raw_ocr_key not in view_text
    assert 'SUPER_SECRET_PEM_MATERIAL' not in view_text

    class FakeProc:
        returncode = 0
        stdout = 'slurm 22.05.8\nPython 3.11.9\n'
        stderr = ''

    monkeypatch.setattr('backend.gateway.upstream.subprocess.run', lambda *a, **kw: FakeProc())
    probe_hpc = proxy_client.post('/api/gateway/v1/admin/upstream/hpc/test', headers=admin_headers)
    assert probe_hpc.status_code == 200 and probe_hpc.json()['slurm_version'] == 'slurm 22.05.8'

    monkeypatch.setenv('GATEWAY_ADMIN_PASSWORD', 'RotatedAdminSecret#2027')
    assert proxy_client.get('/api/gateway/v1/admin/overview', headers=admin_headers).status_code == 401


def test_review2_issue1_concurrent_duplicate_hpc_submit_never_rolls_back_inflight_owner(tmp_path: Path):
    """Issue 1: duplicate concurrent submission returns in-progress/existing status and never rolls back owner's reservation or directory."""
    import threading
    from backend.kernel.batch_budget import BudgetLedger
    from backend.kernel.batch_slurm import SlurmBackend

    hpc_profile_path = tmp_path / 'hpc-profile.json'
    atomic(hpc_profile_path, {
        'cluster_name': '测试超算',
        'ssh_alias': 'dg83',
        'partition': 'dg83',
        'remote_root': '/work/cablesim/jobs',
        'python': '/opt/py/bin/python',
        'remote_plugins': ['cablesim.simulation'],
        'maximum_array_tasks': 8,
        'maximum_pending_tasks': 4,
        'accounting_cpus_per_task': 1,
        'max_memory_per_cpu_mb': 6500,
    })

    in_remote_submit = threading.Event()
    release_remote_submit = threading.Event()
    remote_submit_calls = 0

    def make_real_slurm(scoped_profile: dict, ledger_path: Path):
        backend = SlurmBackend(scoped_profile, BudgetLedger(ledger_path))
        backend.stage = lambda d: scoped_profile['remote_root'] + '/' + read(Path(d) / 'plan.json')['id']
        backend.ssh = lambda *_a, **_kw: ''
        backend.upload = lambda *_a, **_kw: 'ok'

        def controlled_call(action: str, _remote: str, req_or_tok: str, *_extra):
            nonlocal remote_submit_calls
            if action == 'submit':
                remote_submit_calls += 1
                sub_tok = req_or_tok.split('/')[-2]
                in_remote_submit.set()
                assert release_remote_submit.wait(timeout=10.0)
                return {'token': sub_tok, 'state': 'submitted', 'job_id': '910001', 'outcome': 'accepted'}
            raise AssertionError(f'unexpected action {action}')

        backend.call = controlled_call
        return backend

    staged_root = tmp_path / 'gw-jobs'
    gw_app = create_gateway_app(
        tmp_path / 'gw-dir/gateway.sqlite',
        hpc_profile=hpc_profile_path,
        jobs_root=staged_root,
        slurm_factory=make_real_slurm,
    )
    gw_app.state.store.create_account('dupuser1', 'StrongPass123', hpc_core_hours=20.0)
    gw_app.state.store.create_account('dupuser2', 'StrongPass123', hpc_core_hours=20.0)
    tok_u1 = gw_app.state.store.authenticate('dupuser1', 'StrongPass123')['token']
    tok_u2 = gw_app.state.store.authenticate('dupuser2', 'StrongPass123')['token']

    plan, plan_sha = _build_remote_research_plan()
    first_holder: dict[str, httpx.Response] = {}

    def run_first_submit():
        with TestClient(gw_app) as c1:
            first_holder['resp'] = c1.post(
                '/api/gateway/v1/hpc/jobs/submit',
                headers={'Authorization': f'Bearer {tok_u1}'},
                json={'plan': plan, 'plan_sha256': plan_sha, 'indices': [0]},
            )

    t1 = threading.Thread(target=run_first_submit)
    t1.start()
    assert in_remote_submit.wait(timeout=15.0)

    # While t1 holds token lock + client.lock in remote submit:
    with TestClient(gw_app) as c2:
        # 1) Same account duplicate request returns 'submitting' without rolling back t1!
        dup_resp = c2.post(
            '/api/gateway/v1/hpc/jobs/submit',
            headers={'Authorization': f'Bearer {tok_u1}'},
            json={'plan': plan, 'plan_sha256': plan_sha, 'indices': [0]},
        )
        assert dup_resp.status_code == 200, dup_resp.text
        assert dup_resp.json()['submission']['state'] == 'submitting'
        assert dup_resp.json()['submission']['job_id'] is None

        # Reservation and staged directory of t1 MUST remain untouched!
        assert gw_app.state.store.account_summary('dupuser1')['hpc_used_core_hours'] > 0.0
        assert (staged_root / 'accounts/dupuser1' / plan['id'] / 'plan.json').is_file()

        # 2) Different account probing same plan_id concurrently still gets 403 PLAN_OWNER_CONFLICT!
        other_resp = c2.post(
            '/api/gateway/v1/hpc/jobs/submit',
            headers={'Authorization': f'Bearer {tok_u2}'},
            json={'plan': plan, 'plan_sha256': plan_sha, 'indices': [0]},
        )
        assert other_resp.status_code == 403 and other_resp.json()['detail']['code'] == 'PLAN_OWNER_CONFLICT'

    release_remote_submit.set()
    t1.join(timeout=15.0)
    r1 = first_holder['resp']
    assert r1.status_code == 200, r1.text
    assert r1.json()['submission']['job_id'] == '910001'
    assert remote_submit_calls == 1
    assert (staged_root / 'accounts/dupuser1' / plan['id'] / 'plan.json').is_file()

    # Post-completion duplicate request returns existing submitted status without invoking remote submit again!
    with TestClient(gw_app) as c3:
        replay = c3.post(
            '/api/gateway/v1/hpc/jobs/submit',
            headers={'Authorization': f'Bearer {tok_u1}'},
            json={'plan': plan, 'plan_sha256': plan_sha, 'indices': [0]},
        )
        assert replay.status_code == 200
        assert replay.json()['submission']['job_id'] == '910001'
        assert remote_submit_calls == 1


def test_review2_issue2_three_state_hpc_submission_syncs_both_ledgers_on_timeout_parse_and_disk_failures(
    tmp_path: Path, monkeypatch
):
    """Issue 2: 3-state outcome (not_submitted, accepted, reconcile_required) keeps GatewayStore and BudgetLedger consistent."""
    if sys.platform == 'win32':
        monkeypatch.setitem(sys.modules, 'fcntl', SimpleNamespace(flock=lambda *_a, **_kw: None, LOCK_EX=2))
    from backend.kernel import batch_remote_agent, batch_slurm
    if sys.platform == 'win32':
        monkeypatch.setattr(batch_remote_agent, 'fcntl', SimpleNamespace(flock=lambda *_a, **_kw: None, LOCK_EX=2), raising=False)
    from backend.kernel.batch_budget import BudgetLedger
    from backend.kernel.batch_slurm import SlurmBackend

    # Verify batch_remote_agent.submit converts sbatch TimeoutExpired into submission_unknown / reconcile_required.
    agent_root = tmp_path / 'remote-agent-test'
    tok_timeout = str(uuid4())
    atomic(agent_root / 'plan.json', {
        'id': str(uuid4()),
        'samples': [{'case_id': 'c1'}],
        'execution': {'slurm_parallelism': 1, 'slurm_wall_seconds': 60, 'slurm_memory_mb': 1024, 'slurm_cpus_per_task': 1},
    })
    req_path = agent_root / 'req.json'
    atomic(req_path, {
        'token': tok_timeout,
        'indices': [0],
        'task_groups': [[0]],
        'retry': False,
        'profile': {'python': '/opt/py/bin/python', 'partition': 'dg83'},
    })

    def raise_sbatch_timeout(*_a, **_kw):
        raise subprocess.TimeoutExpired(cmd=['sbatch'], timeout=45)

    monkeypatch.setattr(batch_remote_agent.subprocess, 'run', raise_sbatch_timeout)
    agent_timeout_res = batch_remote_agent.submit(agent_root, req_path)
    assert agent_timeout_res['state'] == 'submission_unknown'
    assert agent_timeout_res['outcome'] == 'reconcile_required'

    # Now wire real SlurmBackend + BudgetLedger into Gateway!
    hpc_profile_path = tmp_path / 'gw-dir/hpc-config.json'
    atomic(hpc_profile_path, {
        'cluster_name': '测试超算',
        'ssh_alias': 'dg83',
        'partition': 'dg83',
        'remote_root': '/work/cablesim/jobs',
        'python': '/opt/py/bin/python',
        'remote_plugins': ['cablesim.simulation'],
        'maximum_array_tasks': 8,
        'maximum_pending_tasks': 4,
        'accounting_cpus_per_task': 1,
        'max_memory_per_cpu_mb': 6500,
    })

    mode = {'kind': 'normal'}

    def make_slurm(scoped_profile: dict, ledger_path: Path):
        backend = SlurmBackend(scoped_profile, BudgetLedger(ledger_path))
        backend.stage = lambda d: scoped_profile['remote_root'] + '/' + read(Path(d) / 'plan.json')['id']
        backend.ssh = lambda *_a, **_kw: ''
        backend.upload = lambda *_a, **_kw: 'ok'

        def fake_call(action: str, _remote: str, value: str, *_extra):
            if action == 'accounting':
                return {
                    'job_id': '920077',
                    'terminal': True,
                    'actual_cpu_seconds': 360,
                    'request': {'indices': [0], 'task_groups': [[0]], 'retry': False},
                    'accounting': [{'JobID': '920077_0', 'State': 'COMPLETED', 'CPUTimeRAW': '360'}],
                }
            sub_tok = value.split('/')[-2]
            if mode['kind'] == 'sbatch_timeout':
                return {'token': sub_tok, 'state': 'submission_unknown', 'job_id': None, 'outcome': 'reconcile_required'}
            if mode['kind'] == 'json_parse_error':
                raise json.JSONDecodeError('corrupt stdout after sbatch', 'bad', 0)
            return {'token': sub_tok, 'state': 'submitted', 'job_id': '920077', 'outcome': 'accepted'}

        backend.call = fake_call
        return backend

    staged_root = tmp_path / 'gw-dir/jobs'
    ledger_file = tmp_path / 'gw-dir/slurm-budget.sqlite'
    gw_app = create_gateway_app(
        tmp_path / 'gw-dir/gateway.sqlite',
        hpc_profile=hpc_profile_path,
        jobs_root=staged_root,
        slurm_factory=make_slurm,
    )
    gw_app.state.store.create_account('ledgeruser', 'StrongPass123', hpc_core_hours=30.0)
    user_token = gw_app.state.store.authenticate('ledgeruser', 'StrongPass123')['token']
    client = TestClient(gw_app)

    orig_atomic = batch_slurm.atomic

    # Case A: Failure writing request.json right after BudgetLedger.reserve() -> BOTH ledgers release!
    plan_a, sha_a = _build_remote_research_plan()

    def fail_request_json(path, val):
        if Path(path).name == 'request.json':
            raise OSError('disk error writing request.json')
        return orig_atomic(path, val)

    monkeypatch.setattr(batch_slurm, 'atomic', fail_request_json)
    res_a = client.post(
        '/api/gateway/v1/hpc/jobs/submit',
        headers={'Authorization': f'Bearer {user_token}'},
        json={'plan': plan_a, 'plan_sha256': sha_a, 'indices': [0]},
    )
    monkeypatch.setattr(batch_slurm, 'atomic', orig_atomic)
    assert res_a.status_code == 502
    assert gw_app.state.store.account_summary('ledgeruser')['hpc_used_core_hours'] == 0.0
    assert BudgetLedger(ledger_file).summary()['reservations'] == []
    assert not (staged_root / 'accounts/ledgeruser' / plan_a['id']).exists()

    # Case B: Remote JSONDecodeError (a ValueError subclass!) after submit_invoked=True -> BOTH ledgers retain reservation!
    plan_b, sha_b = _build_remote_research_plan()
    mode['kind'] = 'json_parse_error'
    res_b = client.post(
        '/api/gateway/v1/hpc/jobs/submit',
        headers={'Authorization': f'Bearer {user_token}'},
        json={'plan': plan_b, 'plan_sha256': sha_b, 'indices': [0]},
    )
    assert res_b.status_code == 503 and res_b.json()['detail']['code'] == 'HPC_SUBMISSION_UNKNOWN'
    assert gw_app.state.store.account_summary('ledgeruser')['hpc_used_core_hours'] > 0.0
    assert len(BudgetLedger(ledger_file).summary()['reservations']) == 1
    assert (staged_root / 'accounts/ledgeruser' / plan_b['id'] / 'plan.json').is_file()

    # Case C: Remote sbatch ACCEPTED job_id='920077', then local submission.json write raises OSError!
    plan_c, sha_c = _build_remote_research_plan()
    mode['kind'] = 'normal'

    def fail_submission_json(path, val):
        if Path(path).name == 'submission.json':
            raise OSError('local disk write failed after sbatch accepted')
        return orig_atomic(path, val)

    monkeypatch.setattr(batch_slurm, 'atomic', fail_submission_json)
    res_c = client.post(
        '/api/gateway/v1/hpc/jobs/submit',
        headers={'Authorization': f'Bearer {user_token}'},
        json={'plan': plan_c, 'plan_sha256': sha_c, 'indices': [0]},
    )
    monkeypatch.setattr(batch_slurm, 'atomic', orig_atomic)
    assert res_c.status_code == 503 and res_c.json()['detail']['code'] == 'HPC_LOCAL_PERSISTENCE_FAILED'

    # Both GatewayStore AND BudgetLedger MUST record job_id='920077' in 'submitted' state, and plan.json stays intact!
    usage_c = gw_app.state.store.account_usage('ledgeruser')['hpc_jobs']
    row_c = next(j for j in usage_c if j['plan_id'] == plan_c['id'])
    assert row_c['job_id'] == '920077' and row_c['state'] == 'submitted'
    ledger_row_c = next(r for r in BudgetLedger(ledger_file).summary()['reservations'] if r['token'] == row_c['token'])
    assert ledger_row_c['jobs'] == ['920077'] and ledger_row_c['state'] == 'submitted'
    assert (staged_root / 'accounts/ledgeruser' / plan_c['id'] / 'plan.json').is_file()

    # Subsequent poll reconciles and settles actual_cpu_seconds=360 across BOTH ledgers!
    polled = client.get(
        f"/api/gateway/v1/hpc/jobs/{plan_c['id']}/submissions/{row_c['token']}/poll",
        headers={'Authorization': f'Bearer {user_token}'},
    )
    assert polled.status_code == 200 and polled.json()['accounting']['actual_cpu_seconds'] == 360
    settled_c = next(j for j in gw_app.state.store.account_usage('ledgeruser')['hpc_jobs'] if j['plan_id'] == plan_c['id'])
    assert settled_c['state'] == 'accounted' and settled_c['actual_core_hours'] == 0.1


@pytest.mark.parametrize('recover_via', ['submit', 'poll'])
def test_pending_hpc_token_queries_scheduler_under_lock_without_upload(tmp_path, monkeypatch, recover_via):
    from contextlib import contextmanager
    from subprocess import CompletedProcess
    from backend.kernel.batch_budget import BudgetLedger
    from backend.kernel.batch_slurm import SlurmBackend

    if sys.platform == 'win32':
        monkeypatch.setitem(sys.modules, 'fcntl', SimpleNamespace())
    from backend.kernel import batch_remote_agent as agent

    profile_path = tmp_path / 'hpc.json'
    atomic(profile_path, {'ssh_alias': 'fixture', 'remote_root': '/work/jobs', 'python': '/python', 'partition': 'dg83'})
    plan, plan_sha = _build_remote_research_plan()
    remote = tmp_path / 'remote'
    atomic(remote / 'plan.json', plan)
    commands = []
    held_locks = []
    visible = False
    upload_fails = False

    @contextmanager
    def remote_lock(path):
        held_locks.append(path)
        try:
            yield
        finally:
            held_locks.pop()

    def scheduler(args, **kwargs):
        commands.append(args)
        assert held_locks and held_locks[-1].name == 'submit.lock' or args[1] == '--array'
        if args[0] == 'sbatch':
            if len([cmd for cmd in commands if cmd[0] == 'sbatch']) > 1:
                pytest.fail('duplicate sbatch')
            return CompletedProcess(args, -15, stdout='', stderr='')
        if args[0] == 'squeue':
            return CompletedProcess(args, 0, stdout='', stderr='')
        if args[1] == '--array':
            return CompletedProcess(args, 0, stdout='920077_0|COMPLETED|1|60|60|||0:0\n', stderr='')
        name = args[args.index('--name') + 1]
        history = f'920077|{name}\n' if visible else ''
        return CompletedProcess(args, 0, stdout=history, stderr='')

    monkeypatch.setattr(agent, 'lock', remote_lock)
    monkeypatch.setattr(agent.subprocess, 'run', scheduler)

    def slurm_factory(profile, ledger_path):
        slurm = SlurmBackend(profile, ledger_path)
        slurm.stage = lambda _: str(remote)
        slurm.ssh = lambda *_: ''

        def upload(source, destination):
            if upload_fails:
                raise RemoteDisconnected('upload disconnected')
            atomic(Path(destination), read(source))

        def call(action, _root, value):
            if action == 'submit':
                return agent.submit(remote, value)
            assert action == 'accounting'
            return agent.accounting(remote, value)

        slurm.upload = upload
        slurm.call = call
        return slurm

    app = create_gateway_app(tmp_path / 'gateway.sqlite', hpc_profile=profile_path, slurm_factory=slurm_factory)
    store = app.state.store
    store.create_account('engineer', 'StrongPass123')
    bearer = store.authenticate('engineer', 'StrongPass123')['token']
    headers = {'Authorization': f'Bearer {bearer}'}
    client = TestClient(app)
    submit_url = '/api/gateway/v1/hpc/jobs/submit'
    body = {'plan': plan, 'plan_sha256': plan_sha, 'indices': [0]}
    first = client.post(submit_url, headers=headers, json=body)
    assert first.status_code == 200, first.text
    receipt = first.json()['submission']
    assert receipt['outcome'] == 'reconcile_required'
    token = receipt['token']
    poll_url = f"/api/gateway/v1/hpc/jobs/{plan['id']}/submissions/{token}/poll"
    ledger = BudgetLedger(tmp_path / 'slurm-budget.sqlite')
    cluster_before = ledger.summary()
    account_before = store.assert_hpc_owner('engineer', plan['id'], token)

    upload_fails = True
    retry = client.post(submit_url, headers=headers, json=body)
    assert retry.status_code == 200 and retry.json()['submission']['outcome'] == 'reconcile_required'
    assert ledger.summary() == cluster_before
    account_pending = store.assert_hpc_owner('engineer', plan['id'], token)
    assert account_pending['state'] == 'reconcile_required'
    assert account_pending['estimate_seconds'] == account_before['estimate_seconds']

    visible = True
    if recover_via == 'submit':
        recovered = client.post(submit_url, headers=headers, json=body)
        receipt_key = 'submission'
    else:
        recovered = client.get(poll_url, headers=headers)
        receipt_key = 'accounting'
    assert recovered.status_code == 200, recovered.text
    assert recovered.json()[receipt_key]['job_id'] == '920077'
    assert recovered.json()[receipt_key]['actual_cpu_seconds'] == 60
    account = store.assert_hpc_owner('engineer', plan['id'], token)
    assert (account['job_id'], account['actual_seconds'], account['state']) == ('920077', 60, 'accounted')
    cluster = ledger.summary()['reservations'][0]
    assert (cluster['jobs'], cluster['actual_seconds'], cluster['state']) == (['920077'], 60, 'accounted')
    assert read(remote / 'submissions' / token / 'submission.json')['job_id'] == '920077'
    assert [args[0] for args in commands] == ['sbatch', 'squeue', 'sacct', 'squeue', 'sacct', 'sacct']
    assert commands[1][commands[1].index('--name') + 1] == 'csp-' + token.replace('-', '')[:24]


def test_gateway_hpc_estimates_and_submits_with_one_profile_snapshot(tmp_path, monkeypatch):
    from backend.gateway import server
    from backend.kernel.batch_budget import BudgetLedger
    from backend.kernel.batch_slurm import SlurmBackend

    profile_path = tmp_path / 'hpc.json'
    original = {'ssh_alias': 'fixture', 'remote_root': '/work/jobs', 'python': '/python', 'partition': 'dg83',
                'maximum_pending_tasks': 4, 'accounting_cpus_per_task': 2}
    changed = {**original, 'maximum_pending_tasks': 1, 'accounting_cpus_per_task': 4}
    atomic(profile_path, original)
    captured = []
    fail_construction = False

    def factory(profile, ledger_path):
        if fail_construction:
            raise ValueError('invalid backend configuration')
        backend = SlurmBackend(profile, ledger_path)
        captured.append(profile)
        backend.stage = lambda _: '/work/stage'
        backend.ssh = lambda *_: ''
        backend.upload = lambda *_: ''
        backend.call = lambda _action, _root, path: {
            'state': 'submitted', 'token': path.split('/')[-2], 'job_id': '123',
        }
        return backend

    # Admission and allocation estimates run normally. Freeze only the saved
    # plan since this test changes settings at the account reservation boundary.
    def stage(root, body, validated, **kwargs):
        directory = root / body.plan['id']
        atomic(directory / 'plan.json', body.plan)
        return directory, body.plan

    monkeypatch.setattr(server, 'stage_trusted_job', stage)
    app = create_gateway_app(tmp_path / 'gateway.sqlite', hpc_profile=profile_path, slurm_factory=factory)
    store = app.state.store
    store.create_account('engineer', 'StrongPass123')
    bearer = store.authenticate('engineer', 'StrongPass123')['token']
    client = TestClient(app)
    reserve = store.reserve_hpc

    def reserve_then_edit_profile(*args, **kwargs):
        result = reserve(*args, **kwargs)
        atomic(profile_path, changed)
        return result

    monkeypatch.setattr(store, 'reserve_hpc', reserve_then_edit_profile)

    def submit_pair():
        plan, plan_sha = _build_remote_research_plan(
            case_array=True, cases=[
                {'case_id': case_id, 'input': {'schema_version': 'cablesim.domain/1'}, 'parameters': {}}
                for case_id in ('c1', 'c2')
            ],
        )
        response = client.post('/api/gateway/v1/hpc/jobs/submit', headers={'Authorization': f'Bearer {bearer}'},
                               json={'plan': plan, 'plan_sha256': plan_sha, 'indices': [0, 1]})
        return plan, response

    plan, response = submit_pair()
    assert response.status_code == 200, response.text
    token, seconds = estimate_submission_seconds(plan, [0, 1], original)
    assert token != estimate_submission_seconds(plan, [0, 1], changed)[0]
    assert captured[0]['maximum_pending_tasks'] == original['maximum_pending_tasks']
    assert response.json()['submission']['token'] == token
    assert store.assert_hpc_owner('engineer', plan['id'], token)['estimate_seconds'] == seconds
    ledger = BudgetLedger(tmp_path / 'slurm-budget.sqlite')
    assert ledger.summary()['reservations'][0]['estimate_seconds'] == seconds

    fail_construction = True
    failed_plan, failed = submit_pair()
    assert failed.status_code == 502, failed.text
    assert not store.plan_has_allocations(failed_plan['id'])
    assert len(ledger.summary()['reservations']) == 1


@pytest.mark.parametrize('intermediate_plan_binding', [False, True])
def test_review2_issue3_upgrade_from_dfd5d91f_legacy_hpc_layout_and_conflict_quarantine(
    tmp_path: Path, monkeypatch, intermediate_plan_binding: bool,
):
    """Issue 3 & Non-blocking 2: upgrade from dfd5d91f schema + shared jobs/<plan_id> preserves poll/cancel/collect & quarantines conflicts."""
    import sqlite3
    from backend.gateway.store import hash_password, iso_utc

    monkeypatch.setenv('GATEWAY_ADMIN_PASSWORD', 'UpgradeAdmin#2026')
    gw_dir = tmp_path / 'legacy-gateway-data'
    gw_dir.mkdir(parents=True)
    db_path = gw_dir / 'gateway.sqlite'
    jobs_dir = gw_dir / 'jobs'
    jobs_dir.mkdir()
    hpc_profile_path = gw_dir / 'hpc-config.json'
    atomic(hpc_profile_path, {
        'cluster_name': '东方超算云',
        'ssh_alias': 'dg83',
        'partition': 'dg83',
        'remote_root': '/work/cablesim/jobs',
        'python': '/opt/py/bin/python',
        'remote_plugins': ['cablesim.simulation'],
    })

    # 1. Create exact dfd5d91f SQLite tables (NO hpc_plans, NO hpc_plan_conflicts, NO reservation_id, old ai_usages columns).
    now_str = iso_utc()
    expiry_str = '2028-12-31T00:00:00+00:00'
    salt = '11' * 16
    pw_hash = hash_password('LegacyPass123', salt)
    plan_owned, sha_owned = _build_remote_research_plan()
    plan_conflict, sha_conflict = _build_remote_research_plan()
    tok_owned = str(uuid4())
    tok_conf_a = str(uuid4())
    tok_conf_b = str(uuid4())

    raw_db = sqlite3.connect(db_path)
    try:
        raw_db.executescript('''
            CREATE TABLE accounts(
                username TEXT PRIMARY KEY,
                display_name TEXT NOT NULL,
                password_salt TEXT NOT NULL,
                password_hash TEXT NOT NULL,
                disabled INTEGER NOT NULL DEFAULT 0,
                expires_at TEXT NOT NULL,
                hpc_limit_seconds INTEGER NOT NULL,
                ai_limit_calls INTEGER NOT NULL,
                note TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE sessions(
                token_sha256 TEXT PRIMARY KEY,
                username TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                revoked INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );
            CREATE TABLE hpc_allocations(
                token TEXT PRIMARY KEY,
                username TEXT NOT NULL,
                plan_id TEXT NOT NULL,
                estimate_seconds INTEGER NOT NULL,
                actual_seconds INTEGER,
                state TEXT NOT NULL,
                job_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE ai_usages(
                id TEXT PRIMARY KEY,
                username TEXT NOT NULL,
                idempotency_key TEXT NOT NULL,
                operation TEXT NOT NULL,
                units INTEGER NOT NULL,
                prompt_tokens INTEGER NOT NULL,
                completion_tokens INTEGER NOT NULL,
                response_json TEXT NOT NULL,
                telemetry_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                UNIQUE(username, idempotency_key)
            );
            CREATE TABLE admin_sessions(
                token_sha256 TEXT PRIMARY KEY,
                password_sha256 TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                revoked INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );
        ''')
        for uname in ('eng_a', 'eng_b', 'eng_c'):
            raw_db.execute(
                'INSERT INTO accounts VALUES(?,?,?,?,0,?,?,?, "", ?, ?)',
                (uname, uname, salt, pw_hash, expiry_str, 360000, 100, now_str, now_str),
            )
        # Unique owner legacy allocation for eng_a:
        raw_db.execute(
            'INSERT INTO hpc_allocations VALUES(?,?,?,?,NULL,?,?,?,?)',
            (tok_owned, 'eng_a', plan_owned['id'], 1800, 'submitted', '770001', now_str, now_str),
        )
        # Conflicted shared plan_id in legacy DB between eng_a and eng_b:
        raw_db.execute(
            'INSERT INTO hpc_allocations VALUES(?,?,?,?,NULL,?,?,?,?)',
            (tok_conf_a, 'eng_a', plan_conflict['id'], 1800, 'submitted', '770002', now_str, now_str),
        )
        raw_db.execute(
            'INSERT INTO hpc_allocations VALUES(?,?,?,?,NULL,?,?,?,?)',
            (tok_conf_b, 'eng_b', plan_conflict['id'], 1800, 'submitted', '770003', now_str, now_str),
        )
        if intermediate_plan_binding:
            # bc2249c1 backfilled hpc_plans when it reused the existing reservation.
            raw_db.execute('''CREATE TABLE hpc_plans(
                plan_id TEXT PRIMARY KEY, username TEXT NOT NULL, plan_sha256 TEXT NOT NULL,
                created_at TEXT NOT NULL, FOREIGN KEY(username) REFERENCES accounts(username)
            )''')
            raw_db.execute('INSERT INTO hpc_plans VALUES(?,?,?,?)', (plan_owned['id'], 'eng_a', sha_owned, now_str))
        raw_db.commit()
    finally:
        raw_db.close()

    # 2. Populate dfd5d91f shared local directories: jobs/<plan_id>/plan.json
    legacy_owned_dir = jobs_dir / plan_owned['id']
    atomic(legacy_owned_dir / 'plan.json', plan_owned)
    atomic(legacy_owned_dir / 'integrity.json', {'plan_sha256': sha_owned})
    atomic(legacy_owned_dir / 'submissions' / tok_owned / 'submission.json', {
        'state': 'submitted',
        'token': tok_owned,
        'job_id': '770001',
    })

    legacy_conflict_dir = jobs_dir / plan_conflict['id']
    atomic(legacy_conflict_dir / 'plan.json', plan_conflict)
    atomic(legacy_conflict_dir / 'integrity.json', {'plan_sha256': sha_conflict})

    observed_remote_roots: list[tuple[str, str]] = []
    backends: dict[str, FakeSlurmBackend] = {}

    def slurm_factory(scoped_profile: dict, ledger_path: Path):
        rroot = scoped_profile['remote_root']
        if rroot not in backends:
            inst = FakeSlurmBackend(scoped_profile, ledger_path)
            inst.build_valid_research_archive(plan_owned, tok_owned)
            backends[rroot] = inst
        observed_remote_roots.append(('build', rroot))
        return backends[rroot]

    # 3. Boot upgraded gateway app on the dfd5d91f data directory!
    gw_app = create_gateway_app(
        db_path,
        hpc_profile=hpc_profile_path,
        jobs_root=jobs_dir,
        slurm_factory=slurm_factory,
    )
    client = TestClient(gw_app)
    tok_a = gw_app.state.store.authenticate('eng_a', 'LegacyPass123')['token']
    tok_b = gw_app.state.store.authenticate('eng_b', 'LegacyPass123')['token']
    tok_c = gw_app.state.store.authenticate('eng_c', 'LegacyPass123')['token']

    # Verify directory migration & conflict quarantine:
    assert not legacy_owned_dir.exists()
    assert (jobs_dir / 'accounts/eng_a' / plan_owned['id'] / 'plan.json').is_file()
    assert read(jobs_dir / 'accounts/eng_a' / plan_owned['id'] / 'integrity.json')['owner'] == 'eng_a'
    assert gw_app.state.store.assert_hpc_owner('eng_a', plan_owned['id'], tok_owned)['remote_scope'] == 'legacy_root'
    assert not legacy_conflict_dir.exists()
    assert (jobs_dir / 'quarantine-conflicts' / plan_conflict['id'] / 'plan.json').is_file()
    assert not (jobs_dir / 'accounts/eng_a' / plan_conflict['id']).exists()
    assert not (jobs_dir / 'accounts/eng_b' / plan_conflict['id']).exists()

    # Verify owner eng_a can poll, cancel, AND collect the legacy job using legacy remote_root '/work/cablesim/jobs'!
    poll_res = client.get(
        f"/api/gateway/v1/hpc/jobs/{plan_owned['id']}/submissions/{tok_owned}/poll",
        headers={'Authorization': f'Bearer {tok_a}'},
    )
    assert poll_res.status_code == 200, poll_res.text
    assert observed_remote_roots[-1] == ('build', '/work/cablesim/jobs')

    cancel_res = client.post(
        f"/api/gateway/v1/hpc/jobs/{plan_owned['id']}/submissions/{tok_owned}/cancel",
        headers={'Authorization': f'Bearer {tok_a}'},
    )
    assert cancel_res.status_code == 200

    collect_res = client.post(
        f"/api/gateway/v1/hpc/jobs/{plan_owned['id']}/submissions/{tok_owned}/collect",
        headers={'Authorization': f'Bearer {tok_a}'},
    )
    assert collect_res.status_code == 200 and len(collect_res.headers.get('x-artifact-sha256', '')) == 64

    # Other user eng_b cannot access eng_a's migrated legacy job (404):
    assert client.get(
        f"/api/gateway/v1/hpc/jobs/{plan_owned['id']}/submissions/{tok_owned}/poll",
        headers={'Authorization': f'Bearer {tok_b}'},
    ).status_code == 404

    # Conflicted legacy plan returns 409 HPC_PLAN_CONFLICT_RECONCILE for eng_a/eng_b, 404 for unrelated eng_c:
    conf_a = client.get(
        f"/api/gateway/v1/hpc/jobs/{plan_conflict['id']}/submissions/{tok_conf_a}/poll",
        headers={'Authorization': f'Bearer {tok_a}'},
    )
    assert conf_a.status_code == 409 and conf_a.json()['detail']['code'] == 'HPC_PLAN_CONFLICT_RECONCILE'
    assert client.get(
        f"/api/gateway/v1/hpc/jobs/{plan_conflict['id']}/submissions/{tok_conf_a}/poll",
        headers={'Authorization': f'Bearer {tok_c}'},
    ).status_code == 404

    # Admin overview surfaces conflicted legacy plans for reconciliation:
    assert client.post('/api/gateway/v1/admin/login', json={'password': 'UpgradeAdmin#2026'}).status_code == 200
    overview = client.get('/api/gateway/v1/admin/overview', headers={'X-CableSim-Admin': '1'}).json()
    assert overview['totals']['hpc_conflict_plans_count'] == 1
    assert overview['hpc_conflict_plans'][0]['plan_id'] == plan_conflict['id']


def test_review2_issue4_ocr_single_image_forces_page_zero_and_unknown_usage_stays_reconcilable(tmp_path: Path, monkeypatch):
    """Issue 4 & Non-blocking 1: single-image OCR sends pages=[0], excess OCR pages & bad token usage stay reconcilable, outbound Idempotency-Key derived per account+op."""
    monkeypatch.setenv('GATEWAY_AI_BASE_URL', 'https://ai.provider.example/v1')
    monkeypatch.setenv('GATEWAY_AI_API_KEY', 'sk-ai-key-4444')
    monkeypatch.setenv('GATEWAY_AI_MODEL', 'deepseek-v4.1-flash')
    monkeypatch.setenv('GATEWAY_OCR_BASE_URL', 'https://ocr.provider.example/v1')
    monkeypatch.setenv('GATEWAY_OCR_API_KEY', 'sk-ocr-key-4444')
    monkeypatch.setenv('GATEWAY_OCR_MODEL', 'mistral-ocr-4-1')

    observed_requests: list[tuple[str, str, dict]] = []
    behavior = {'ocr_reported_pages': 1, 'ai_usage': {'prompt_tokens': 12, 'completion_tokens': 4}}

    def mock_upstream(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode('utf-8'))
        observed_requests.append((str(req.url), req.headers.get('Idempotency-Key', ''), body))
        if str(req.url).endswith('/ocr'):
            count = behavior['ocr_reported_pages']
            return httpx.Response(200, json={
                'model': body['model'],
                'pages': [{'blocks': []} for _ in range(count)],
                'usage_info': {'pages_processed': count},
            })
        return httpx.Response(200, json={
            'model': body['model'],
            'choices': [{'message': {'content': 'ok'}}],
            'usage': behavior['ai_usage'],
        })

    gw_app = create_gateway_app(
        tmp_path / 'gw-i4.sqlite',
        hpc_profile=tmp_path / 'no-hpc.json',
        jobs_root=tmp_path / 'jobs',
        ai_transport=httpx.MockTransport(mock_upstream),
    )
    gw_app.state.store.create_account('acct_one', 'StrongPass123', ai_calls=10)
    gw_app.state.store.create_account('acct_two', 'StrongPass123', ai_calls=10)
    gw_app.state.store.create_account('acct_three', 'StrongPass123', ai_calls=10)
    tok1 = gw_app.state.store.authenticate('acct_one', 'StrongPass123')['token']
    tok2 = gw_app.state.store.authenticate('acct_two', 'StrongPass123')['token']
    tok3 = gw_app.state.store.authenticate('acct_three', 'StrongPass123')['token']
    client = TestClient(gw_app)

    # 1. Single-image OCR without pages explicitly forwards pages=[0] to upstream!
    ok_single = client.post(
        '/api/gateway/v1/ai/v1/ocr',
        headers={'Authorization': f'Bearer {tok1}', 'Idempotency-Key': 'shared-idem-1'},
        json={'document': {'type': 'image_url', 'image_url': 'https://files.example.com/disguised.png'}},
    )
    assert ok_single.status_code == 200
    assert observed_requests[-1][2]['pages'] == [0]
    idem_acct1_ocr = observed_requests[-1][1]
    assert idem_acct1_ocr.startswith('csp-') and idem_acct1_ocr != 'shared-idem-1'

    # Non-blocking 1: Same client Idempotency-Key across different accounts / operations derives distinct outbound keys!
    assert client.post(
        '/api/gateway/v1/ai/v1/ocr',
        headers={'Authorization': f'Bearer {tok2}', 'Idempotency-Key': 'shared-idem-1'},
        json={'document': {'type': 'image_url', 'image_url': 'https://files.example.com/disguised.png'}},
    ).status_code == 200
    idem_acct2_ocr = observed_requests[-1][1]
    assert client.post(
        '/api/gateway/v1/ai/v1/chat/completions',
        headers={'Authorization': f'Bearer {tok3}', 'Idempotency-Key': 'shared-idem-1'},
        json={'messages': [{'role': 'user', 'content': 'hi'}]},
    ).status_code == 200
    idem_acct3_chat = observed_requests[-1][1]
    assert len({idem_acct1_ocr, idem_acct2_ocr, idem_acct3_chat}) == 3

    # 2. If upstream OCR ignores pages=[0] and reports 4 processed pages: record is NOT deleted; all 4 units are charged as reconcile_required!
    behavior['ocr_reported_pages'] = 4
    used_before = gw_app.state.store.account_summary('acct_one')['ai_used_calls']
    exceeded = client.post(
        '/api/gateway/v1/ai/v1/ocr',
        headers={'Authorization': f'Bearer {tok1}', 'Idempotency-Key': 'ocr-overrun-key'},
        json={'document': {'type': 'image_url', 'image_url': 'https://files.example.com/multipage.png'}},
    )
    assert exceeded.status_code == 502 and exceeded.json()['detail']['code'] == 'UPSTREAM_OCR_PAGES_EXCEEDED'
    after_overrun = gw_app.state.store.account_usage('acct_one')
    assert after_overrun['account']['ai_used_calls'] == used_before + 4
    overrun_row = next(c for c in after_overrun['ai_calls'] if c['idempotency_key'] == 'ocr-overrun-key')
    assert overrun_row['state'] == 'reconcile_required' and overrun_row['units'] == 4

    # 3. Malformed token count (e.g. non-integer string or bool) transitions to reconcile_required (never crashes into permanent 'reserved'!).
    behavior['ai_usage'] = {'prompt_tokens': 'corrupt-token-count', 'completion_tokens': True}
    bad_usage = client.post(
        '/api/gateway/v1/ai/v1/chat/completions',
        headers={'Authorization': f'Bearer {tok1}', 'Idempotency-Key': 'bad-tokens-key'},
        json={'messages': [{'role': 'user', 'content': 'check'}]},
    )
    assert bad_usage.status_code == 502 and bad_usage.json()['detail']['code'] == 'UPSTREAM_INVALID_USAGE'
    bad_row = next(c for c in gw_app.state.store.account_usage('acct_one')['ai_calls'] if c['idempotency_key'] == 'bad-tokens-key')
    assert bad_row['state'] == 'reconcile_required' and bad_row['units'] == 1

    # Retrying the same Idempotency-Key returns 409 IDEMPOTENCY_RECONCILE_REQUIRED (NOT stuck in IDEMPOTENCY_IN_PROGRESS) without hitting upstream!
    hits_before = len(observed_requests)
    retry_reconcile = client.post(
        '/api/gateway/v1/ai/v1/chat/completions',
        headers={'Authorization': f'Bearer {tok1}', 'Idempotency-Key': 'bad-tokens-key'},
        json={'messages': [{'role': 'user', 'content': 'check'}]},
    )
    assert retry_reconcile.status_code == 409
    assert retry_reconcile.json()['detail']['code'] == 'IDEMPOTENCY_RECONCILE_REQUIRED'
    assert len(observed_requests) == hits_before


@pytest.fixture
def metered_gateway(tmp_path, monkeypatch):
    monkeypatch.setenv('GATEWAY_AI_BASE_URL', 'https://ai.example/v1')
    monkeypatch.setenv('GATEWAY_AI_API_KEY', 'fixture-ai-secret')
    monkeypatch.setenv('GATEWAY_AI_MODEL', 'fixture-ai')
    monkeypatch.setenv('GATEWAY_OCR_BASE_URL', 'https://ocr.example/v1')
    monkeypatch.setenv('GATEWAY_OCR_API_KEY', 'fixture-ocr-secret')
    requests = []
    upstream = SimpleNamespace(respond=lambda _: httpx.Response(200, json={}))

    def transport(request):
        requests.append(request)
        return upstream.respond(request)

    app = create_gateway_app(tmp_path / 'gateway.sqlite', ai_transport=httpx.MockTransport(transport))
    store = app.state.store
    store.create_account('engineer', 'StrongPass123', ai_calls=30)
    token = store.authenticate('engineer', 'StrongPass123')['token']
    return TestClient(app), store, token, upstream, requests


@pytest.mark.parametrize(('mode', 'payload', 'code', 'units'), [
    ('ocr', {'model': 'fixture'}, 'UPSTREAM_OCR_PAGES_UNKNOWN', 3),
    ('ocr', {'usage_info': {'pages_processed': 0}, 'pages': []}, 'UPSTREAM_OCR_PAGES_UNKNOWN', 3),
    ('ocr', {'usage_info': {'pages_processed': 2**63}}, 'UPSTREAM_INVALID_USAGE', 3),
    ('json', {'usage': {'prompt_tokens': 2**63}}, 'UPSTREAM_INVALID_USAGE', 1),
    ('sse', {'usage': {'completion_tokens': 2**63}}, 'UPSTREAM_INVALID_USAGE', 1),
])
def test_unknown_or_unstorable_usage_keeps_the_original_reservation(metered_gateway, mode, payload, code, units):
    client, store, token, upstream, requests = metered_gateway
    endpoint = '/api/gateway/v1/ai/v1/'
    if mode == 'ocr':
        endpoint += 'ocr'
        body = {'document': {'type': 'document_url', 'document_url': 'https://files.example/doc.pdf'}, 'pages': [0, 1, 2]}
    else:
        endpoint += 'chat/completions'
        body = {'messages': [], 'stream': mode == 'sse'}
    if mode == 'sse':
        upstream.respond = lambda _: httpx.Response(
            200, headers={'content-type': 'text/event-stream'}, content=f'data: {json.dumps(payload)}\n\ndata: [DONE]\n\n',
        )
    else:
        upstream.respond = lambda _: httpx.Response(200, json=payload)
    headers = {'Authorization': f'Bearer {token}', 'Idempotency-Key': 'pending-usage'}
    response = client.post(endpoint, headers=headers, json=body)
    if mode == 'sse':
        assert response.status_code == 200
    else:
        assert response.status_code == 502 and response.json()['detail']['code'] == code
    usage = store.account_usage('engineer')['ai_calls'][0]
    assert (usage['state'], usage['units']) == ('reconcile_required', units)
    with store.transaction(write=False) as db:
        response_json = db.execute('SELECT response_json FROM ai_usages').fetchone()['response_json']
    assert json.loads(response_json)['code'] == code
    assert usage['prompt_tokens'] == usage['completion_tokens'] == 0
    replay = client.post(endpoint, headers=headers, json=body)
    assert replay.status_code == 409 and replay.json()['detail']['code'] == 'IDEMPOTENCY_RECONCILE_REQUIRED'
    assert len(requests) == 1


def test_ocr_counts_reported_pages_or_returned_list_and_stores_large_valid_tokens(metered_gateway):
    client, store, token, upstream, _ = metered_gateway
    largest = 2**63 - 1
    body = {'document': {'type': 'document_url', 'document_url': 'https://files.example/doc.pdf'}, 'pages': [0, 1, 2]}
    for key, payload in (
        ('pages', {'pages': [{}, {}], 'usage_info': {'prompt_tokens': largest}}),
        ('count', {'usage_info': {'pages_processed': 3, 'completion_tokens': largest}}),
    ):
        upstream.respond = lambda _: httpx.Response(200, json=payload)
        response = client.post('/api/gateway/v1/ai/v1/ocr',
                               headers={'Authorization': f'Bearer {token}', 'Idempotency-Key': key}, json=body)
        assert response.status_code == 200, response.text
    summary = store.account_summary('engineer')
    assert summary['ai_used_calls'] == 5
    assert summary['ai_total_tokens'] == 2 * largest


@pytest.mark.parametrize(('endpoint', 'body'), [
    ('chat/completions', {'messages': []}),
    ('ocr', {'document': {'type': 'image_url', 'image_url': 'https://files.example/image.png'}}),
])
@pytest.mark.parametrize(('status', 'expected_replay'), [(502, 409), (504, 409), (429, 502)])
def test_ai_and_ocr_proxy_retains_indeterminate_http_responses(metered_gateway, endpoint, body, status, expected_replay):
    client, store, token, upstream, requests = metered_gateway
    upstream.respond = lambda _: httpx.Response(status)
    url = '/api/gateway/v1/ai/v1/' + endpoint
    headers = {'Authorization': f'Bearer {token}', 'Idempotency-Key': 'sent-request'}
    assert client.post(url, headers=headers, json=body).status_code == 502
    assert client.post(url, headers=headers, json=body).status_code == expected_replay
    calls = store.account_usage('engineer')['ai_calls']
    if expected_replay == 409:
        assert len(requests) == 1
        assert calls[0]['state'] == 'reconcile_required' and calls[0]['units'] == 1
        with store.transaction(write=False) as db:
            telemetry = db.execute('SELECT telemetry_json FROM ai_usages').fetchone()['telemetry_json']
        assert json.loads(telemetry)['upstream_status'] == status
    else:
        assert len(requests) == 2 and not calls


def test_ai_credentials_reject_controls_and_transport_errors_omit_bearer(metered_gateway, monkeypatch):
    from backend.gateway.upstream import UpdateUpstreamAiRequest, UpstreamManager

    client, store, token, upstream, requests = metered_gateway
    manager = UpstreamManager(store.path.parent, store.path.parent / 'hpc.json')
    ai_origin = 'https://ai.example'
    ocr_origin = 'https://ocr.example'
    invalid = '\tfixture-invalid-key\n'
    config = {'base_url': ai_origin + '/v1', 'model': 'fixture-ai', 'ocr_base_url': ocr_origin + '/v1'}
    for field in ('api_key', 'ocr_api_key'):
        with pytest.raises(GatewayError) as denied:
            manager.save_ai(UpdateUpstreamAiRequest(**config, **{field: invalid}))
        assert denied.value.code == 'INVALID_UPSTREAM_KEY'
        assert 'fixture-invalid-key' not in str(denied.value)
        assert not manager.ai_path.exists()
    atomic_private(manager.ai_path, {**config, 'api_key': invalid, 'ocr_api_key': invalid,
                                    'api_key_origin': ai_origin, 'ocr_key_origin': ocr_origin})
    resolved = manager.resolve_ai()
    assert not resolved['available'] and not resolved['ocr_available']
    assert resolved['key'] == resolved['ocr_key'] == ''
    manager.ai_path.unlink()
    with monkeypatch.context() as env:
        env.setenv('GATEWAY_AI_API_KEY', invalid)
        env.setenv('GATEWAY_OCR_API_KEY', invalid)
        env.delenv('MISTRAL_API_KEY', raising=False)
        assert not manager.resolve_ai()['available'] and not manager.resolve_ai()['ocr_available']

    def illegal_header(request):
        raise httpx.LocalProtocolError(f"Illegal header value {request.headers['Authorization']!r}", request=request)

    upstream.respond = illegal_header
    response = client.post('/api/gateway/v1/ai/v1/chat/completions',
                           headers={'Authorization': f'Bearer {token}'}, json={'messages': []})
    assert response.status_code == 503 and 'fixture-ai-secret' not in response.text
    with store.transaction(write=False) as db:
        row = db.execute('SELECT state, response_json FROM ai_usages').fetchone()
    assert row['state'] == 'reconcile_required'
    assert json.loads(row['response_json']) == {'_reconcile_required': True, 'code': 'UPSTREAM_DISCONNECTED'}
    with pytest.raises(GatewayError) as probe:
        manager.probe_ai(transport=httpx.MockTransport(illegal_header))
    assert probe.value.code == 'AI_PROBE_UNREACHABLE'
    assert 'fixture-ai-secret' not in str(probe.value)
    assert len(requests) == 1


def test_review2_issue5_legacy_upstream_keys_without_origin_paused_independently_until_rebound(tmp_path: Path, monkeypatch):
    """Issue 5: legacy upstream-ai.json without api_key_origin/ocr_key_origin pauses AI & OCR independently until re-entered or confirmed."""
    monkeypatch.setenv('GATEWAY_ADMIN_PASSWORD', 'RebindAdmin#2026')
    for env_key in ('MISTRAL_API_KEY', 'GATEWAY_AI_BASE_URL', 'GATEWAY_AI_API_KEY', 'GATEWAY_OCR_BASE_URL', 'GATEWAY_OCR_API_KEY'):
        monkeypatch.delenv(env_key, raising=False)

    gw_dir = tmp_path / 'gw-legacy-ai'
    gw_dir.mkdir(parents=True)
    # Simulate dfd5d91f upstream-ai.json where base_url was changed to new-ai.example.com while old Mistral key remained!
    atomic_private(gw_dir / 'upstream-ai.json', {
        'provider_name': 'NewProvider',
        'base_url': 'https://new-ai.example.com/v1',
        'api_key': 'legacy-leaked-mistral-key-0001',
        'model': 'new-model-v1',
        'ocr_base_url': 'https://api.mistral.ai/v1',
        'ocr_api_key': 'legacy-valid-mistral-ocr-key-0002',
        'ocr_model': 'mistral-ocr-4-1',
    })

    outbound_auth: list[tuple[str, str]] = []

    def mock_upstream(req: httpx.Request) -> httpx.Response:
        outbound_auth.append((str(req.url), req.headers.get('Authorization', '')))
        if str(req.url).endswith('/ocr'):
            return httpx.Response(200, json={
                'model': 'mistral-ocr-4-1',
                'pages': [{'blocks': [{'text': 'ok'}]}],
                'usage_info': {'pages_processed': 1},
            })
        return httpx.Response(200, json={
            'model': 'new-model-v1',
            'choices': [{'message': {'content': '{"ok": true}'}}],
            'usage': {'prompt_tokens': 4, 'completion_tokens': 2},
        })

    gw_app = create_gateway_app(
        gw_dir / 'gateway.sqlite',
        hpc_profile=gw_dir / 'no-hpc.json',
        jobs_root=gw_dir / 'jobs',
        ai_transport=httpx.MockTransport(mock_upstream),
    )
    gw_app.state.store.create_account('u1', 'StrongPass123', ai_calls=10)
    user_token = gw_app.state.store.authenticate('u1', 'StrongPass123')['token']
    client = TestClient(gw_app)

    # 1. Both channels start PAUSED and refuse proxy & probe without sending any key!
    health = client.get('/api/gateway/v1/health').json()
    assert health['ai_available'] is False and health['ocr_available'] is False

    ai_res = client.post(
        '/api/gateway/v1/ai/v1/chat/completions',
        headers={'Authorization': f'Bearer {user_token}'},
        json={'messages': [{'role': 'user', 'content': 'hi'}]},
    )
    assert ai_res.status_code == 503 and ai_res.json()['detail']['code'] == 'GATEWAY_AI_KEY_REBIND_REQUIRED'

    ocr_res = client.post(
        '/api/gateway/v1/ai/v1/ocr',
        headers={'Authorization': f'Bearer {user_token}'},
        json={'document': {'type': 'image_url', 'image_url': 'data:image/png;base64,AA=='}},
    )
    assert ocr_res.status_code == 503 and ocr_res.json()['detail']['code'] == 'GATEWAY_OCR_KEY_REBIND_REQUIRED'

    assert client.post('/api/gateway/v1/admin/login', json={'password': 'RebindAdmin#2026'}).status_code == 200
    admin_hdr = {'X-CableSim-Admin': '1'}
    probe_blocked = client.post('/api/gateway/v1/admin/upstream/ai/test', headers=admin_hdr)
    assert probe_blocked.status_code == 422 and probe_blocked.json()['detail']['code'] == 'AI_KEY_REBIND_REQUIRED'
    assert outbound_auth == []

    view0 = client.get('/api/gateway/v1/admin/upstream', headers=admin_hdr).json()['ai']
    assert view0['api_key_rebind_required'] is True and view0['ocr_key_rebind_required'] is True
    assert 'legacy-leaked-mistral-key-0001' not in json.dumps(view0)

    # 2. Admin confirms ONLY OCR binding while leaving AI paused -> OCR resumes independently, AI stays paused!
    confirm_ocr_only = client.put('/api/gateway/v1/admin/upstream/ai', headers=admin_hdr, json={
        'provider_name': 'NewProvider',
        'base_url': 'https://new-ai.example.com/v1',
        'api_key': '',
        'confirm_api_key_origin': False,
        'model': 'new-model-v1',
        'ocr_base_url': 'https://api.mistral.ai/v1',
        'ocr_api_key': '',
        'confirm_ocr_key_origin': True,
        'ocr_model': 'mistral-ocr-4-1',
    })
    assert confirm_ocr_only.status_code == 200
    assert confirm_ocr_only.json()['ai']['ocr_available'] is True
    assert confirm_ocr_only.json()['ai']['available'] is False
    assert confirm_ocr_only.json()['ai']['api_key_rebind_required'] is True

    assert client.post(
        '/api/gateway/v1/ai/v1/ocr',
        headers={'Authorization': f'Bearer {user_token}'},
        json={'document': {'type': 'image_url', 'image_url': 'data:image/png;base64,AA=='}},
    ).status_code == 200
    assert outbound_auth == [('https://api.mistral.ai/v1/ocr', 'Bearer legacy-valid-mistral-ocr-key-0002')]

    # AI is STILL paused and never sends legacy-leaked-mistral-key-0001 to new-ai.example.com!
    assert client.post(
        '/api/gateway/v1/ai/v1/chat/completions',
        headers={'Authorization': f'Bearer {user_token}'},
        json={'messages': [{'role': 'user', 'content': 'hi'}]},
    ).status_code == 503
    assert len(outbound_auth) == 1

    # 3. Admin supplies fresh AI key for new-ai.example.com -> AI resumes with fresh key only!
    reenter_ai = client.put('/api/gateway/v1/admin/upstream/ai', headers=admin_hdr, json={
        'provider_name': 'NewProvider',
        'base_url': 'https://new-ai.example.com/v1',
        'api_key': 'sk-fresh-new-provider-key-9999',
        'model': 'new-model-v1',
        'ocr_base_url': 'https://api.mistral.ai/v1',
        'ocr_api_key': '',
        'ocr_model': 'mistral-ocr-4-1',
    })
    assert reenter_ai.status_code == 200 and reenter_ai.json()['ai']['available'] is True
    assert client.post(
        '/api/gateway/v1/ai/v1/chat/completions',
        headers={'Authorization': f'Bearer {user_token}'},
        json={'messages': [{'role': 'user', 'content': 'hi'}]},
    ).status_code == 200
    assert outbound_auth[-1] == ('https://new-ai.example.com/v1/chat/completions', 'Bearer sk-fresh-new-provider-key-9999')
    assert all('legacy-leaked-mistral-key-0001' not in auth for _, auth in outbound_auth)


def test_review2_issue6_plaintext_loopback_ip_pinning_and_desktop_proxy_bypass(tmp_path: Path, monkeypatch):
    """Issue 6: gateway http://localhost rejects public DNS resolution; desktop loopback ignores HTTP_PROXY across login/refresh/logout/cloud calls."""
    from http.server import BaseHTTPRequestHandler, HTTPServer
    import threading
    import uvicorn
    from backend.gateway.upstream import enforce_upstream_outbound_policy, validate_upstream_url
    from backend.kernel.cloud_account import _LoopbackPinnedBackend

    # Part A: Gateway rejects http://localhost if localhost abnormally resolves to a public IP (93.184.216.34)!
    orig_getaddrinfo = socket.getaddrinfo
    monkeypatch.setattr(
        socket,
        'getaddrinfo',
        lambda host, port, *a, **kw: [(socket.AF_INET, socket.SOCK_STREAM, 0, '', ('93.184.216.34', port))]
        if str(host).lower() == 'localhost'
        else orig_getaddrinfo(host, port, *a, **kw),
    )
    with pytest.raises(GatewayError) as v_exc:
        validate_upstream_url('http://localhost:18080/v1')
    assert v_exc.value.code == 'UNSAFE_UPSTREAM_URL'
    with pytest.raises(GatewayError) as e_exc:
        enforce_upstream_outbound_policy('http://localhost:18080/v1', require_dns=True)
    assert e_exc.value.code == 'UNSAFE_UPSTREAM_URL'

    class FailIfConnectedSync(httpcore.NetworkBackend):
        def connect_tcp(self, host: str, port: int, timeout=None, local_address=None, socket_options=None):
            raise AssertionError(f'must never connect to public IP {host}:{port}')

    class FailIfConnectedAsync(httpcore.AsyncNetworkBackend):
        async def connect_tcp(self, host: str, port: int, timeout=None, local_address=None, socket_options=None):
            raise AssertionError(f'must never connect to public IP {host}:{port}')

    with pytest.raises(GatewayError) as sync_loop_exc:
        SafeOutboundBackend(FailIfConnectedSync(), require_loopback=True).connect_tcp('localhost', 18080)
    assert sync_loop_exc.value.code == 'UNSAFE_UPSTREAM_URL'

    with pytest.raises(httpcore.ConnectError):
        _LoopbackPinnedBackend(FailIfConnectedSync()).connect_tcp('localhost', 18080)

    async def check_async_localhost_public_rejected():
        with pytest.raises(GatewayError) as async_exc:
            await SafeAsyncOutboundBackend(FailIfConnectedAsync(), require_loopback=True).connect_tcp('localhost', 18080)
        assert async_exc.value.code == 'UNSAFE_UPSTREAM_URL'

    asyncio.run(check_async_localhost_public_rejected())
    monkeypatch.setattr(socket, 'getaddrinfo', orig_getaddrinfo)

    # Part B: Real TCP loopback gateway + trap HTTP_PROXY -> ZERO credentials/tokens traverse HTTP_PROXY!
    proxy_hits: list[str] = []

    class TrapProxyHandler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            proxy_hits.append(f'POST {self.path}')
            self.send_response(502)
            self.end_headers()

        def do_GET(self):
            proxy_hits.append(f'GET {self.path}')
            self.send_response(502)
            self.end_headers()

        def do_CONNECT(self):
            proxy_hits.append(f'CONNECT {self.path}')
            self.send_response(502)
            self.end_headers()

    trap_proxy = HTTPServer(('127.0.0.1', 0), TrapProxyHandler)
    proxy_port = trap_proxy.server_port
    proxy_thread = threading.Thread(target=trap_proxy.serve_forever, daemon=True)
    proxy_thread.start()

    monkeypatch.setenv('GATEWAY_AI_API_KEY', 'sk-loopback-test-key')
    hpc_profile_path = tmp_path / 'hpc.json'
    atomic(hpc_profile_path, {
        'ssh_alias': 'dg83',
        'partition': 'dg83',
        'remote_root': '/work/jobs',
        'python': '/opt/py',
        'remote_plugins': ['cablesim.simulation'],
    })

    def mock_ai(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode('utf-8'))
        return httpx.Response(200, json={
            'model': body.get('model', 'mistral-medium-2604'),
            'choices': [{'message': {'content': '{"candidates":[],"issues":[]}'} if not body.get('stream') else {'content': '好'}, 'finish_reason': 'stop'}],
            'usage': {'prompt_tokens': 6, 'completion_tokens': 2},
        })

    shared_fake_slurm: dict[str, FakeSlurmBackend] = {}
    gw_app = create_gateway_app(
        tmp_path / 'gw-loop.sqlite',
        hpc_profile=hpc_profile_path,
        jobs_root=tmp_path / 'gw-jobs',
        slurm_factory=lambda p, l: shared_fake_slurm.setdefault(p['remote_root'], FakeSlurmBackend(p, l)),
        ai_transport=httpx.MockTransport(mock_ai),
    )
    gw_app.state.store.create_account('loopuser', 'LoopPass123', hpc_core_hours=10.0, ai_calls=20)

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(('127.0.0.1', 0))
    gw_port = sock.getsockname()[1]
    uv_server = uvicorn.Server(uvicorn.Config(gw_app, host='127.0.0.1', port=gw_port, log_level='error', proxy_headers=False))
    uv_thread = threading.Thread(target=uv_server.run, kwargs={'sockets': [sock]}, daemon=True)
    uv_thread.start()
    while not uv_server.started:
        asyncio.run(asyncio.sleep(0.02))

    try:
        proxy_url = f'http://127.0.0.1:{proxy_port}'
        for pvar in ('HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'):
            monkeypatch.setenv(pvar, proxy_url)
        for nvar in ('NO_PROXY', 'no_proxy'):
            monkeypatch.delenv(nvar, raising=False)

        desktop_db = tmp_path / 'desktop/engineering.sqlite'
        # transport=None uses real production sockets!
        service = CloudAccountService(desktop_db, transport=None)
        logged = service.login(CloudLoginRequest(
            gateway_url=f'http://127.0.0.1:{gw_port}',
            username='loopuser',
            password='LoopPass123',
        ))
        assert logged.status == 'signed_in'

        refreshed = service.status(refresh=True)
        assert refreshed.gateway_reachable is True

        provider = datasheet_provider.configuration(service.session_file)
        reply, _ = datasheet_provider.completion(provider, 'extract', 'loop-idem-1', transport=None, session_path=service.session_file)
        assert 'candidates' in reply

        desktop_app = create_app(desktop_db)
        with TestClient(desktop_app):
            probe_res = desktop_app.state.harness.test_model(ModelSettingsTest())
            assert probe_res['ok'] is True
            agent_reply = desktop_app.state.harness.model.reply([{'role': 'user', 'content': '好'}], tools=[], timeout_s=15)
            assert agent_reply.text

        hpc_exec = HpcExecutor(
            profile=tmp_path / 'no-local.json',
            root=tmp_path / 'client-hpc',
            ledger=tmp_path / 'client-ledger.sqlite',
            session_path=service.session_file,
            gateway_transport=None,
        )
        hpc_res = hpc_exec.run(
            'cablesim.simulation',
            'sheath-losses',
            [{'case_id': 'c1', 'input': {'schema_version': 'cablesim.domain/1'}, 'parameters': {}}],
        )
        assert hpc_res.environment['remote_execution']['job_id'] == '908100'

        signed_out = service.logout()
        assert signed_out.status == 'signed_out'
        assert proxy_hits == []
    finally:
        uv_server.should_exit = True
        uv_thread.join(timeout=5.0)
        sock.close()
        trap_proxy.shutdown()
        trap_proxy.server_close()


def test_review2_issue7_real_uvicorn_entrypoint_no_proxy_headers_rate_limit_and_cookie_secure(tmp_path: Path, monkeypatch):
    """Issue 7: Dockerfile CMD includes --no-proxy-headers; real Uvicorn entrypoint ignores XFF/XFP unless GATEWAY_TRUSTED_PROXIES matches."""
    import threading
    import uvicorn

    dockerfile_text = (ROOT / 'Dockerfile').read_text('utf-8')
    cmd_line = next(line.strip() for line in dockerfile_text.splitlines() if line.strip().startswith('CMD '))
    cmd_tokens = json.loads(cmd_line[4:].strip())
    assert '--no-proxy-headers' in cmd_tokens
    proxy_headers_enabled = '--no-proxy-headers' not in cmd_tokens

    monkeypatch.setenv('GATEWAY_ADMIN_PASSWORD', 'RealUvicornSecret#2026')
    monkeypatch.delenv('GATEWAY_TRUSTED_PROXIES', raising=False)

    gw_app = create_gateway_app(
        tmp_path / 'gw-uvicorn.sqlite',
        hpc_profile=tmp_path / 'no-hpc.json',
        jobs_root=tmp_path / 'jobs',
    )
    gw_app.state.store.create_account('uvuser', 'UvCorrectPass123')

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(('127.0.0.1', 0))
    port = sock.getsockname()[1]
    config = uvicorn.Config(
        gw_app,
        host='127.0.0.1',
        port=port,
        log_level='error',
        proxy_headers=proxy_headers_enabled,
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, kwargs={'sockets': [sock]}, daemon=True)
    thread.start()
    while not server.started:
        asyncio.run(asyncio.sleep(0.02))

    base_url = f'http://127.0.0.1:{port}'
    try:
        with httpx.Client(base_url=base_url, trust_env=False) as http:
            # 1. With GATEWAY_TRUSTED_PROXIES unset, spoofed X-Forwarded-Proto: https from 127.0.0.1 MUST NOT set Secure cookie!
            ok_plain = http.post(
                '/api/gateway/v1/admin/login',
                json={'password': 'RealUvicornSecret#2026'},
                headers={'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '203.0.113.5'},
            )
            assert ok_plain.status_code == 200
            assert 'secure' not in ok_plain.headers.get('set-cookie', '').lower()

            # 2. Rotating X-Forwarded-For from 127.0.0.1 when GATEWAY_TRUSTED_PROXIES is empty STILL triggers 429 rate limit!
            for idx in range(8):
                bad_adm = http.post(
                    '/api/gateway/v1/admin/login',
                    json={'password': 'wrong-password'},
                    headers={'X-Forwarded-For': f'203.0.113.{20 + idx}'},
                )
                assert bad_adm.status_code == 401
            throttled_adm = http.post(
                '/api/gateway/v1/admin/login',
                json={'password': 'RealUvicornSecret#2026'},
                headers={'X-Forwarded-For': '203.0.113.99'},
            )
            assert throttled_adm.status_code == 429 and throttled_adm.json()['detail']['code'] == 'ADMIN_RATE_LIMITED'

            for idx in range(8):
                bad_usr = http.post(
                    '/api/gateway/v1/auth/login',
                    json={'username': 'uvuser', 'password': 'wrong-password'},
                    headers={'X-Forwarded-For': f'198.51.100.{20 + idx}'},
                )
                assert bad_usr.status_code == 401
            throttled_usr = http.post(
                '/api/gateway/v1/auth/login',
                json={'username': 'uvuser', 'password': 'UvCorrectPass123'},
                headers={'X-Forwarded-For': '198.51.100.99'},
            )
            assert throttled_usr.status_code == 429 and throttled_usr.json()['detail']['code'] == 'AUTH_RATE_LIMITED'

            # 3. Once GATEWAY_TRUSTED_PROXIES=127.0.0.1 is configured, X-Forwarded-Proto: https sets Secure and rightmost XFF separates IPs!
            monkeypatch.setenv('GATEWAY_TRUSTED_PROXIES', '127.0.0.1')
            ok_tls = http.post(
                '/api/gateway/v1/admin/login',
                json={'password': 'RealUvicornSecret#2026'},
                headers={'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '198.51.100.222'},
            )
            assert ok_tls.status_code == 200
            assert 'secure' in ok_tls.headers.get('set-cookie', '').lower()
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)
        sock.close()


def test_review2_issue8_async_event_loop_nonblocking_sqlite_dns_and_streaming_tar_bounds(tmp_path: Path, monkeypatch):
    """Issue 8: async DNS + offloaded SQLite keep event loop responsive; streaming tar stops at >3 members or expanded byte cap after quota precheck."""
    import sqlite3
    import threading
    import time
    from backend.gateway import server as gw_server

    # Part A: Slow DNS + held SQLite write lock in proxy_ai MUST NOT block the asyncio event loop!
    monkeypatch.setenv('GATEWAY_AI_BASE_URL', 'https://slowdns.public.example/v1')
    monkeypatch.setenv('GATEWAY_AI_API_KEY', 'sk-async-loop-test')
    monkeypatch.setenv('GATEWAY_AI_MODEL', 'test-model')

    db_file = tmp_path / 'gw-async.sqlite'
    gw_app = create_gateway_app(
        db_file,
        hpc_profile=tmp_path / 'no-hpc.json',
        jobs_root=tmp_path / 'jobs',
        ai_transport=None,
    )
    gw_app.state.store.create_account('asyncuser', 'StrongPass123', ai_calls=5)
    user_token = gw_app.state.store.authenticate('asyncuser', 'StrongPass123')['token']

    orig_getaddrinfo = socket.getaddrinfo

    def slow_dns(host, port, *a, **kw):
        if host == 'slowdns.public.example':
            time.sleep(0.45)
            return [(socket.AF_INET, socket.SOCK_STREAM, 0, '', ('127.0.0.1', port))]
        return orig_getaddrinfo(host, port, *a, **kw)

    monkeypatch.setattr(socket, 'getaddrinfo', slow_dns)

    lock_held = threading.Event()
    release_db_lock = threading.Event()

    def hold_sqlite_write_lock():
        conn = sqlite3.connect(db_file, timeout=10)
        try:
            conn.execute('BEGIN IMMEDIATE')
            lock_held.set()
            release_db_lock.wait(timeout=5.0)
            conn.rollback()
        finally:
            conn.close()

    locker = threading.Thread(target=hold_sqlite_write_lock, daemon=True)
    locker.start()
    assert lock_held.wait(timeout=5.0)

    async def exercise_event_loop():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=gw_app), base_url='https://gw.local') as ac:
            ai_task = asyncio.create_task(ac.post(
                '/api/gateway/v1/ai/v1/chat/completions',
                headers={'Authorization': f'Bearer {user_token}'},
                json={'messages': [{'role': 'user', 'content': 'ping'}]},
            ))
            await asyncio.sleep(0.05)
            # Measure event loop responsiveness while ai_task is blocked on SQLite BEGIN IMMEDIATE!
            t0 = time.perf_counter()
            health_res = await ac.get('/api/gateway/v1/health')
            health_While_db_locked_s = time.perf_counter() - t0
            assert health_res.status_code == 200
            assert health_While_db_locked_s < 0.25

            release_db_lock.set()
            # Now ai_task moves into async DNS resolution (0.45s sleep in slow_dns); verify event loop STILL stays responsive!
            await asyncio.sleep(0.05)
            t1 = time.perf_counter()
            health_res2 = await ac.get('/api/gateway/v1/health')
            health_while_dns_slow_s = time.perf_counter() - t1
            assert health_res2.status_code == 200
            assert health_while_dns_slow_s < 0.25

            ai_res = await ai_task
            assert ai_res.status_code == 502 and ai_res.json()['detail']['code'] == 'UNSAFE_UPSTREAM_URL'

    try:
        asyncio.run(exercise_event_loop())
    finally:
        release_db_lock.set()
        locker.join(timeout=3.0)
        monkeypatch.setattr(socket, 'getaddrinfo', orig_getaddrinfo)

    # Part B: Streaming tar attachment checks & quota-before-decompression order!
    hpc_profile_path = tmp_path / 'hpc.json'
    atomic(hpc_profile_path, {
        'ssh_alias': 'dg83',
        'partition': 'dg83',
        'remote_root': '/work/jobs',
        'python': '/opt/py',
        'remote_plugins': ['cablesim.simulation'],
    })
    hpc_gw = create_gateway_app(
        tmp_path / 'gw-tar.sqlite',
        hpc_profile=hpc_profile_path,
        jobs_root=tmp_path / 'tar-jobs',
        slurm_factory=lambda p, l: FakeSlurmBackend(p, l),
    )
    hpc_gw.state.store.create_account('zeroquota', 'StrongPass123', hpc_core_hours=0.0)
    hpc_gw.state.store.create_account('taruser', 'StrongPass123', hpc_core_hours=20.0)
    tok_zero = hpc_gw.state.store.authenticate('zeroquota', 'StrongPass123')['token']
    tok_tar = hpc_gw.state.store.authenticate('taruser', 'StrongPass123')['token']
    hpc_client = TestClient(hpc_gw)

    def build_tar_gz(entries: list[tuple[str, bytes]]) -> tuple[str, dict, str]:
        buf = io.BytesIO()
        with gzip.GzipFile(fileobj=buf, mode='wb', compresslevel=9) as gz:
            with tarfile.open(fileobj=gz, mode='w|') as tf:
                for ename, edata in entries:
                    ti = tarfile.TarInfo(name=ename)
                    ti.size = len(edata)
                    tf.addfile(ti, io.BytesIO(edata))
        raw = buf.getvalue()
        sha = sha256(raw).hexdigest()
        name = f'preload-{sha}.tar.gz'
        return name, {'name': name, 'size': len(raw), 'sha256': sha}, base64.b64encode(raw).decode('ascii')

    # 1. Quota precheck rejects over-quota account BEFORE attachment decompression (_verify_attachments not called!).
    many_entries = [
        ('snapshot.json', b'{}'),
        ('output.json', b'{}'),
        ('source.json', b'{}'),
        *[(f'extra-{i}.json', b'{}') for i in range(10)],
    ]
    att_name, att_spec, att_b64 = build_tar_gz(many_entries)
    plan_att, _ = _build_remote_research_plan()
    plan_att['attachments'] = [att_spec]
    sha_att = digest(plan_att)

    verify_called = False
    orig_verify = gw_server._verify_attachments

    def spy_verify(*a, **kw):
        nonlocal verify_called
        verify_called = True
        return orig_verify(*a, **kw)

    monkeypatch.setattr(gw_server, '_verify_attachments', spy_verify)
    zero_res = hpc_client.post(
        '/api/gateway/v1/hpc/jobs/submit',
        headers={'Authorization': f'Bearer {tok_zero}'},
        json={'plan': plan_att, 'plan_sha256': sha_att, 'attachments_b64': {att_name: att_b64}, 'indices': [0]},
    )
    monkeypatch.setattr(gw_server, '_verify_attachments', orig_verify)
    assert zero_res.status_code == 403 and zero_res.json()['detail']['code'] == 'HPC_QUOTA_EXCEEDED'
    assert verify_called is False

    # 2. Archive with 13 members stops streaming immediately on member #4 (never calls getmembers, never reads members 5..13!).
    seen_headers: list[str] = []
    orig_next = tarfile.TarFile.next

    def spy_next(self):
        member = orig_next(self)
        if member is not None and (not seen_headers or seen_headers[-1] != member.name):
            seen_headers.append(member.name)
        return member

    monkeypatch.setattr(
        tarfile.TarFile,
        'getmembers',
        lambda _self: (_ for _ in ()).throw(AssertionError('getmembers() must never be called')),
    )
    monkeypatch.setattr(tarfile.TarFile, 'next', spy_next)
    four_res = hpc_client.post(
        '/api/gateway/v1/hpc/jobs/submit',
        headers={'Authorization': f'Bearer {tok_tar}'},
        json={'plan': plan_att, 'plan_sha256': sha_att, 'attachments_b64': {att_name: att_b64}, 'indices': [0]},
    )
    monkeypatch.setattr(tarfile.TarFile, 'next', orig_next)
    assert four_res.status_code == 422 and four_res.json()['detail']['code'] == 'UNSAFE_ATTACHMENT_CONTENT'
    assert seen_headers == ['snapshot.json', 'output.json', 'source.json', 'extra-0.json']

    # 3. Compressed zero-bomb exceeding expanded byte limit stops immediately!
    monkeypatch.setattr(gw_server, 'MAX_PRELOAD_MEMBER_EXPANDED_BYTES', 512 * 1024)
    monkeypatch.setattr(gw_server, 'MAX_PRELOAD_TOTAL_EXPANDED_BYTES', 512 * 1024)
    bomb_name, bomb_spec, bomb_b64 = build_tar_gz([
        ('snapshot.json', b'0' * (2 * 1024 * 1024)),
        ('output.json', b'{}'),
        ('source.json', b'{}'),
    ])
    plan_bomb, _ = _build_remote_research_plan()
    plan_bomb['attachments'] = [bomb_spec]
    bomb_res = hpc_client.post(
        '/api/gateway/v1/hpc/jobs/submit',
        headers={'Authorization': f'Bearer {tok_tar}'},
        json={'plan': plan_bomb, 'plan_sha256': digest(plan_bomb), 'attachments_b64': {bomb_name: bomb_b64}, 'indices': [0]},
    )
    assert bomb_res.status_code == 422 and bomb_res.json()['detail']['code'] == 'ATTACHMENT_SIZE_LIMIT'

    # 4. Physical gzip stream bomb (valid small 3-member tar followed by 2 MiB compressed zero tail) is stopped mid-stream by _BoundedDecompressStream!
    tail_buf = io.BytesIO()
    with gzip.GzipFile(fileobj=tail_buf, mode='wb', compresslevel=9) as gz:
        with tarfile.open(fileobj=gz, mode='w|') as tf:
            for ename in ('snapshot.json', 'output.json', 'source.json'):
                ti = tarfile.TarInfo(name=ename)
                ti.size = 2
                tf.addfile(ti, io.BytesIO(b'{}'))
        gz.write(b'\x00' * (2 * 1024 * 1024))
    tail_raw = tail_buf.getvalue()
    tail_sha = sha256(tail_raw).hexdigest()
    tail_name = f'preload-{tail_sha}.tar.gz'
    plan_tail, _ = _build_remote_research_plan()
    plan_tail['attachments'] = [{'name': tail_name, 'size': len(tail_raw), 'sha256': tail_sha}]
    tail_res = hpc_client.post(
        '/api/gateway/v1/hpc/jobs/submit',
        headers={'Authorization': f'Bearer {tok_tar}'},
        json={
            'plan': plan_tail,
            'plan_sha256': digest(plan_tail),
            'attachments_b64': {tail_name: base64.b64encode(tail_raw).decode('ascii')},
            'indices': [0],
        },
    )
    assert tail_res.status_code == 422 and tail_res.json()['detail']['code'] == 'ATTACHMENT_SIZE_LIMIT'
