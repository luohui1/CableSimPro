"""Run the Agent's additional rating operations against an isolated real workspace."""
from copy import deepcopy
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException

from backend.harness import external_hpc
from test_harness_external import call, client, open_session
from test_harness_external_actions import counts, decide, propose, resume
from test_research import study


def scoped(client, scope, tool, arguments):
    response = call(client, tool, arguments, scope['session'], scope['turn'])
    assert response.status_code == 200, response.text
    return response.json()


def test_preview_preflight_and_hpc_list_leave_no_saved_runs(client):
    wid, definition = study(client)
    args = {'study_id': definition['id']}
    scope = open_session(client, wid)
    before = counts(client)
    checked = scoped(client, scope, 'study_input_check', args)
    assert checked['status'] == 'ok' and checked['data']['ready'], checked
    assert scoped(client, scope, 'hpc_job_list', args)['data']['jobs'] == []
    plan = {'goals': [{'id': 'preview', 'description': '完成人工审阅的试算',
                       'requires': [{'tool': 'propose_study_preview', 'arguments': args}]}]}
    assert scoped(client, scope, 'task_plan', plan)['data']['goals'][0]['status'] == 'pending'
    rejected = propose(client, scope, 'propose_study_preview', args)
    decide(client, rejected, False)
    scope = resume(client, scope)
    assert scoped(client, scope, 'task_plan', plan)['data']['goals'][0]['status'] == 'pending'
    preview = propose(client, scope, 'propose_study_preview', args)
    assert counts(client) == before
    accepted = decide(client, preview)
    receipt = accepted['receipt']
    assert receipt['kind'] == 'preview' and receipt['persisted'] is False, receipt
    assert receipt['status'] == 'succeeded' and receipt['headlines'], receipt
    assert decide(client, preview) == accepted
    assert counts(client) == before
    scope = resume(client, scope)
    assert scoped(client, scope, 'task_plan', plan)['data']['goals'][0]['status'] == 'satisfied'
    refused = scoped(client, scope, 'propose_hpc_refinement', {
        **args, 'source_run_id': str(uuid4()), 'max_steps': 2, 'max_core_hours': 1, 'tolerance_k': .05})
    assert refused['status'] == 'error' and counts(client) == before


def test_review_layout_and_project_with_exact_model_version(client):
    models = call(client, 'rating_model_list', {}).json()['data']['items']
    assert models and all(m['version'] and len(m['content_sha256']) == 64 for m in models)
    model = models[0]
    source = client.post('/api/design/study-workspaces', json={'model_id': model['id'], 'content_sha256': model['content_sha256']})
    assert source.status_code == 201, source.text
    wid = source.json()
    scope = open_session(client, wid)
    before = counts(client)
    spec = {'kind': 'flat', 'depth': 1.15, 'spacing': .27}
    layout = propose(client, scope, 'propose_section_layout', spec)
    assert layout['changes'] and counts(client) == before
    assert decide(client, layout, False)['status'] == 'rejected'
    scope = resume(client, scope)
    layout = propose(client, scope, 'propose_section_layout', spec)
    saved = decide(client, layout)['receipt']
    assert saved['kind'] == 'layout' and saved['workspace_id'] == wid['id'], saved
    scope = resume(client, scope)
    replacement = models[1]
    binding = propose(client, scope, 'propose_rating_model', {'model_id': replacement['id'], 'content_sha256': replacement['content_sha256']})
    assert len(binding['changes']) > 8
    assert decide(client, binding)['receipt']['content_sha256'] == replacement['content_sha256']
    scope = resume(client, scope)
    model = models[0]
    project = propose(client, scope, 'propose_rating_project', {
        'project_name': '审阅后建立的工程', 'model_id': model['id'], 'content_sha256': model['content_sha256']})
    assert counts(client)['workspaces'] == before['workspaces']
    approved = decide(client, project)
    assert approved['receipt']['workspace_id'] != wid['id'] and approved['receipt']['kind'] == 'project', approved
    assert decide(client, project) == approved
    assert counts(client)['workspaces'] == before['workspaces'] + 1
    assert counts(client)['study_runs'] == before['study_runs']


def test_sweep_definition_and_plan_use_saved_receipts(client):
    wid, source = study(client)
    scope = open_session(client, wid)
    args = {'study_id': source['id']}
    plan = {'goals': [{'id': 'check', 'description': '核对本研究输入',
                       'requires': [{'tool': 'study_input_check', 'arguments': args}]}]}
    assert scoped(client, scope, 'task_plan', plan)['data']['goals'][0]['status'] == 'pending'
    assert scoped(client, scope, 'study_input_check', args)['status'] == 'ok'
    assert scoped(client, scope, 'task_plan', plan)['data']['goals'][0]['status'] == 'satisfied'
    sweep = {'kind': 'sweep', 'samples': [
        {'label': '原土壤', 'changes': {'/input/sections/0/medium/surface_temperature': 295.15}},
        {'label': '较热土壤', 'changes': {'/input/sections/0/medium/surface_temperature': 298.15}}]}
    before = counts(client)
    proposal = propose(client, scope, 'propose_study', {'source_study_id': source['id'], 'title': '环境温度扫描', 'driver': sweep})
    assert counts(client) == before
    saved = decide(client, proposal)['receipt']
    assert saved['kind'] == 'study' and counts(client)['study_runs'] == before['study_runs']
    result = decide(client, propose(client, resume(client, scope), 'propose_study_run', {'study_id': saved['study_id']}))['receipt']
    record = client.get(f"/api/workspaces/{wid['id']}/studies/{saved['study_id']}/runs/{result['run_id']}").json()
    assert record['integrity'] == 'verified' and len(record['output']['cases']) == 2


def test_batch_preserves_each_approved_input(client):
    workspace, source = study(client)
    definition = source['definition']
    rows = []
    for i, temperature in enumerate((291.15, 297.15)):
        document = deepcopy(definition['method_input'])
        document['sections'][0]['medium']['surface_temperature'] = temperature
        rows.append({'case_id': f'batch-{i}', 'label': f'试验工况 {i}', 'input': document,
                     'parameters': definition['parameters']})
    scope = open_session(client, workspace)
    proposal = propose(client, scope, 'propose_study', {'source_study_id': source['id'],
                       'title': '指定两组输入', 'driver': {'kind': 'batch', 'cases': rows}})
    sid = decide(client, proposal)['receipt']['study_id']
    run = propose(client, resume(client, scope), 'propose_study_run', {'study_id': sid})
    rid = decide(client, run)['receipt']['run_id']
    root = f"/api/workspaces/{workspace['id']}/studies/{sid}/runs/{rid}"
    result = client.get(root).json()
    assert result['integrity'] == 'verified'
    assert [c['case_id'] for c in result['output']['cases']] == [c['case_id'] for c in rows]
    for row in rows:
        frozen = client.get(root + '/cases/' + row['case_id'] + '/input').json()
        assert frozen['integrity'] == 'verified'
        assert frozen['input']['sections'][0]['medium'] == row['input']['sections'][0]['medium']


def test_hpc_refinement_uses_reviewed_partition_budget_and_request_identity(monkeypatch):
    wid, sid, rid, pid = (str(uuid4()) for _ in range(4))
    method = {'plugin_id': 'cablesim.simulation', 'capability': 'iec-thermal-field', 'version': 'fixture'}
    study_record = {'id': sid, 'revision': 1}
    source = {'study': sid, 'integrity': 'verified', 'status': 'succeeded', 'freshness': 'current',
              'snapshot': {'definition': {'method': method}}, 'output_digest': 'immutable-digest'}
    actions = SimpleNamespace(study=lambda task, study_id: (study_record, {'method': method}),
                              research=SimpleNamespace(get_run=lambda workspace, run: source))
    config = {'partition': 'dg83'}
    submitted = []

    def dispatch(actions, suffix, verb='GET'):
        if suffix.endswith('/availability'):
            return lambda *_: {'location': 'slurm', 'configured': True}
        if suffix == 'profile/configuration':
            return lambda: {'configuration': config}
        if suffix.endswith('/estimate'):
            return lambda *_: {'budget_core_hours': 1}
        assert suffix.endswith('/convergence') and verb == 'POST'

        def record(workspace, study_id, request):
            submitted.append((workspace, study_id, request))
            return {'id': pid, 'workspace': workspace, 'study': study_id, 'status': 'queued', 'rows': []}
        return record

    monkeypatch.setattr(external_hpc, 'endpoint', dispatch)
    task = {'workspace_id': wid, 'workspace_revision': 5}
    args = {'study_id': sid, 'source_run_id': rid, 'max_steps': 2, 'max_core_hours': 3, 'tolerance_k': .05}
    changes = {}
    external_hpc.prepare(actions, task, args, changes.__setitem__)
    assert not submitted and changes['本次预估核时'] == 1 and 'dg83' in changes['执行位置']
    proposal = {'id': pid, 'arguments': args}
    config['partition'] = 'elsewhere'
    with pytest.raises(HTTPException):
        external_hpc.submit(actions, task, proposal)
    config['partition'] = 'dg83'
    source['integrity'] = 'unverified'
    with pytest.raises(HTTPException):
        external_hpc.submit(actions, task, proposal)
    assert not submitted
    source['integrity'] = 'verified'
    assert external_hpc.submit(actions, task, proposal)['job_status'] == 'queued'
    workspace, study_id, request = submitted[0]
    assert (workspace, study_id, request.request_id, request.source_run_id) == (wid, sid, UUID(pid), UUID(rid))
    assert request.budget_confirmed and request.max_core_hours == 3
