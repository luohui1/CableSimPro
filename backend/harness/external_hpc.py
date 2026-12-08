"""The Agent uses only the registered hpc_jobs endpoints for Slurm refinement."""
from uuid import UUID
from fastapi import HTTPException
from backend.kernel.batch_convergence import RefineRequest
from .contracts import ToolResult


def endpoint(actions, suffix, method='GET'):
    route = next((route for route in actions.broker.platform.app.routes
                  if getattr(route, 'path', '') == '/api/hpc/' + suffix and method in route.methods), None)
    if not route:
        raise HTTPException(503, '宿主未注册所需超算作业接口。')
    return route.endpoint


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
