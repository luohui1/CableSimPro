"""Exercise the external tool and human decision entry points against an isolated library."""
from contextlib import nullcontext
from uuid import uuid4

from jsonschema import Draft202012Validator

from backend.harness import external_hpc, external_workflow
from backend.harness.external_actions import ExternalActions
from backend.kernel.contracts import CreateStudy, UpdateStudy
from test_harness_external import AUTH, call, client, open_session
from test_harness_external_actions import counts, decide, propose, resume
from test_research import request as run_request, study


def invoke(client, scope, name, args):
    response = call(client, name, args, scope['session'], scope['turn'])
    assert response.status_code == 200, response.text
    return response.json()


def test_workflow_catalog_levels_validation_and_no_unscoped_execution(client):
    rows = {row['name']: row for row in client.get('/api/agent/external/tools', headers=AUTH).json()}
    new = set(external_workflow.ACTIONS) | set(external_workflow.READS) | {
        'draft_read', 'draft_update', 'draft_geometry', 'simulation_prepare', 'draft_propose',
        'study_baseline', 'study_preflight', 'study_preview', 'task_plan', 'propose_fem_verification', 'fem_comparison_read'}
    workspace, _ = study(client)
    before = counts(client)
    for name in new:
        row = rows[name]
        assert row['approval_level'] == ('L2' if name in external_hpc.ACTIONS else 'L1'
            if name.startswith('propose_') or name == 'draft_propose' else 'L0')
        assert not Draft202012Validator(row['parameters']).is_valid({'arbitrary': True})
        if row['scope'] != 'global':
            assert call(client, name).json()['detail']['code'] == 'SESSION_REQUIRED'
            result = invoke(client, open_session(client, workspace), name, {'arbitrary': True})
        else:
            result = call(client, name, {'arbitrary': True}).json()
        assert result['status'] == 'error' and result['diagnostics'], (name, result)
    assert counts(client) == before


def test_project_from_catalog_binding_revision_and_repeat(client):
    w, _ = study(client)
    rows = call(client, 'project_model_list').json()['data']['models']
    def reference(row):
        return {'model_id': row['id'], 'content_sha256': row['content_sha256']}
    scope = open_session(client, w)
    before = counts(client)
    plan = propose(client, scope, 'propose_project_create', {**reference(rows[1]), 'project_name': '核对工程'})
    assert counts(client) == before
    receipt = decide(client, plan)['receipt']
    assert receipt['kind'] == 'project' and receipt['workspace_id'] != w['id']
    assert receipt['reference']['content_sha256'] == rows[1]['content_sha256']
    assert decide(client, plan)['receipt'] == receipt
    assert counts(client)['workspaces'] == before['workspaces'] + 1
    target = {'id': receipt['workspace_id']}
    plans = [propose(client, open_session(client, target), 'propose_model_binding', reference(rows[0])) for _ in range(2)]
    assert client.app.state.workspace_store.snapshot(target['id'])['revision'] == receipt['workspace_revision']
    bound = decide(client, plans[0])['receipt']
    assert bound.get('workspace_revision') == receipt['workspace_revision'] + 1, bound
    assert decide(client, plans[1])['receipt']['executed'] is False


def test_stage_subset_and_late_conflict_roll_back(client):
    w, s = study(client)
    sid = s['id']
    items = [{'tool': 'propose_study', 'arguments': {'title': '对照研究', 'source_study_id': sid}},
             {'tool': 'propose_study_driver', 'arguments': {'study_id': sid, 'driver': {
                 'kind': 'sweep', 'samples': [{'label': '保存基准', 'changes': {}}]}}}]
    before = counts(client)
    plan = propose(client, open_session(client, w), 'propose_stage', {'items': items})
    url = '/api/agent/proposals/' + plan['id'] + '/approve'
    assert counts(client) == before
    assert client.post(url, json={'selected_items': ['bad']}).status_code == 422
    chosen = client.post(url, json={'selected_items': ['2']}).json()['receipt']
    assert chosen['selected_items'] == ['2'] and chosen['items'][0]['study_revision'] == s['revision'] + 1
    assert counts(client) == before
    assert client.post(url, json={'selected_items': ['1']}).status_code == 409
    # First operation targets an independent study, so it succeeds inside the
    # transaction before the second one discovers its stale expected revision.
    items[0]['arguments'].pop('source_study_id')
    other = client.app.state.research.save(w['id'], CreateStudy(
        **s['definition'], expected_revision=w['revision']))
    items[0]['arguments']['source_study_id'] = other['id']
    before = counts(client)
    plan = propose(client, open_session(client, w), 'propose_stage', {'items': items})
    client.app.state.research.save(w['id'], UpdateStudy(**s['definition'], expected_revision=w['revision'],
        expected_study_revision=chosen['items'][0]['study_revision']), sid)
    failed = decide(client, plan)['receipt']
    assert failed['status'] == 'failed' and failed['executed'] is False
    assert counts(client) == before


def test_plan_preflight_preview_and_hpc_local_admission(client):
    w, s = study(client)
    scope = open_session(client, w)
    args = {'study_id': s['id']}
    before = counts(client)
    result = invoke(client, scope, 'task_plan', {'goals': [{'id': 'run', 'description': '运行研究',
        'requires': [{'tool': 'propose_study_run', 'arguments': args}]}]})
    assert result['status'] == 'ok', result
    check = invoke(client, scope, 'hpc_input_preflight', args)
    assert check['data']['local_only'] and check['data']['engineering_approval'] is False
    assert invoke(client, scope, 'study_preflight', args)['data']['ready']
    preview = invoke(client, scope, 'study_preview', args)
    assert preview['data']['persisted'] is False and preview['data']['input_digest']
    assert counts(client) == before
    assert invoke(client, open_session(client, w), 'propose_hpc_run', {**args, 'max_core_hours': 1})['status'] == 'error'


def test_stage_excludes_every_high_risk_operation(client):
    schema = external_workflow.tools()['propose_stage'].parameters
    validator = Draft202012Validator(schema)
    for name in [*external_hpc.ACTIONS, 'propose_delivery', 'propose_type_specification', 'approve', 'publish']:
        assert not validator.is_valid({'items': [{'tool': name, 'arguments': {}}] * 2})


def test_three_run_comparison_keeps_saved_identities(client):
    w, s = study(client)
    root, request = run_request(client, w, s)
    ids = []
    for _ in range(3):
        response = client.post(root + '/runs', json={**request, 'request_id': str(uuid4())})
        assert response.status_code == 200, response.text
        ids.append(response.json()['id'])
    result = invoke(client, open_session(client, w), 'study_compare', {'run_ids': ids})
    assert result['status'] == 'ok' and result['data']['run_ids'] == ids
    for args in ({'run_id': ids[0]}, {'study_id': s['id']}):
        baseline = invoke(client, open_session(client, w), 'study_baseline', args)
        assert baseline['status'] == 'ok', baseline
        assert baseline['data']['source_run_id'] == args.get('run_id', ids[-1])
        assert baseline['data']['source_case_id'] and baseline['data']['input_digest']
        assert baseline['data']['output_digest'] and baseline['data']['engineering_approval'] is False


def test_plan_continues_after_review_and_only_credits_saved_actions(client):
    w, s = study(client)
    args = {'source_study_id': s['id'], 'title': '确认后保存的研究'}
    goals = {'goals': [{'id': 'save', 'description': '保存研究',
        'requires': [{'tool': 'propose_study', 'arguments': args}]}]}
    scope = open_session(client, w)
    assert not invoke(client, scope, 'task_plan', goals)['data']['all_satisfied']
    rejected = propose(client, scope, 'propose_study', args)
    decide(client, rejected, accepted=False)
    scope = resume(client, scope)
    assert not invoke(client, scope, 'task_plan', goals)['data']['all_satisfied']
    accepted = propose(client, scope, 'propose_study', {**args, 'title': '第二次确认'})
    decide(client, accepted)
    scope = resume(client, scope)
    goals['goals'][0]['requires'][0]['arguments']['title'] = '第二次确认'
    result = invoke(client, scope, 'task_plan', goals)
    assert result['data']['goals'][0]['source_node_ids'] and result['data']['all_satisfied']


def test_baseline_selects_latest_run_of_requested_module(client):
    w, source = study(client)
    definition = source['definition']
    module = {key: value for key, value in definition.items() if key != 'modules'}
    s = client.app.state.research.save(w['id'], CreateStudy(**{**definition, 'modules': {'rating': module}},
        expected_revision=w['revision']))
    root, request = run_request(client, w, s)
    scope = open_session(client, w)
    args = {'study_id': s['id'], 'module': 'rating'}
    missing = invoke(client, scope, 'study_baseline', args)
    assert missing['diagnostics'][0]['code'] == 'BASELINE_REQUIRED', missing
    saved = {}
    for name in ('rating', None):
        response = client.post(root + '/runs', json={**request, 'request_id': str(uuid4()), 'module': name})
        assert response.status_code == 200, response.text
        saved[name] = response.json()['id']
    for name in ('rating', None):
        scope = open_session(client, w)
        result = invoke(client, scope, 'study_baseline', args if name else {'study_id': s['id']})
        assert result['status'] == 'ok' and result['data']['source_run_id'] == saved[name], result


def test_read_field_uses_verified_artifact_and_original_hotspot(client, monkeypatch):
    from test_hpc_convergence import saved_fixture
    w, s = study(client)
    run, _ = saved_fixture()
    run.update(workspace=w['id'], study=s['id'], input_digest='f' * 64)
    def read(research, wid, rid):
        assert wid == w['id'] and rid == run['id']
        return run
    monkeypatch.setattr(external_hpc, 'read_display', read)
    args = {'run_id': run['id']}
    result = invoke(client, open_session(client, w), 'hpc_field_read', args)
    field = result['data']['fields'][0]
    original = run['output']['cases'][0]
    assert field['temperature_unit'] == 'K' and field['length_unit'] == 'm'
    assert field['hotspot'] == original['artifacts']['x-cablesim.temperature-field']['hotspot']
    assert field['digest'] == original['artifact_digests']['x-cablesim.temperature-field']
    run['artifact_status']['case-0']['x-cablesim.temperature-field']['status'] = 'invalid'
    assert invoke(client, open_session(client, w), 'hpc_field_read', args)['status'] == 'error'


def test_hpc_human_decision_revalidates_allocation_and_never_replays(client, monkeypatch):
    # Keep the real session/proposal store and decision router. This executor
    # records the scheduler boundary so the test cannot submit an actual job.
    w, s = study(client)
    research = client.app.state.research
    executor = research.executor
    profile = {'partition': 'dg83', 'cpus': 4}
    submitted = []
    checks = {}
    origin = ExternalActions.study
    def selected(actions, task, sid, module=None):
        saved, definition = origin(actions, task, sid, module)
        return saved, {**definition, 'method': {**definition['method'], 'plugin_id': 'cablesim.simulation',
            'capability': 'iec-thermal-field'}}
    monkeypatch.setattr(ExternalActions, 'study', selected)
    monkeypatch.setattr(executor, 'required', lambda *_: True, raising=False)
    monkeypatch.setattr(executor, 'allocation_profile', lambda: profile.copy(), raising=False)
    monkeypatch.setattr(executor, 'check_operation', lambda pid: nullcontext(), raising=False)
    monkeypatch.setattr(executor, 'execution_status', lambda pid, *a, **kw: checks.get(pid), raising=False)
    lock = s['lock']['digest']
    def endpoint(actions, path, **kw):
        if path.endswith('/estimate'):
            return {'budget_core_hours': 2.0, 'case_count': 1}
        if path.endswith('/input-preflight'):
            return {'input_ready': True, 'lock_digest': lock}
        if path.endswith('/cancel'):
            submitted.append('cancel')
            return {'state': 'cancel_requested'}
        if path == '/jobs/{identifier}':
            return {'id': kw['identifier'], 'study': s['id'], 'workspace': w['id'], 'status': 'running'}
        if path.endswith('/convergence'):
            assert kw['body'].budget_confirmed and kw['body'].max_core_hours == 4
            submitted.append('convergence')
            return {'status': 'running', 'id': str(uuid4())}
        raise AssertionError(path)
    monkeypatch.setattr(external_hpc, 'endpoint', endpoint)
    def run(wid, sid, request, **kw):
        assert kw['asynchronous'] and kw['checked_preflight']['lock_digest'] == lock
        submitted.append('run')
        return {'id': str(uuid4()), 'status': 'running', 'input_digest': 'a' * 64}
    monkeypatch.setattr(research, 'preflight', lambda *a: {'ready': True, 'lock_digest': lock})
    monkeypatch.setattr(research, 'execute', run)
    args = {'study_id': s['id'], 'max_core_hours': 4}
    def plan(tool, args):
        return propose(client, open_session(client, w), tool, args)
    assert invoke(client, open_session(client, w), 'propose_hpc_run', {**args, 'max_core_hours': 3})['status'] == 'error'
    stale = plan('propose_hpc_run', args)
    profile['cpus'] = 8
    assert decide(client, stale)['receipt']['executed'] is False
    accepted = plan('propose_hpc_run', args)
    assert accepted['approval_level'] == 'L2' and not submitted
    receipt = decide(client, accepted)['receipt']
    assert receipt['run_id'] and receipt['max_core_hours'] == 4 and not receipt['engineering_approval']
    assert decide(client, accepted)['receipt'] == receipt and submitted == ['run']
    lost = plan('propose_hpc_run', args)
    checks[lost['id']] = {'state': 'submitted', 'job_id': '1001'}
    uncertain = decide(client, lost)['receipt']
    assert uncertain['may_have_written'] and uncertain['preflight']['job_id'] == '1001' and submitted == ['run']
    monkeypatch.setattr(research, 'get_run', lambda *_: {'study': s['id'], 'integrity': 'verified',
        'freshness': 'current', 'status': 'succeeded', 'output_digest': 'd' * 64})
    convergence = plan('propose_hpc_convergence', {**args, 'source_run_id': receipt['run_id']})
    assert submitted == ['run']
    assert decide(client, convergence)['receipt']['source_run_id'] == receipt['run_id']
    cancel = plan('propose_hpc_cancel', {'id': receipt['run_id'], 'kind': 'job'})
    assert submitted == ['run', 'convergence']
    assert decide(client, cancel)['receipt']['status'] == 'cancel_requested'
    assert submitted == ['run', 'convergence', 'cancel']
