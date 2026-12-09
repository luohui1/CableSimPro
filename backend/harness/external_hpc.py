"""Scoped adapters for the host's Slurm admission, job and field interfaces."""
from uuid import UUID

from fastapi import HTTPException
from backend.kernel.batch_convergence import RefineRequest
from backend.kernel.batch_field_projection import read_display
from backend.kernel.contracts import RunStudy
from backend.kernel.workspace import fingerprint
from .contracts import ToolResult
from .tool_registry import Tool, object_schema

READS = dict.fromkeys(('hpc_input_preflight', 'hpc_estimate', 'hpc_job_read', 'hpc_field_read'), 'workspace')
ACTIONS = dict.fromkeys(('propose_hpc_run', 'propose_hpc_convergence', 'propose_hpc_cancel'), 'workspace')
ID = {'type': 'string', 'pattern': '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'}
BUDGET = {'type': 'number', 'exclusiveMinimum': 0, 'maximum': 2000}
STUDY = {'study_id': ID, 'module': {'type': 'string', 'pattern': '^[a-z][a-z0-9-]{0,63}$'}}
JOB = object_schema({'id': {'type': 'string', 'minLength': 1, 'maxLength': 160},
                     'kind': {'enum': ['job', 'convergence']}}, ['id', 'kind'])


def tools():
    rows = [
        ('hpc_input_preflight', '超算输入预检', 'read', '检查当前输入及锁，不建网格。', object_schema(STUDY, ['study_id'])),
        ('hpc_estimate', '估算超算核时', 'read', '读取分配核时上界与节点限制。', object_schema(STUDY, ['study_id'])),
        ('hpc_job_read', '读取作业进度', 'read', '按已知保存作业或收敛记录读取状态。', JOB),
        ('hpc_field_read', '读取温度场投影', 'read', '返回已验证的保存场、热点、单位与显示投影地址。', object_schema({'run_id': ID}, ['run_id'])),
        ('propose_hpc_run', '提出超算运行', 'propose', '单独审阅有限元单次预检及求解的核时上限。', object_schema({
            **STUDY, 'max_core_hours': BUDGET}, ['study_id', 'max_core_hours'])),
        ('propose_hpc_convergence', '提出超算收敛', 'propose', '从本研究的保存场开始自动收敛。审核网格、级数、温差和累计核时上限。', object_schema({
            'study_id': ID, 'source_run_id': ID, 'max_core_hours': BUDGET,
            **{key: RefineRequest.model_json_schema()['properties'][key] for key in
               ('max_steps', 'max_nodes', 'tolerance_k', 'calculate_final_rating')}}, ['study_id', 'source_run_id', 'max_core_hours'])),
        ('propose_hpc_cancel', '提出取消超算作业', 'propose', '单独审阅后向原作业请求取消，以返回状态确认。', JOB),
    ]
    return {row[0]: Tool(*row) for row in rows}


def endpoint(actions, path, method=None, **kwargs):
    registered = '/api/hpc/' + path.lstrip('/')
    route = next((r for r in actions.broker.platform.app.routes if getattr(r,'path',None)==registered
                  and (method is None or method in r.methods)),None)
    if not route:
        raise HTTPException(503, '宿主没有注册所需的超算接口。')
    return route.endpoint(**kwargs) if path.startswith('/') else route.endpoint


def study_input(actions, task, args, estimate=False):
    wid, sid = task['workspace_id'], args['study_id']
    study, selected = actions.study(task, sid, args.get('module'))
    if selected['driver'].get('candidate_ids') or selected.get('candidate_completions'):
        raise HTTPException(422, '估算前须完成候选型号工程输入。')
    kwargs = dict(wid=wid, sid=sid, expected_revision=task['workspace_revision'],
                  expected_study_revision=study['revision'], module=args.get('module'))
    suffix = 'estimate' if estimate else 'input-preflight'
    if estimate and not hasattr(actions.research.executor, 'required'):
        raise HTTPException(422, '当前执行器未配置超算。')
    result = endpoint(actions, '/workspaces/{wid}/studies/{sid}/' + suffix, **kwargs)
    return {**result, 'workspace_id': wid, 'workspace_revision': task['workspace_revision'],
            'study_id': sid, 'study_revision': study['revision'], 'method': selected['method'],
            'engineering_approval': False, **({'unit': 'core·h'} if estimate else {})}


def job(actions, task, args):
    flow = args['kind'] == 'convergence'
    if not flow and not hasattr(actions.research.executor, 'execution_status'):
        raise HTTPException(422, '当前执行器未配置超算作业记录。')
    identifier = str(UUID(args['id'])) if flow else args['id']
    value = endpoint(actions, '/convergence/{identifier}' if flow else '/jobs/{identifier}', identifier=identifier)
    studies = [value['study'], value.get('source_study')]
    if value['workspace'] != task['workspace_id'] or (task.get('study_id') and task['study_id'] not in studies):
        raise HTTPException(403, '作业不属于当前工程或研究。')
    keys = ('id', 'workspace', 'study', 'source_study', 'run_id', 'current_run_id', 'source_run_id', 'status',
            'phase', 'job_id', 'convergence_id', 'rows', 'verdict', 'queue_position', 'cancellable',
            'cancel_requested', 'actual_core_hours', 'used_core_hours', 'budget_core_hours', 'live_core_hours', 'reason')
    execution = value.get('execution') or {}
    return {**{key: value[key] for key in keys if key in value}, 'unit': 'core·h',
            **{key: execution[key] for key in ('job_id','budget_core_hours','slurm_states') if key in execution},
            **({'used_core_hours': value['core_hours']} if 'core_hours' in value else {}),
            **({'max_core_hours': value['request']['max_core_hours']} if flow else {})}


def read(actions, task, name, args):
    if name == 'hpc_job_read':
        data = job(actions, task, args)
    elif name == 'hpc_field_read':
        wid, rid = task['workspace_id'], args['run_id']
        run = read_display(actions.research, wid, rid)
        if task.get('study_id') and run['study'] != task['study_id']:
            raise HTTPException(403, '场不在当前研究范围。')
        if run['integrity'] != 'verified':
            raise HTTPException(409, '保存场完整性未通过。')
        kind = 'x-cablesim.temperature-field'
        fields = [{'case_id': case['case_id'], 'digest': case['artifact_digests'][kind],
                   'hotspot': case['artifacts'][kind]['hotspot'], 'temperature_unit': 'K', 'length_unit': 'm'}
                  for case in (run.get('output') or {}).get('cases', [])
                  if run['artifact_status'].get(case['case_id'], {}).get(kind, {}).get('status') == 'verified']
        if not fields:
            raise HTTPException(422, '此运行没有已验证的保存温度场。')
        data = {'workspace_id': wid, 'study_id': run['study'], 'run_id': rid, 'fields': fields,
                'input_digest': run['input_digest'], 'output_digest': run['output_digest'],
                'view_url': f'/api/hpc/workspaces/{wid}/fields/{rid}/view'}
    else:
        data = study_input(actions, task, args, estimate=name == 'hpc_estimate')
    return ToolResult(status='ok', summary='已读取宿主记录。', data={**data, 'engineering_approval': False})


def prepare_job(actions, task, name, args, change):
    if name == 'propose_hpc_cancel':
        target = job(actions, task, args)
        change('取消目标', target)
        study, _ = actions.study(task, task.get('study_id') or target['study'])
        return {**args, 'study_id': target['study'], 'expected_study_revision': study['revision']}
    study, selected = actions.study(task, args['study_id'], args.get('module'))
    method = selected['method']
    if (method['plugin_id'] != 'cablesim.simulation' or selected['driver']['kind'] != 'single' or selected.get('crosschecks')
            or not hasattr(actions.research.executor, 'required')
            or not actions.research.executor.required(method['plugin_id'], method['capability'])):
        raise HTTPException(422, '请选择配置为 Slurm 的单工况有限元研究。')
    profile = actions.research.executor.allocation_profile()
    if profile.get('partition') != 'dg83':
        raise HTTPException(422, '有限元运行需要配置 dg83 分区。')
    checked = study_input(actions, task, args)
    if not checked['input_ready']:
        raise HTTPException(422, {'code': 'INPUT_INVALID', 'message': '超算输入缺项。', 'issues': checked['cases']})
    estimate = study_input(actions, task, args, estimate=True)
    if estimate['case_count'] != 1:
        raise HTTPException(422, '单次复核须有且仅有一个估算工况。')
    # Same reservation as Refinements.start: one single-case check and one solve.
    upper = 2 * estimate['budget_core_hours']
    if not 0 < upper <= args['max_core_hours']:
        raise HTTPException(422, '核时上限不足以覆盖网格预检和运行。')
    identity = {'study_revision': study['revision'], 'lock_digest': checked['lock_digest'],
        'method': method, 'definition_digest': fingerprint(selected), 'upper_core_hours': upper,
        'partition': 'dg83', 'allocation_digest': fingerprint(profile)}
    if name == 'propose_hpc_convergence':
        for field in ('max_steps', 'tolerance_k', 'max_nodes', 'calculate_final_rating'):
            args = {**args, field: args.get(field, RefineRequest.model_fields[field].default)}
        source = actions.research.get_run(task['workspace_id'], args['source_run_id'])
        if (source['study'] != args['study_id'] or source['integrity'] != 'verified' or source['freshness'] != 'current'
                or source['status'] != 'succeeded' or method['capability'] != 'iec-thermal-field'):
            raise HTTPException(409, '收敛起点必须是本研究当前已验证的有限元场。')
        identity['source_digest'] = source['output_digest']
    change('研究、封签与输入锁', identity)
    change('网格', selected['parameters'].get('mesh'))
    change('累计核时上限', args['max_core_hours'], 'core·h')
    if name == 'propose_hpc_convergence':
        change('收敛设置', {key: value for key, value in args.items() if key != 'study_id'})
    return {'request': args, 'identity': identity}


def execute(actions, task, proposal):
    name, args, pid = proposal['action'], proposal['arguments'], proposal['id']
    if name == 'propose_hpc_cancel':
        target = job(actions, task, args)
        study, _ = actions.study(task, task.get('study_id') or target['study'])
        if target['study'] != args['study_id'] or study['revision'] != args['expected_study_revision']:
            raise HTTPException(409, '取消目标的研究归属变化。')
        route = '/convergence/{identifier}/cancel' if args['kind'] == 'convergence' else '/jobs/{identifier}/cancel'
        result = endpoint(actions, route, identifier=args['id'])
        return {'id': args['id'], 'kind': args['kind'], 'workspace_id': task['workspace_id'],
                'status': result.get('status', result.get('state')), 'response': {
                    key: result[key] for key in ('state', 'cancel_requested', 'job_id') if key in result},
                'engineering_approval': False}
    request = args['request']
    current = prepare_job(actions, task, name, request, lambda *items: None)
    if current != args:
        raise HTTPException(409, '输入、资源估算或研究版本已变化，须重新审阅。')
    wid, sid = task['workspace_id'], request['study_id']
    identity = args['identity']
    if name == 'propose_hpc_convergence':
        body = RefineRequest(**{k: v for k, v in request.items() if k != 'study_id'}, request_id=pid, budget_confirmed=True)
        flow = endpoint(actions, '/workspaces/{wid}/studies/{sid}/convergence', wid=wid, sid=sid, body=body)
        receipt = {'kind': 'convergence', 'id': flow['id'], 'status': flow['status'], 'source_run_id': request['source_run_id']}
    else:
        with actions.research.executor.check_operation(pid):
            check = actions.research.preflight(wid, sid, task['workspace_revision'], identity['study_revision'], request.get('module'))
        if not check['ready'] or check.get('partial') or check['lock_digest'] != identity['lock_digest']:
            raise HTTPException(422, '超算预检失败或锁已变化，已停止求解。')
        # The remote mesh check can take hours. Revalidate the solver allocation
        # after it finishes, before handing off the asynchronous solve.
        if prepare_job(actions, task, name, request, lambda *items: None) != args:
            raise HTTPException(409, '网格预检期间输入或分配预算发生变化，已停止求解。')
        run = actions.research.execute(wid, sid, RunStudy(request_id=pid, expected_revision=task['workspace_revision'],
            expected_study_revision=identity['study_revision'], lock_digest=check['lock_digest'],
            scope_acknowledged=True, module=request.get('module')), asynchronous=True, checked_preflight=check)
        receipt = {'kind': 'job', 'id': run['id'], 'run_id': run['id'], 'status': run['status'], 'input_digest': run['input_digest']}
    return {**receipt, 'workspace_id': wid, 'study_id': sid, 'max_core_hours': request['max_core_hours'], 'engineering_approval': False}


def recover(actions, task, proposal, db):
    name, pid = proposal['action'], proposal['id']
    if name not in ('propose_hpc_run', 'propose_hpc_convergence'):
        return None
    args = proposal['arguments']['request']
    wid, sid = task['workspace_id'], args['study_id']
    if name == 'propose_hpc_run':
        row = db.execute('SELECT id,status,input_digest FROM study_runs WHERE workspace=? AND study=? AND request_id=?',
                         (wid, sid, pid)).fetchone()
        if not row:
            status = getattr(actions.research.executor, 'execution_status', None)
            method = proposal['arguments']['identity']['method']
            check = status(pid, method['plugin_id'], method['capability'], phase='check') if status else None
            if not check:
                return None
            receipt = {'status': 'uncertain', 'kind': 'job', 'may_have_written': True,
                       'preflight': {key: check[key] for key in ('plan_id','job_id','state','actual_cpu_seconds') if key in check},
                       'error': {'message': '存在超算预检记录，尚无对应保存运行。请核对原作业后再决定是否重新提交。'}}
        else:
            receipt = {**dict(row), 'kind': 'job', 'run_id': row['id']}
    else:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='hpc_convergence'").fetchone():
            return None
        row = db.execute("SELECT id,json_extract(state,'$.status') FROM hpc_convergence WHERE request_id=? "
                         "AND json_extract(state,'$.workspace')=? AND json_extract(state,'$.source_study')=?",
                         (pid, wid, sid)).fetchone()
        if not row:
            return None
        receipt = {'id': row[0], 'kind': 'convergence', 'status': row[1], 'source_run_id': args['source_run_id']}
    return {**receipt, 'workspace_id': wid, 'study_id': sid, 'max_core_hours': args['max_core_hours'], 'engineering_approval': False}


def estimate(actions, task, args):
    wid, sid = task['workspace_id'], args['study_id']
    study, selected = actions.study(task, sid)
    if selected['method']['plugin_id'] != 'cablesim.simulation' or selected['method']['capability'] != 'iec-thermal-field':
        raise HTTPException(422, '请选择已保存的 IEC 有限元热场研究。')
    base = 'workspaces/{wid}/studies/{sid}/'
    location = endpoint(actions, base + 'availability')(UUID(wid), UUID(sid), None)
    if location['location'] != 'slurm' or not location['configured']:
        raise HTTPException(422, '有限元方法没有配置可用的 Slurm 执行位置。')
    configuration = endpoint(actions, 'profile/configuration')().get('configuration') or {}
    if configuration.get('partition') != 'dg83':
        raise HTTPException(422, '须由超算配置确认 Slurm 分区为 dg83，再提出有限元作业。')
    budget = endpoint(actions, base + 'estimate')(UUID(wid), UUID(sid), task['workspace_revision'], study['revision'], None)
    return study, selected, budget


def verified_source(actions, task, args, study, method):
    source = actions.research.get_run(task['workspace_id'], args['source_run_id'])
    if (source['study'] != study['id'] or source['integrity'] != 'verified'
            or source['freshness'] != 'current' or source['status'] != 'succeeded'
            or source['snapshot']['definition']['method'] != method):
        raise HTTPException(422, '须选择同研究、同方法的完整且当前有效的有限元保存运行。')
    return source


def prepare(actions, task, args, change):
    study, selected, budget = estimate(actions, task, args)
    source = verified_source(actions, task, args, study, selected['method'])
    if budget['budget_core_hours'] > args['max_core_hours']:
        raise HTTPException(422, '预估核时超过声明的上限。')
    args.update(study_revision=study['revision'], method=selected['method'], output_digest=source['output_digest'])
    for key, label in [('study_id','研究'), ('source_run_id','来源运行'), ('max_core_hours','累计核时上限'),
                       ('max_steps','加密步数上限'), ('tolerance_k','收敛容差 K')]:
        change(label, args[key])
    change('本次预估核时', budget['budget_core_hours'])
    change('执行位置', 'Slurm · dg83')


def receipt(row):
    return {'kind': 'hpc_job', 'job_id': row['id'], 'workspace_id': row['workspace'], 'study_id': row['study'],
            'job_status': row['status'], 'completed_levels': len(row.get('rows', [])), 'executed': True}


def submit(actions, task, proposal):
    args = proposal['arguments']
    study, selected, budget = estimate(actions, task, args)
    source = verified_source(actions, task, args, study, selected['method'])
    if (study['revision'] != args['study_revision'] or selected['method'] != args['method']
            or source['output_digest'] != args['output_digest'] or budget['budget_core_hours'] > args['max_core_hours']):
        raise HTTPException(409, '研究、来源运行或计算预算已变化，请重新审阅。')
    body = RefineRequest(request_id=UUID(proposal['id']), budget_confirmed=True,
                         **{k: args[k] for k in ('source_run_id','max_core_hours','max_steps','tolerance_k')})
    return receipt(endpoint(actions, 'workspaces/{wid}/studies/{sid}/convergence', 'POST')(task['workspace_id'], study['id'], body))


def jobs(actions, task, args):
    actions.study(task, args['study_id'])
    rows = endpoint(actions, 'convergence')(task['workspace_id'], args['study_id'])['items']
    return ToolResult(status='ok', summary='已读取本研究的超算加密作业状态。', data={'jobs': [receipt(row) for row in rows]})
