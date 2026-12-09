"""One three-core cable per circuit, API binding and physical template counts."""
from copy import deepcopy
import importlib.util
from pathlib import Path
from uuid import uuid4
from fastapi.testclient import TestClient
import pytest
from backend.main import create_app
from backend.domain.models import DomainDocument
from backend.domain.guards import pointer
from backend.kernel.scenarios import make_router,apply_layout


def design():
    # Reuse the declared primitive hand-check design, not a manufacturer model.
    path=Path(__file__).resolve().parents[1]/'plugins/cablesim.iec60287/tests/test_three_core.py'
    spec=importlib.util.spec_from_file_location('three_core_hand_check',path);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
    d=module.document()
    categories={'cu':'conductor','xlpe':'insulation','semi':'semiconductor','fibre':'filler','pvc':'polymer','steel':'metal','soil':'soil','duct':'duct'}
    for m in d['materials']:m.update(label=m['id'],category=categories[m['id'].split('/')[-1]])
    d['materials'][0]['standard_kind']='copper_bare'
    return DomainDocument.model_validate(d).model_dump(mode='json')


def test_single_core_layout_includes_core_layers_and_corrugation_envelope():
    from backend.kernel.scenarios import system_models
    from backend.domain.migration import convert
    from backend.kernel.presets import presets
    d=convert(presets()[0]['scenario'])['document']
    cable=d['cable_types'][0]
    model=deepcopy(system_models()[0]['payload']['cable_type'])
    model['id']=cable['id'];d['cable_types']=[model]
    d['materials']+=system_models()[0]['payload']['materials']
    d['materials']=list({m['id']:m for m in d['materials']}.values())
    layers=model['common_layers'];model['common_layers']=[];model['cores'][0]['layers']=layers
    layers[3].update(form='corrugated',corrugation_depth=.004,corrugation_pitch=.025)
    expected=model['cores'][0]['conductor']['diameter']+2*(sum(l['thickness'] for l in layers)+.004)
    result=apply_layout(d,'trefoil')
    points=result['sections'][0]['placements']
    from math import hypot
    assert hypot(points[0]['x']-points[1]['x'],points[0]['z']-points[1]['z'])==pytest.approx(expected)


def test_single_core_duct_bank_uses_requested_pitch_on_both_axes():
    from fastapi import HTTPException
    from backend.domain.migration import convert
    from backend.kernel.presets import presets

    document = convert(presets()[0]['scenario'])['document']
    for requested, expected in [(None, .25), (.21, .21)]:
        layout = apply_layout(deepcopy(document), 'ducts_2x3', depth=1.2, spacing=requested)
        points = layout['sections'][0]['placements']
        assert points[1]['x'] - points[0]['x'] == pytest.approx(expected)
        assert points[3]['z'] - points[0]['z'] == pytest.approx(expected)
        assert sum(point['z'] for point in points) / len(points) == pytest.approx(-1.2)
    with pytest.raises(HTTPException) as invalid:
        apply_layout(document, 'ducts_2x3', depth=1.2, spacing=.15)
    assert invalid.value.status_code == 422


def test_large_single_core_template_scales_duct_and_keeps_soil_profile():
    from fastapi import HTTPException
    from backend.domain.migration import convert
    from backend.domain.models import CableType
    from backend.kernel.presets import presets
    from backend.kernel.scenarios import system_models

    document = convert(presets()[0]['scenario'])['document']
    payload = deepcopy(system_models()[2]['payload'])
    cable = payload['cable_type']
    cable['id'] = document['cable_types'][0]['id']
    document['cable_types'] = [cable]
    document['materials'] = list({m['id']: m for m in document['materials'] + payload['materials']}.values())
    soil = next(m['id'] for m in document['materials'] if m['category'] == 'soil')
    document['sections'][0]['soil_layers'] = [{'id': 'region/soil-test', 'label': '现有土层', 'material': soil, 'top_z': 0, 'bottom_z': -2}]
    diameter = 2 * CableType.model_validate(cable).radius()
    assert diameter > .064
    ducted = apply_layout(document, 'ducts', 1.2, preserve_soil_layers=True, duct_clearance_ratio=1.7)
    section = ducted['sections'][0]
    assert section['soil_layers'][0]['id'] == 'region/soil-test'
    assert all(e['inner_diameter'] == pytest.approx(1.7 * diameter) for e in section['enclosures'])
    for kind in ('tray', 'tunnel'):
        air = apply_layout(document, kind)
        assert air['sections'][0]['enclosures'][0]['width'] >= 2 * .15 + diameter
    with pytest.raises(HTTPException, match='建议至少'):
        apply_layout(document, 'ducts', 1.2, spacing=diameter)


def test_custom_three_core_duct_grid_keeps_spare_holes_without_loads():
    from backend.kernel.scenarios import DuctGrid

    grid = DuctGrid(rows=2, columns=4, occupied_cells=[(1, 3), (0, 0)])
    result = apply_layout(design(), 'three_core_ducts_custom', depth=1.2, duct_grid=grid)
    section = result['sections'][0]
    assert section['layout_template']['occupied_cells'] == [[0, 0], [1, 3]]
    assert len(section['enclosures']) == 8
    assert sum(not duct['contains'] for duct in section['enclosures']) == 6
    assert len(result['circuits']) == len(section['placements']) == 2
    load = result['load_cases'][0]['currents']
    assert set(load) == {circuit['id'] for circuit in result['circuits']}
    with pytest.raises(ValueError, match='穿缆孔位'):
        DuctGrid(rows=2, columns=4, occupied_cells=[(2, 1)])


def test_section_operations_keep_placements_and_loads_in_sync():
    from backend.domain.section_ops import apply_section_ops

    original = apply_layout(design(), 'three_core_ducts_horizontal', 1.2)
    circuit = original['circuits'][0]
    cable = circuit['cables'][0]['id']
    load = original['load_cases'][0]
    load['currents'][cable] = 415.0
    section = original['sections'][0]
    sid = section['id']
    copy = apply_section_ops(original, [{'op': 'duplicate_circuit', 'section_id': sid, 'circuit_id': circuit['id']}])
    clone = copy['circuits'][-1]
    clone_cable = clone['cables'][0]['id']
    assert copy['load_cases'][0]['currents'][clone_cable] == 415.0
    assert copy['load_cases'][0]['currents'][clone['id']] == load['currents'][circuit['id']]
    place = copy['sections'][0]['placements'][-1]
    assert place['cable'] == clone_cable
    assert copy['sections'][0]['enclosures'][-1]['contains'] == [clone_cable]
    DomainDocument.model_validate(copy)
    result = apply_section_ops(copy, [{'op': 'remove_circuit', 'section_id': sid, 'circuit_id': clone['id']}])
    assert result['load_cases'] == original['load_cases']
    assert result['sections'][0]['placements'] == section['placements']
    assert result['sections'][0]['enclosures'][-1]['contains'] == []
    DomainDocument.model_validate(result)


def test_section_operations_add_remove_environment_objects():
    from backend.domain.section_ops import apply_section_ops

    original = design()
    sid = original['sections'][0]['id']
    soil = next(m['id'] for m in original['materials'] if m['category'] == 'soil')
    duct = next(m['id'] for m in original['materials'] if m['category'] == 'duct')
    operations = [
        {'op': 'add_soil_layer', 'section_id': sid, 'unit': 'm',
         'value': {'id': 'region/layer-test', 'label': '测试土层', 'material': soil, 'top_z': 0, 'bottom_z': -.3}},
        {'op': 'add_backfill', 'section_id': sid, 'unit': 'm',
         'value': {'id': 'region/backfill-test', 'label': '测试回填', 'material': soil, 'x': 2, 'z': -1, 'width': 1, 'height': 1}},
        {'op': 'add_duct', 'section_id': sid, 'unit': 'm',
         'value': {'id': 'enclosure/duct-test', 'type': 'duct', 'material': duct, 'x': 3, 'z': -1,
                   'inner_diameter': .18, 'outer_diameter': .2, 'contains': []}},
    ]
    result = apply_section_ops(original, operations)
    DomainDocument.model_validate(result)
    remove = [{'op': edit['op'].replace('add', 'remove', 1), 'section_id': sid,
               'object_id': edit['value']['id']} for edit in operations]
    assert apply_section_ops(result, remove) == original


def test_section_operations_add_explicit_circuit_and_current():
    from backend.domain.section_ops import apply_section_ops

    original = design()
    section = original['sections'][0]
    load = original['load_cases'][0]
    circuit = deepcopy(original['circuits'][0])
    circuit.update(id='circuit/second', label='独立回路')
    circuit['cables'][0]['id'] = 'cable/second'
    target = {'op': 'add_circuit', 'section_id': section['id'], 'unit': 'm', 'circuit': circuit,
              'placements': [{'cable': 'cable/second', 'x': 2.0, 'z': -1.0}],
              'load_currents': {load['id']: 250}}
    draft = apply_section_ops(original, [target])
    DomainDocument.model_validate(draft)
    assert draft['circuits'][-1]['id'] == 'circuit/second'
    assert draft['sections'][0]['placements'][-1]['cable'] == 'cable/second'
    assert draft['load_cases'][0]['currents']['circuit/second'] == 250
    assert 'circuit/second' not in load['currents']


@pytest.mark.parametrize('kind,count,ducts',[
    ('three_core_buried_single',1,0),('three_core_buried_horizontal',3,0),
    ('three_core_ducts_horizontal',3,3),('three_core_ducts_2x3',6,6),('three_core_ducts_3x3',9,9)])
def test_three_core_template_counts_and_no_hidden_phase_sources(kind,count,ducts):
    result=apply_layout(design(),kind,1.2)
    assert len(result['circuits'])==count
    assert len(result['sections'][0]['placements'])==count
    assert len(result['sections'][0]['enclosures'])==ducts
    assert all(len(c['cables'])==1 and c['cables'][0]['phase']=='L1L2L3' for c in result['circuits'])
    again=apply_layout(result,'three_core_buried_single',1.2)
    assert len(again['circuits'])==1 and len(again['load_cases'][0]['currents'])==1


def test_new_study_only_catalog_retains_unreviewed_source_and_pinned_digest(tmp_path):
    app=create_app(tmp_path/'inquiry.sqlite');app.include_router(make_router(app.state.workspace_store))
    fallback=next(r for r in app.router.routes if getattr(r,'path',None)=='/api/{path:path}');app.router.routes.remove(fallback);app.router.routes.append(fallback)
    with TestClient(app) as client:
        d=design();created=client.post('/api/domain-cable-models',json={'name':'Explicit hand-check model','version':'1.0.0','cable_type':d['cable_types'][0],'materials':d['materials'],'sources':{'/cable_type':{'kind':'user','reference':'Isolated API test design with given SI primitive inputs','reviewed':False}},'confirmed':False})
        assert created.status_code==201,created.text
        cid=created.json()['id'];response=client.get('/api/design/study-cable-models');assert response.status_code==200,response.text
        catalog=response.json();model=next(m for m in catalog if m['id']=='candidate:'+cid)
        assert not any(m['id']=='candidate:'+cid for m in client.get('/api/design/cable-models').json())
        response=client.post('/api/design/study-workspaces',json={'model_id':model['id'],'content_sha256':model['content_sha256'],'three_core_layout':'three_core_ducts_horizontal','target_current_a':400})
        assert response.status_code==201,response.text
        w=response.json();assert w['study_cable_reference']['state']=='draft'
        assert len(w['domain']['circuits'])==3 and all(v==400 for v in w['domain']['load_cases'][0]['currents'].values())
        assert not w['domain']['provenance'][pointer('cable_types',w['domain']['cable_types'][0]['id'])]['reviewed']
        # Unused soil/duct materials in an imported payload never become cable
        # locks or silently replace the editable installation facts.
        assert not any(m['id'] in ('material/soil','material/duct') for m in model['payload']['materials'])
        saved=client.put(f'/api/workspaces/{w["id"]}/domain',json={'expected_revision':w['revision'],'document':w['domain']})
        assert saved.status_code==200,saved.text
        bad=client.post('/api/design/study-workspaces',json={'model_id':model['id'],'content_sha256':'0'*64})
        assert bad.status_code==409


def test_three_core_host_execution_validates_armour_quantities_and_snapshot(tmp_path):
    app=create_app(tmp_path/'three-core.sqlite')
    app.include_router(make_router(app.state.workspace_store))
    fallback=next(r for r in app.router.routes if getattr(r,'path',None)=='/api/{path:path}');app.router.routes.remove(fallback);app.router.routes.append(fallback)
    with TestClient(app) as c:
        doc=design();item=c.post('/api/domain-cable-models',json={'name':'宿主三芯手算输入','version':'hand-check','cable_type':doc['cable_types'][0],'materials':doc['materials'],'sources':{'/cable_type':{'kind':'user','reference':'Explicit hand-check primitive inputs, not manufacturer or approved engineering facts','reviewed':False}},'confirmed':False})
        assert item.status_code==201,item.text
        model=next(m for m in c.get('/api/design/study-cable-models').json() if m['id']=='candidate:'+item.json()['id'])
        saved=c.post('/api/design/study-workspaces',json={'model_id':model['id'],'content_sha256':model['content_sha256'],'three_core_layout':'three_core_ducts_horizontal','target_current_a':400})
        assert saved.status_code==201,saved.text
        w=saved.json()
        method=next(v['method'] for v in c.get('/api/methods').json() if v['method']['plugin_id']=='cablesim.iec60287')
        config={'title':'手算三芯完整宿主传输验证','input_source':'domain','method':{**method,'capability':'steady-rating'},
            'parameters':{'ks':1,'kp':1,'t4_form':'exact','eddy':'ignored','solver':{'initial_sheath_temperature_c':70,'max_iterations':300,'current_tolerance_a':1e-7},'duct':{'u':1.87,'v':.312,'y_per_k':.0037,'initial_mean_air_temperature_c':40}}}
        r=c.post('/api/workspaces/'+w['id']+'/studies',json={**config,'expected_revision':w['revision']});assert r.status_code==201,r.text
        root='/api/workspaces/'+w['id']+'/studies/'+r.json()['id']
        pre=c.get(root+'/preflight',params={'expected_revision':w['revision'],'expected_study_revision':1});assert pre.status_code==200 and pre.json()['ready'],pre.text
        run=c.post(root+'/runs',json={'expected_revision':w['revision'],'expected_study_revision':1,'request_id':str(uuid4()),'scope_acknowledged':True,'lock_digest':pre.json()['lock_digest']})
        assert run.status_code==200,run.text
        run=run.json();assert run['status']=='succeeded',run.get('error')
        case=run['output']['cases'][0];assert case['status']=='succeeded'
        assert len([q for q in case['results'] if q['key']=='x-cablesim.iec60287.loss_factor.armour'])==3
        trace=case['artifacts']['x-cablesim.iec60287-trace'];assert trace['verification']['passed']
        assert trace['operating']['cable_states'][0]['conductor_loss_w_m']==pytest.approx(sum(s['conductor_loss_w_m'] for s in trace['operating']['cable_states'][0]['cores']))
        delivery=c.post('/api/workspaces/'+w['id']+'/deliveries',json={'run_ids':[run['id']]});assert delivery.status_code==201,delivery.text
        html=delivery.json()['html']
        assert 'data-section="three-core-thermal"' in html and 'data-section="core-losses"' in html
