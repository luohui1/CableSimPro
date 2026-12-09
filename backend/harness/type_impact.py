"""Compare the two exact inputs of a reviewed type edit through sealed local methods."""
from time import time

from fastapi import HTTPException

from backend.kernel.requirements import Requirements, resolve_short_circuit_basis
from backend.kernel.type_specification import CHANNELS
from backend.kernel.type_versions import geometry_metrics
from backend.kernel.verified_executor import verification_scope
from backend.kernel.workspace import fingerprint
from backend.plugin_host.registry import PluginHostError
from .external_execution import require_local
from .type_design import candidate


METHODS = {
    'geometry': ('cablesim.cable-geometry', 'concentric-model'),
    'electrical': ('cablesim.type-electrical', 'electrical'),
    'short_circuit': ('cablesim.type-electrical', 'short-circuit'),
    'standards': ('cablesim.standard-check', 'dimensions'),
}


def quantities(channel, document, artifact):
    if channel == 'geometry':
        values = geometry_metrics({'domain': document}, {'artifact': artifact}, None)
        return {key: {'label': label, **values[key]} for key, label in
                [('outer_diameter', '外径'), ('copper_mass', '导体铜重')]}
    if channel == 'standards':
        return {row['id']: {'label':row['title'], 'value':row.get('verdict'), 'unit':None,
                            'reason':row.get('reason')} for row in artifact['rows']}
    return {row['id']: {'label':row['title'], 'value':row.get('value') if row.get('status') == 'available' else None,
                        'unit':row.get('unit'), 'reason':row.get('reason')} for row in artifact['rows']}


def type_impact(harness, pid):
    with harness.tasks.db() as db:
        task, proposal, decision = harness.tasks.proposal(db, pid)
    if proposal.get('kind') != 'type' or decision or proposal['expires'] < time():
        raise HTTPException(409, '请选择仍待审阅的型号结构提案。')
    current, state, _ = harness.proposals.source(task)
    revision = proposal['workspace_revision']
    if current['revision'] != revision:
        raise HTTPException(409, '型号版本已变化，请基于当前修订重新提出改动。')
    after, _, _ = candidate(state, proposal['changes'], pid)
    if fingerprint(after) != proposal['candidate_digest']:
        raise HTTPException(409, '重建的草稿与保存提案摘要不一致。')
    documents = [state['domain'], after]
    research = harness.research
    studies = research.list_studies(task['workspace_id'])
    rows, sources = [], {}
    with verification_scope():
        for channel, (plugin_id, capability) in METHODS.items():
            try:
                saved = next((s['definition'] for s in reversed(studies)
                              if s['definition']['input_source'] == 'domain'
                              and s['definition']['method']['plugin_id'] == plugin_id
                              and s['definition']['method']['capability'] == capability), None)
                installed = research.registry().plugins[plugin_id]
                method = saved['method'] if saved else {**research.pin(installed), 'capability': capability}
                plugin, cap = require_local(research, {'method':method})
                params = saved['parameters'] if saved else state.get('type_specification_conditions', {}).get(channel, {})
                cases = []
                for case_id, doc in zip(('before','after'), documents):
                    parameters = {**params, 'cable_type_id':doc['cable_types'][0]['id']}
                    if channel == 'standards':
                        parameters.update(Requirements(research).document_basis(doc, revision)['parameters'])
                    elif channel == 'short_circuit':
                        parameters = resolve_short_circuit_basis(research, method, doc, parameters)['parameters']
                    cases.append({'case_id':case_id, 'input':doc, 'parameters':parameters})
                result = research.executor.run(plugin_id, cap.id, cases, expected_manifest=plugin.manifest)
                by_case = {c.case_id:c for c in result.cases}
                results = []
                for case in cases:
                    value = by_case[case['case_id']]
                    if value.status != 'succeeded':
                        raise HTTPException(422, value.error or '此输入未取得计算结果。')
                    results.append(quantities(channel, case['input'], value.artifacts[CHANNELS[channel]]))
                sources[channel] = {'method':method, 'request_digest':result.request_sha256,
                                    'artifacts':{k:v.artifact_digests[CHANNELS[channel]] for k,v in by_case.items()}}
                before, changed = results
                for key in dict.fromkeys([*before,*changed]):
                    a, b = before.get(key,{}), changed.get(key,{})
                    rows.append({'channel':channel, 'id':key, 'label':b.get('label') or a.get('label'),
                                 'before':a.get('value'), 'after':b.get('value'), 'unit':b.get('unit') or a.get('unit'),
                                 'delta':b['value']-a['value'] if a.get('unit') == b.get('unit') and
                                 all(type(v.get('value')) in (float,int) for v in (a,b)) else None,
                                 'reason':b.get('reason') or a.get('reason')})
            except (HTTPException, PluginHostError, KeyError, ValueError) as exc:
                reason = exc.detail if isinstance(exc, HTTPException) else str(exc)
                rows.append({'channel':channel, 'id':channel, 'label':channel, 'before':None, 'after':None,
                             'reason':reason.get('message',str(reason)) if isinstance(reason,dict) else str(reason)})
    return {'persisted':False, 'revision':revision, 'sources':sources, 'rows':rows,
            'documents':[{'cable':doc['cable_types'][0], 'materials':doc['materials'],
                          'digest':fingerprint(doc)} for doc in documents]}
