"""End-to-end tests for Enterprise Cloud Gateway, desktop session, Agent/datasheet AI proxy and HPC proxy."""
from __future__ import annotations

import gzip
from hashlib import sha256
import io
import json
from pathlib import Path
import tarfile
from uuid import uuid4

from fastapi import HTTPException
from fastapi.testclient import TestClient
import httpx
import pytest

from backend.gateway import GatewayStore, create_gateway_app
from backend.harness.contracts import ModelSettingsTest, ModelSettingsUpdate
from backend.harness.providers import OpenAICompatibleProvider
from backend.kernel import datasheet_provider
from backend.kernel.batch_files import atomic, digest, read
from backend.kernel.cloud_account import CLOUD_SERVICE_NAME, CloudAccountService, CloudLoginRequest
from backend.kernel.hpc_executor import HpcExecutor, request_digest
from backend.main import create_app
from scripts import gateway_admin


def make_sync_asgi_transport(app) -> httpx.MockTransport:
    client = TestClient(app)

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.raw_path.decode('ascii')
        headers = {k: v for k, v in request.headers.items() if k.lower() not in ('host', 'content-length')}
        resp = client.request(request.method, path, content=request.content, headers=headers)
        return httpx.Response(resp.status_code, headers=dict(resp.headers), content=resp.content)

    return httpx.MockTransport(handler)


class FakeSlurmBackend:
    """In-memory fake for Slurm SSH backend running behind Enterprise Cloud Gateway."""

    def __init__(self, profile: dict, _ledger_path: Path):
        self.profile = profile
        self.root = profile['remote_root'].rstrip('/')
        self.submitted: list[dict] = []
        self.cancelled: list[str] = []

    def submit(self, directory: Path, indices: list[int], retry: bool = False, retry_id: str | None = None) -> dict:
        plan = read(directory / 'plan.json')
        # Verify the gateway materialized trusted server-side runtime files without client code uploads.
        assert (directory / 'runtime/runtime-manifest.json').is_file()
        token = next((p.name for p in (directory / 'submissions').glob('*') if p.is_dir()), None)
        if token is None:
            from backend.gateway.server import estimate_submission_seconds
            token, _ = estimate_submission_seconds(
                {**plan, '_retry_flag': retry, '_retry_id': retry_id},
                indices,
                self.profile,
            )
        folder = directory / 'submissions' / token
        folder.mkdir(parents=True, exist_ok=True)
        result = {'state': 'submitted', 'token': token, 'job_id': '908100'}
        atomic(folder / 'submission.json', result)
        self.submitted.append({'directory': directory, 'plan': plan, 'token': token, 'indices': indices})
        return result

    def poll(self, directory: Path, token: str) -> dict:
        plan = read(directory / 'plan.json')
        is_cancelled = token in self.cancelled
        return {
            'job_id': '908100',
            'terminal': True,
            'actual_cpu_seconds': 180 if is_cancelled else 720,
            'updated': '2026-12-06T12:00:00+00:00',
            'request': {'indices': [0], 'task_groups': [[0]], 'retry': False},
            'accounting': [{'JobID': '908100_0', 'State': 'CANCELLED' if is_cancelled else 'COMPLETED', 'CPUTimeRAW': '720'}],
            'plan_id': plan['id'],
            'token': token,
        }

    def cancel(self, directory: Path, token: str) -> dict:
        self.cancelled.append(token)
        return self.poll(directory, token)

    def call(self, action: str, remote_root: str, archive_target: str, *_extra):
        assert action == 'collect'
        return {'path': archive_target, 'sha256': self._archive_sha}

    def download(self, _remote_source: str, destination: Path, expected_sha: str) -> None:
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(self._archive_bytes)
        assert sha256(destination.read_bytes()).hexdigest() == expected_sha

    def build_valid_research_archive(self, plan: dict) -> None:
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
        self._archive_bytes = buf.getvalue()
        self._archive_sha = sha256(self._archive_bytes).hexdigest()


def test_gateway_admin_cli_and_account_lifecycle(tmp_path: Path, capsys):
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
    auth = store.authenticate('tester01', 'StrongPass123')
    assert auth['token'].encode('utf-8') not in db_file.read_bytes()
    verified = store.verify_token(auth['token'])
    assert verified['display_name'] == '电缆厂技术部'

    assert gateway_admin.main(['--database', str(db_file), 'disable-user', '--username', 'tester01']) == 0
    capsys.readouterr()
    with pytest.raises(Exception) as exc:
        store.verify_token(auth['token'])
    assert getattr(exc.value, 'code', '') in ('SESSION_INVALID', 'ACCOUNT_DISABLED')


def test_offline_core_works_and_cloud_features_return_clear_chinese_errors(tmp_path: Path, monkeypatch):
    monkeypatch.delenv('MISTRAL_API_KEY', raising=False)
    monkeypatch.delenv('CABLESIM_DATASHEET_API_KEY', raising=False)
    monkeypatch.delenv('CABLESIM_DATASHEET_BASE_URL', raising=False)
    monkeypatch.delenv('CABLESIM_GATEWAY_URL', raising=False)

    desktop_db = tmp_path / 'user-data/engineering.sqlite'
    app = create_app(desktop_db)
    app.state.research.executor.profile = tmp_path / 'no-local-hpc.json'
    app.state.batches.profile = tmp_path / 'no-local-hpc.json'

    def unreachable_transport(_req: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError('gateway offline')

    app.state.cloud_account.transport = httpx.MockTransport(unreachable_transport)

    with TestClient(app) as client:
        # 1. OpenAPI exposes the new cloud-account routes.
        openapi = client.get('/openapi.json').json()
        assert '/api/cloud-account' in openapi['paths']
        assert '/api/cloud-account/login' in openapi['paths']
        assert '/api/cloud-account/logout' in openapi['paths']

        # 2. LocalBoundary host validation remains intact.
        untrusted = client.get('/api/health', headers={'Host': 'evil.example.com'})
        assert untrusted.status_code == 403

        # 3. Core local engineering endpoints work completely offline while signed out.
        assert client.get('/api/health').status_code == 200
        assert client.get('/api/presets').status_code == 200
        assert client.get('/api/cloud-account').json()['status'] == 'signed_out'
        ws = client.post('/api/workspaces', json={})
        assert ws.status_code == 201

        # 4. Platform discovery marks cloud-account endpoints as human-only / sensitive.
        harness = app.state.harness
        cloud_ops = [card for _, card, _ in harness.platform.catalog().values() if card['path'].startswith('/api/cloud-account')]
        assert len(cloud_ops) == 3 and all(card['mode'] == 'human' for card in cloud_ops)
        sid = client.post('/api/agent/sessions', json={'workspace_id': ws.json()['id']}).json()['id']
        turn = harness.begin(sid, '检查云账号接口')
        with harness.tasks.db() as db:
            task = harness.tasks.load(db, sid)
        with pytest.raises(HTTPException) as restricted:
            harness.platform.discover(task, {'operation': cloud_ops[0]['id']})
        assert restricted.value.detail['code'] == 'PLATFORM_OPERATION_RESTRICTED'
        harness.tasks.finish_turn(sid, turn, 'completed', None)

        # 5. Cloud login when gateway is unreachable returns HTTP 503 with clear Chinese detail.
        login_res = client.post('/api/cloud-account/login', json={
            'gateway_url': 'https://gateway.example.com',
            'username': 'engineer01',
            'password': 'Password123',
        })
        assert login_res.status_code == 503
        assert login_res.json()['detail']['code'] == 'GATEWAY_UNREACHABLE'
        assert '企业云网关' in login_res.json()['detail']['message']
        assert not (desktop_db.parent / 'cloud-session.json').exists()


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

    # Session file is stored in user data directory without plaintext password or server keys.
    raw_session_text = cloud_service.session_file.read_text('utf-8')
    assert cloud_service.session_file == desktop_db.parent / 'cloud-session.json'
    assert 'TrialPass999' not in raw_session_text
    assert 'server-only-ai-secret-key' not in raw_session_text
    assert 'server-only-ocr-secret-key' not in raw_session_text

    provider = datasheet_provider.configuration(cloud_service.session_file)
    assert provider['available'] is True
    assert provider['service'] == CLOUD_SERVICE_NAME
    assert 'server-only' not in json.dumps(provider)

    # Call 1 + idempotent replay with same request_id -> only 1 upstream call and 1 quota unit charged.
    reply1, _ = datasheet_provider.completion(
        provider, 'extract cable data', 'req-same-001', transport=asgi_transport, session_path=cloud_service.session_file
    )
    reply2, _ = datasheet_provider.completion(
        provider, 'extract cable data', 'req-same-001', transport=asgi_transport, session_path=cloud_service.session_file
    )
    assert reply1 == reply2 == '{"candidates":[],"issues":[]}'
    assert len(upstream_calls) == 1
    refreshed = cloud_service.status(refresh=True)
    assert refreshed.account is not None and refreshed.account.ai_used_calls == 1

    # Call 2 (OCR) consumes the 2nd and final quota unit.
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

    # Desktop HTTP endpoint check via create_app
    desktop_app = create_app(desktop_db)
    desktop_app.state.cloud_account.transport = asgi_transport
    with TestClient(desktop_app) as client:
        res = client.get('/api/cloud-account')
        assert res.status_code == 200 and res.json()['status'] == 'signed_in'
        out = client.post('/api/cloud-account/logout')
        assert out.status_code == 200 and out.json()['status'] == 'signed_out'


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

        # Public settings never expose session token or hint, and remain compatible with frontend source union.
        pub = client.get('/api/agent/settings').json()
        assert pub['configured'] is True
        assert pub['source'] == 'environment'
        assert pub['key_source'] == 'environment'
        assert pub['key_hint'] is None
        assert pub['model'] == 'deepseek-v4.1-flash'
        assert saved_token not in json.dumps(pub)
        assert 'sk-gateway-upstream-secret-9999' not in json.dumps(pub)

        # Internal resolution identifies cloud_account and supports both probe and SSE streaming reply.
        resolved = desktop_app.state.harness.settings.resolve()
        assert resolved['source'] == 'cloud_account'

        probe = desktop_app.state.harness.test_model(ModelSettingsTest())
        assert probe['ok'] is True and probe['model'] == 'deepseek-v4.1-flash'

        # Probing a different base_url without supplying a new key must NEVER send the cloud token to that URL.
        foreign_probe = desktop_app.state.harness.test_model(ModelSettingsTest(base_url='https://other.example.com/v1'))
        assert foreign_probe['ok'] is False and foreign_probe['code'] == 'LLM_NOT_CONFIGURED'

        reply = desktop_app.state.harness.model.reply([{'role': 'user', 'content': '总结当前研究'}], tools=[], timeout_s=30)
        assert reply.text == '载流量核验完成。'
        assert reply.reasoning == '核对输入'
        assert reply.usage == {'prompt_tokens': 64, 'completion_tokens': 18}

        usage = gw_app.state.store.account_usage('agent01')
        assert usage['account']['ai_used_calls'] == 2
        assert usage['account']['ai_total_tokens'] == (8 + 2) + (64 + 18)

        # Explicit user settings in /api/agent/settings take precedence over cloud_account.
        desktop_app.state.harness.settings.update(ModelSettingsUpdate(
            base_url='https://custom.example.com/v1',
            model='custom-local-choice',
            api_key='sk-user-explicit-1234',
        ))
        assert desktop_app.state.harness.settings.resolve()['source'] == 'settings'


def test_gateway_hpc_zero_code_upload_cancel_and_quota_accounting(tmp_path: Path):
    hpc_profile_path = tmp_path / 'gw-hpc-config.json'
    atomic(hpc_profile_path, {
        'cluster_name': '国家超算互联网 · 东方超算云',
        'ssh_alias': 'dongfang-dg83',
        'partition': 'dg83',
        'remote_root': '/home/hpcuser/cablesim/jobs',
        'python': '/opt/python/bin/python',
        'remote_plugins': ['cablesim.thermal-network'],
        'maximum_array_tasks': 8,
        'maximum_pending_tasks': 4,
        'accounting_cpus_per_task': 1,
        'max_memory_per_cpu_mb': 6500,
    })
    fake_holder: dict[str, FakeSlurmBackend] = {}

    def make_fake_slurm(profile, ledger_path):
        if 'instance' not in fake_holder:
            fake_holder['instance'] = FakeSlurmBackend(profile, ledger_path)
        return fake_holder['instance']

    gw_app = create_gateway_app(
        tmp_path / 'gw-hpc.sqlite',
        hpc_profile=hpc_profile_path,
        jobs_root=tmp_path / 'gw-staged-jobs',
        slurm_factory=make_fake_slurm,
    )
    gw_app.state.store.create_account('hpcuser01', 'HpcSecret123', hpc_core_hours=1.0, ai_calls=10)
    gw_app.state.store.create_account('tinyquota', 'HpcSecret123', hpc_core_hours=0.01, ai_calls=10)
    asgi_transport = make_sync_asgi_transport(gw_app)

    session_db = tmp_path / 'client/engineering.sqlite'
    cloud_service = CloudAccountService(session_db, transport=asgi_transport)

    # 1. Verify tinyquota (36 core-seconds) is rejected with 403 HPC_QUOTA_EXCEEDED before touching Slurm.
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
    assert hpc_exec.required('cablesim.thermal-network', 'steady-rating') is True
    assert hpc_exec.profile_status()['configured'] is True
    assert hpc_exec.local_profile_status()['configured'] is False

    with pytest.raises(Exception) as over_exc:
        hpc_exec.run('cablesim.thermal-network', 'steady-rating', [{'case_id': 'c1', 'input': {}, 'parameters': {}}])
    assert getattr(over_exc.value, 'code', '') == 'HPC_QUOTA_EXCEEDED'
    assert 'instance' not in fake_holder or len(fake_holder['instance'].submitted) == 0

    # 2. Reject arbitrary code / unsupported plan schema on gateway submit endpoint.
    gw_client = TestClient(gw_app)
    token = gw_app.state.store.authenticate('hpcuser01', 'HpcSecret123')['token']
    evil_plan = {'schema_version': 'cablesim.evil-script/1', 'id': str(uuid4()), 'code': 'import os'}
    rejected = gw_client.post(
        '/api/gateway/v1/hpc/jobs/submit',
        headers={'Authorization': f'Bearer {token}'},
        json={'plan': evil_plan, 'plan_sha256': digest(evil_plan), 'indices': [0]},
    )
    assert rejected.status_code == 422 and rejected.json()['detail']['code'] == 'UNSUPPORTED_PLAN_SCHEMA'

    # 3. Sign in with hpcuser01 (1.0 core-hour) and run full submit -> poll -> collect round-trip + cancel support.
    cloud_service.login(CloudLoginRequest(
        gateway_url='https://gw.cablesim.example.com',
        username='hpcuser01',
        password='HpcSecret123',
    ))

    orig_submit = FakeSlurmBackend.submit

    def submit_and_prepare(self, directory: Path, indices: list[int], retry: bool = False, retry_id: str | None = None):
        res = orig_submit(self, directory, indices, retry, retry_id)
        self.build_valid_research_archive(read(directory / 'plan.json'))
        return res

    FakeSlurmBackend.submit = submit_and_prepare
    op_id = '11111111-2222-3333-4444-555555555555'
    try:
        run_res = hpc_exec.for_operation(op_id).run(
            'cablesim.thermal-network',
            'steady-rating',
            [{'case_id': 'c1', 'input': {'schema_version': 'cablesim.domain/1'}, 'parameters': {}}],
        )
    finally:
        FakeSlurmBackend.submit = orig_submit

    assert run_res.plugin_id == 'cablesim.thermal-network'
    assert run_res.environment['remote_execution']['job_id'] == '908100'
    assert run_res.environment['remote_execution']['actual_cpu_seconds'] == 720

    # 720 seconds = 0.2 core-hours settled on Cloud Gateway (releasing initial reservation headroom).
    final_status = cloud_service.status(refresh=True)
    assert final_status.account is not None
    assert final_status.account.hpc_used_core_hours == 0.2
    assert final_status.account.hpc_remaining_core_hours == 0.8

    # Verify request_cancel routes through GatewayHpcBackend cleanly.
    cancel_receipt = hpc_exec.request_cancel(op_id, 'cablesim.thermal-network', 'steady-rating')
    assert cancel_receipt['state'] == 'cancel_requested'
    assert len(fake_holder['instance'].cancelled) == 1


def test_gateway_web_admin_console_and_upstream_hot_reload(tmp_path: Path, monkeypatch):
    # Placeholder password from .env.example must also fail closed!
    monkeypatch.setenv('GATEWAY_ADMIN_PASSWORD', '<replace-with-strong-admin-password>')
    monkeypatch.delenv('MISTRAL_API_KEY', raising=False)
    monkeypatch.delenv('GATEWAY_AI_API_KEY', raising=False)
    monkeypatch.delenv('CABLESIM_GATEWAY_DIR', raising=False)
    monkeypatch.delenv('CABLESIM_DATASHEET_BASE_URL', raising=False)

    routed: list[tuple[str, str, str]] = []

    def mock_ai_upstream(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode('utf-8'))
        routed.append((str(request.url), request.headers.get('Authorization', ''), body.get('model', '')))
        if str(request.url).endswith('/ocr'):
            return httpx.Response(200, json={
                'model': body['model'],
                'pages': [{'blocks': [{'text': 'YJV22', 'bbox': [0, 0, 10, 10]}]}],
                'usage_info': {'pages_processed': 1},
            })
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
    client = TestClient(gw_app)

    # 1. Admin HTML page serves cleanly with strict CSP nonce and zero inline style="" attributes.
    page = client.get('/admin')
    assert page.status_code == 200
    assert '企业云网关管理台' in page.text
    assert 'style="' not in page.text
    assert "script-src 'self' 'nonce-" in page.headers['content-security-policy']

    # 2. Fail-closed when GATEWAY_ADMIN_PASSWORD is unset or left as placeholder.
    sess = client.get('/api/gateway/v1/admin/session').json()
    assert sess['configured'] is False and sess['authenticated'] is False
    assert client.post('/api/gateway/v1/admin/login', json={'password': '<replace-with-strong-admin-password>'}).status_code == 503
    assert client.get('/api/gateway/v1/admin/overview').status_code == 503

    # 3. Configure strong admin password; test brute-force rate limit on wrong password from a distinct IP.
    monkeypatch.setenv('GATEWAY_ADMIN_PASSWORD', 'SuperAdminSecret#2026')
    for _ in range(8):
        bad = client.post(
            '/api/gateway/v1/admin/login',
            json={'password': 'wrong-password'},
            headers={'X-Forwarded-For': '203.0.113.99'},
        )
        assert bad.status_code == 401
    throttled = client.post(
        '/api/gateway/v1/admin/login',
        json={'password': 'SuperAdminSecret#2026'},
        headers={'X-Forwarded-For': '203.0.113.99'},
    )
    assert throttled.status_code == 429
    assert throttled.json()['detail']['code'] == 'ADMIN_RATE_LIMITED'

    # 4. Login from normal operator IP sets HttpOnly cookie; verify CSRF header enforcement.
    ok = client.post('/api/gateway/v1/admin/login', json={'password': 'SuperAdminSecret#2026'})
    assert ok.status_code == 200 and ok.json()['authenticated'] is True
    assert 'cablesim_admin_session' in ok.cookies

    csrf_blocked = client.post('/api/gateway/v1/admin/accounts', json={
        'username': 'customer01',
        'password': 'CustomerPass123',
    })
    assert csrf_blocked.status_code == 403
    assert csrf_blocked.json()['detail']['code'] == 'ADMIN_CSRF_REJECTED'

    # 5. Account CRUD + SSRF / SSH injection defense + upstream hot reload.
    admin_headers = {'X-CableSim-Admin': '1'}
    created = client.post('/api/gateway/v1/admin/accounts', headers=admin_headers, json={
        'username': 'customer01',
        'password': 'CustomerPass123',
        'display_name': '某电缆厂技术中心',
        'valid_days': 45,
        'hpc_core_hours': 80.0,
        'ai_calls': 300,
    })
    assert created.status_code == 201

    ssrf = client.put('/api/gateway/v1/admin/upstream/ai', headers=admin_headers, json={
        'provider_name': 'Bad',
        'base_url': 'http://169.254.169.254/latest/meta-data',
        'api_key': 'sk-secret-value-1234',
        'model': 'deepseek-v4.1-flash',
    })
    assert ssrf.status_code == 422

    bad_ssh = client.put('/api/gateway/v1/admin/upstream/hpc', headers=admin_headers, json={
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
    saved_ai = client.put('/api/gateway/v1/admin/upstream/ai', headers=admin_headers, json={
        'provider_name': 'OpenCode API',
        'base_url': 'https://opencode.ai/inference/openai/v1',
        'api_key': raw_oc_key,
        'model': 'deepseek-v4.1-flash',
        'ocr_base_url': 'https://api.mistral.ai/v1',
        'ocr_api_key': raw_ocr_key,
        'ocr_model': 'mistral-ocr-4-1',
    })
    assert saved_ai.status_code == 200 and saved_ai.json()['capabilities']['ai_available'] is True
    assert client.post('/api/gateway/v1/admin/upstream/ai/test', headers=admin_headers).status_code == 200

    raw_pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nSUPER_SECRET_PEM_MATERIAL\n-----END OPENSSH PRIVATE KEY-----'
    saved_hpc = client.put('/api/gateway/v1/admin/upstream/hpc', headers=admin_headers, json={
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

    view_text = client.get('/api/gateway/v1/admin/upstream').text
    assert raw_oc_key not in view_text
    assert raw_ocr_key not in view_text
    assert 'SUPER_SECRET_PEM_MATERIAL' not in view_text

    class FakeProc:
        returncode = 0
        stdout = 'slurm 22.05.8\nPython 3.11.9\n'
        stderr = ''

    monkeypatch.setattr('backend.gateway.upstream.subprocess.run', lambda *a, **kw: FakeProc())
    probe_hpc = client.post('/api/gateway/v1/admin/upstream/hpc/test', headers=admin_headers)
    assert probe_hpc.status_code == 200 and probe_hpc.json()['slurm_version'] == 'slurm 22.05.8'

    # Rotating GATEWAY_ADMIN_PASSWORD immediately invalidates existing admin session cookie.
    monkeypatch.setenv('GATEWAY_ADMIN_PASSWORD', 'RotatedAdminSecret#2027')
    assert client.get('/api/gateway/v1/admin/overview').status_code == 401
