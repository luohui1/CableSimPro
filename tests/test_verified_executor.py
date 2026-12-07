"""Content-based seal reuse, recorded evidence, resident isolation and batching."""
from copy import deepcopy
import json
import os

import pytest

from backend.kernel.verified_executor import SealCache, VerifiedExecutor
from backend.plugin_host import Registry, Executor, PluginHostError
from backend.plugin_host.resident import ResidentRunner
from test_plugin_host import fault_host, result, GOOD, SYNTHETIC_IEC


def test_seal_hit_rechecks_bytes_even_with_restored_mtime(tmp_path):
    host=fault_host(tmp_path,result(GOOD));plugin=host.registry.get('acme.fault');cache=SealCache()
    first=cache.verify(plugin);second=cache.verify(plugin)
    assert first['status']=='verified' and not first['cache_hit'] and second['cache_hit']
    assert second['release_digest']==first['release_digest'] and second['verified_at']==first['verified_at']
    entry=plugin.entry;old=entry.stat();entry.write_bytes(entry.read_bytes().replace(b'500.0',b'501.0'))
    os.utime(entry,ns=(old.st_atime_ns,old.st_mtime_ns))
    with pytest.raises(PluginHostError) as failure:cache.verify(plugin)
    assert failure.value.code=='PACKAGE_DIGEST_MISMATCH'


def test_new_package_file_cannot_reuse_a_verified_seal(tmp_path):
    host=fault_host(tmp_path,result(GOOD));plugin=host.registry.get('acme.fault');cache=SealCache();cache.verify(plugin)
    (plugin.directory/'src/extra.txt').write_text('not sealed')
    with pytest.raises(PluginHostError) as failure:cache.verify(plugin)
    assert failure.value.code=='PACKAGE_FILES_MISMATCH'


def test_execution_rechecks_bytes_even_inside_request_scope(tmp_path):
    from backend.kernel.verified_executor import verification_scope
    host=fault_host(tmp_path,result(GOOD));plugin=host.registry.get('acme.fault')
    executor=VerifiedExecutor(registry=host.registry,jobs_root=tmp_path)
    with verification_scope():
        executor.verify_release(plugin)
        assert executor.verify_release(plugin)['request_snapshot_reused']
        plugin.entry.write_bytes(plugin.entry.read_bytes().replace(b'500.0',b'501.0'))
        with pytest.raises(PluginHostError) as failure:
            executor.run('acme.fault','run',[{'case_id':'a','input':{}}])
        assert failure.value.code=='PACKAGE_DIGEST_MISMATCH'


def test_release_change_has_separate_receipt(tmp_path):
    host=fault_host(tmp_path,result(GOOD));cache=SealCache();first=cache.verify(host.registry.get('acme.fault'))
    path=host.registry.get('acme.fault').directory/'plugin.json'
    data=json.loads(path.read_text('utf-8'));data['version']='1.0.1';path.write_text(json.dumps(data),'utf-8')
    second=cache.verify(Registry(host.registry.root).get('acme.fault'))
    assert not second['cache_hit'] and second['release_digest']!=first['release_digest']


def test_dependency_bytes_and_new_import_bindings_invalidate_cache(tmp_path):
    from backend.plugin_host.registry import seal
    from backend.plugin_host.dependencies import host_dependencies
    host=fault_host(tmp_path,'import cablesim_sdk.fixture\n'+result(GOOD))
    sdk=tmp_path/'cablesim_sdk';sdk.mkdir()
    (sdk/'__init__.py').write_text('')
    dependency=sdk/'fixture.py';dependency.write_text('from cablesim_sdk import optional\nVALUE=1\n')
    package=host.registry.get('acme.fault').directory
    (package/'src/host-dependencies.json').write_text(json.dumps(host_dependencies(package)))
    manifest=json.loads((package/'plugin.json').read_text());manifest['files']=seal(package)
    (package/'plugin.json').write_text(json.dumps(manifest))
    plugin=Registry(host.registry.root).get('acme.fault');cache=SealCache();cache.verify(plugin)
    # A newly resolvable optional import must force a fresh closure check.
    (sdk/'optional.py').write_text('VALUE=3\n')
    with pytest.raises(PluginHostError):cache.verify(plugin)
    (sdk/'optional.py').unlink()
    before=dependency.stat();dependency.write_text('from cablesim_sdk import optional\nVALUE=2\n')
    os.utime(dependency,ns=(before.st_atime_ns,before.st_mtime_ns))
    with pytest.raises(PluginHostError):cache.verify(plugin)


def test_resident_iec_keeps_results_and_records_cache_hits(tmp_path):
    runner=ResidentRunner(tmp_path/'workers')
    executor=VerifiedExecutor(process_runner=runner,jobs_root=tmp_path)
    cases=[{'case_id':'a','input':deepcopy(SYNTHETIC_IEC)}]
    baseline=Executor(jobs_root=tmp_path).run('cablesim.iec60287','reference-rating',cases)
    try:
        first=executor.run('cablesim.iec60287','reference-rating',cases)
        bad=deepcopy(cases);bad[0]['input']['installation']['depth_m']=-.03
        assert executor.check('cablesim.iec60287','reference-rating',bad).cases[0].status=='failed'
        second=executor.run('cablesim.iec60287','reference-rating',cases)
        assert first.cases[0].results==second.cases[0].results==baseline.cases[0].results
        engineering=lambda run:{key:value for key,value in run.cases[0].artifacts.items() if key!='x-cablesim.headline-witness'}
        assert engineering(first)==engineering(second)==engineering(baseline)
        witnesses=[run.cases[0].artifacts['x-cablesim.headline-witness'] for run in (first,second,baseline)]
        assert witnesses[0]['quantities']==witnesses[1]['quantities']==witnesses[2]['quantities']
        for run,witness in zip((first,second,baseline),witnesses):
            assert witness['producer']['run_id']==run.run_id
        assert first.environment['resident_profiling']['worker_pid']==second.environment['resident_profiling']['worker_pid']
        receipt=second.environment['seal_verification']
        assert receipt['status']=='verified' and receipt['cache_hit'] and len(receipt['release_digest'])==64
        assert second.cases[0].evidence['seal_verification']==receipt
    finally:runner.close()


def test_preflight_batches_nine_uncached_factory_candidates(tmp_path,monkeypatch):
    from fastapi.testclient import TestClient
    from backend.main import create_app
    from backend.kernel.model_series import import_yjv22
    from backend.kernel.scenarios import METHOD_DEFAULTS
    with TestClient(create_app(tmp_path/'batch.sqlite')) as client:
        def api(path,method='GET',body=None):
            response=client.request(method,path,json=body)
            assert response.is_success,response.text
            return response.json()
        pin=next(m['method'] for m in api('/api/methods') if m['method']['plugin_id']=='cablesim.iec60287')
        series=import_yjv22(api,pin);chosen=series['candidates'][-1]
        w=api('/api/design/study-workspaces','POST',{'model_id':'candidate:'+chosen['id'],'content_sha256':chosen['digest'],
              'three_core_layout':'three_core_ducts_horizontal','target_current_a':400,
              'candidate_completion':series['candidate_completions'][chosen['id']]})
        calls=[];executor=client.app.state.research.executor;original=executor.run
        def recorded(plugin,capability,cases,**kwargs):
            calls.append((capability,len(cases),kwargs.get('phase','run')))
            return original(plugin,capability,cases,**kwargs)
        monkeypatch.setattr(executor,'run',recorded)
        s=api(f'/api/workspaces/{w["id"]}/studies','POST',{'title':'Batch completion','expected_revision':w['revision'],
            'method':{**pin,'capability':'steady-rating'},'input_source':'domain','parameters':METHOD_DEFAULTS['cablesim.iec60287'],
            'candidate_completions':series['candidate_completions'],
            'driver':{'kind':'selection','candidate_ids':[c['id'] for c in series['candidates']],'minimum':400,'rating_basis':'simultaneous'}})
        pre=api(f'/api/workspaces/{w["id"]}/studies/{s["id"]}/preflight?expected_revision={w["revision"]}&expected_study_revision={s["revision"]}')
        assert pre['ready'] and len(pre['cases'])==10
        assert [v for v in calls if v[0]=='model-completion']==[('model-completion',9,'run')]
        assert all(c['evidence']['seal_verification']['status']=='verified' for c in pre['cases'])


def test_explicit_db_path_overrides_inherited_environment_for_runtime_dirs(tmp_path, monkeypatch):
    from backend.main import create_app

    inherited_db = tmp_path / 'inherited-release/engineering.sqlite'
    inherited_datasets = tmp_path / 'inherited-datasets/datasets'
    inherited_data = tmp_path / 'inherited-data'
    monkeypatch.setenv('CABLESIM_DB', str(inherited_db))
    monkeypatch.setenv('CABLESIM_DATASETS_DIR', str(inherited_datasets))
    monkeypatch.setenv('CABLESIM_DATA_DIR', str(inherited_data))

    explicit_db = tmp_path / 'explicit-workspace/workspace.sqlite'
    app = create_app(explicit_db)
    research = app.state.research
    previews = app.state.previews
    expected_root = explicit_db.resolve().parent / 'runtime'
    try:
        assert research.runtime_root == expected_root
        assert research.executor.local.jobs_root == expected_root / 'study-jobs'
        assert (expected_root / 'study-jobs').is_dir()
        assert research.resident_runner.root == expected_root / 'study-workers'
        assert previews.jobs == expected_root / 'cad-jobs'
        assert previews.runner.root == expected_root / 'cad-workers'
        run = research.executor.run('cablesim.iec60287', 'reference-rating',
                                    [{'case_id': 'a', 'input': deepcopy(SYNTHETIC_IEC)}])
        assert run.cases[0].status == 'succeeded'
        assert (expected_root / 'study-workers').is_dir() and any((expected_root / 'study-workers').iterdir())
        assert not inherited_db.parent.exists()
        assert not inherited_datasets.parent.exists()
        assert not inherited_data.exists()
    finally:
        previews.close()
        research.close()
        app.state.workspace_store.close()


def test_memory_and_pathless_stores_use_private_runtime_root_deleted_on_close(tmp_path, monkeypatch):
    import tempfile
    from types import SimpleNamespace
    from backend.kernel.host_api import Previews
    from backend.kernel.research import Research
    from backend.sqlite_workspace import WorkspaceStore

    monkeypatch.setattr(tempfile, 'tempdir', str(tmp_path))
    monkeypatch.setenv('CABLESIM_DB', str(tmp_path / 'inherited/engineering.sqlite'))

    memory_store = WorkspaceStore(':memory:')
    first = Research(memory_store)
    previews = Previews(first)
    second = Research(SimpleNamespace())
    try:
        assert first.runtime_root.is_dir()
        assert first.runtime_root.parent == tmp_path
        assert first.runtime_root.name.startswith('cablesim-runtime-')
        assert second.runtime_root.is_dir()
        assert second.runtime_root.parent == tmp_path
        assert second.runtime_root.name.startswith('cablesim-runtime-')
        assert first.runtime_root != second.runtime_root
        assert first.executor.local.jobs_root == first.runtime_root / 'study-jobs'
        assert (first.runtime_root / 'study-jobs').is_dir()
        assert first.resident_runner.root == first.runtime_root / 'study-workers'
        assert previews.jobs == first.runtime_root / 'cad-jobs'
        assert previews.runner.root == first.runtime_root / 'cad-workers'
        assert not (tmp_path / 'inherited').exists()

        run = first.executor.run('cablesim.iec60287', 'reference-rating',
                                 [{'case_id': 'a', 'input': deepcopy(SYNTHETIC_IEC)}])
        assert run.cases[0].status == 'succeeded'
        assert (first.runtime_root / 'study-workers').is_dir()
        (previews.jobs / 'probe').mkdir(parents=True)

        first.close()
        previews.close()
        memory_store.close()
        assert not first.runtime_root.exists()
        assert second.runtime_root.is_dir()
    finally:
        previews.close()
        first.close()
        memory_store.close()
        second.close()
    assert not second.runtime_root.exists()
    second.close()


def test_study_workers_create_and_run_when_program_root_is_unwritable(tmp_path):
    from contextlib import contextmanager
    from pathlib import Path
    import subprocess
    import sys
    from textwrap import dedent
    from scripts import build_release

    @contextmanager
    def unwritable_tree(root: Path):
        if os.name == 'nt':
            subprocess.run(['icacls', str(root), '/inheritance:r', '/grant:r', '*S-1-1-0:(OI)(CI)(RX)'],
                           check=True, capture_output=True)
            try:
                yield
            finally:
                subprocess.run(['icacls', str(root), '/reset', '/T', '/Q'], check=True, capture_output=True)
        else:
            modes = []
            for item in sorted([root, *root.rglob('*')], key=lambda p: len(p.parts), reverse=True):
                modes.append((item, item.stat().st_mode))
                item.chmod(0o555 if item.is_dir() else 0o444)
            try:
                yield
            finally:
                for item, mode in reversed(modes):
                    item.chmod(mode)

    source = Path(__file__).resolve().parents[1]
    bundle = tmp_path / 'program'
    data_dir = tmp_path / 'data'
    temp_dir = tmp_path / 'temp'
    other_dir = tmp_path / 'other'
    for directory in (bundle, data_dir, temp_dir, other_dir):
        directory.mkdir()
    build_release.copy_sources(source, bundle)

    probe = dedent("""
        import json
        from pathlib import Path
        import sys

        bundle = Path(sys.argv[1]).resolve()
        expected_base = Path(sys.argv[2]).resolve()
        synthetic_iec = json.loads(sys.argv[3])
        mode = sys.argv[4]
        sys.path.insert(0, str(bundle))

        try:
            (bundle / '.tmp').mkdir()
        except PermissionError:
            pass
        else:
            raise AssertionError('Program root remained writable inside worker probe')

        import backend.kernel.research as research_module
        assert Path(research_module.__file__).resolve().parents[2] == bundle

        if mode == 'env':
            from backend.main import create_app
            app = create_app()
            research = app.state.research
            previews = app.state.previews
            expected_runtime = expected_base / 'runtime'
            assert research.runtime_root == expected_runtime
            assert previews.jobs == expected_runtime / 'cad-jobs'
            assert previews.runner.root == expected_runtime / 'cad-workers'
            close_extra = lambda: (previews.close(), app.state.workspace_store.close())
        else:
            from backend.sqlite_workspace import WorkspaceStore
            store = WorkspaceStore(':memory:')
            research = research_module.Research(store)
            expected_runtime = research.runtime_root.resolve()
            assert expected_runtime.parent == expected_base
            assert expected_runtime.name.startswith('cablesim-runtime-')
            close_extra = store.close

        expected_jobs = expected_runtime / 'study-jobs'
        expected_workers = expected_runtime / 'study-workers'
        try:
            assert research.executor.local.jobs_root.resolve() == expected_jobs
            assert expected_jobs.is_dir()
            assert research.resident_runner.root.resolve() == expected_workers
            run = research.executor.run('cablesim.iec60287', 'reference-rating',
                                        [{'case_id': 'a', 'input': synthetic_iec}])
            assert run.cases[0].status == 'succeeded'
            assert run.environment['resident_profiling']['resident'] is True
            assert expected_workers.is_dir() and any(expected_workers.iterdir())
            assert not any(expected_jobs.iterdir())
            assert not (bundle / '.tmp').exists()
        finally:
            research.close()
            close_extra()
        if mode == 'env':
            assert not any(expected_workers.iterdir())
            assert not any(expected_jobs.iterdir())
        else:
            assert not research.runtime_root.exists()
    """)

    base_env = {key: os.environ[key] for key in ('PATH', 'SYSTEMROOT', 'WINDIR') if key in os.environ}
    base_env.update(TMP=str(temp_dir), TEMP=str(temp_dir), TMPDIR=str(temp_dir),
                    PYTHONUTF8='1', PYTHONDONTWRITEBYTECODE='1')

    with unwritable_tree(bundle):
        if hasattr(os, 'geteuid') and os.geteuid() == 0:
            pytest.skip('root bypasses POSIX mode 0555 directory write checks')
        with pytest.raises(PermissionError):
            (bundle / '.tmp').mkdir()

        env_with_db = {**base_env, 'CABLESIM_DB': str(data_dir / 'engineering.sqlite')}
        first = subprocess.run(
            [sys.executable, '-I', '-B', '-c', probe, str(bundle), str(data_dir),
             json.dumps(SYNTHETIC_IEC), 'env'],
            cwd=other_dir, env=env_with_db, capture_output=True, text=True, encoding='utf-8', timeout=60,
        )
        assert first.returncode == 0, first.stdout + first.stderr

        second = subprocess.run(
            [sys.executable, '-I', '-B', '-c', probe, str(bundle), str(temp_dir),
             json.dumps(SYNTHETIC_IEC), 'memory'],
            cwd=other_dir, env=base_env, capture_output=True, text=True, encoding='utf-8', timeout=60,
        )
        assert second.returncode == 0, second.stdout + second.stderr


@pytest.mark.parametrize('use_explicit_db', [False, True])
def test_real_study_run_places_job_dirs_under_runtime_study_jobs(tmp_path, monkeypatch, use_explicit_db):
    from pathlib import Path
    import tempfile
    from uuid import uuid4
    from fastapi.testclient import TestClient
    from backend.domain.migration import convert
    from backend.kernel.candidates import apply
    from backend.kernel.scenarios import METHOD_DEFAULTS, system_models
    from backend.main import create_app
    from backend.schemas import Scenario

    system_temp = tmp_path / 'system-temp'
    system_temp.mkdir()
    monkeypatch.setattr(tempfile, 'tempdir', str(system_temp))

    inherited_db = tmp_path / 'inherited-release/engineering.sqlite'
    inherited_data = tmp_path / 'inherited-data'
    monkeypatch.setenv('CABLESIM_DB', str(inherited_db))
    monkeypatch.setenv('CABLESIM_DATASETS_DIR', str(tmp_path / 'datasets'))
    monkeypatch.setenv('CABLESIM_DATA_DIR', str(inherited_data))

    explicit_db = tmp_path / 'explicit-workspace/workspace.sqlite'
    app = create_app(explicit_db) if use_explicit_db else create_app()
    target_db = explicit_db if use_explicit_db else inherited_db
    expected_root = target_db.resolve().parent / 'runtime'
    expected_jobs = expected_root / 'study-jobs'

    observed_jobs = []
    local_executor = app.state.research.executor.local
    original_runner = local_executor.process_runner

    def observe_runner(arguments, *, cwd, **kwargs):
        job = Path(cwd).resolve()
        assert job.is_dir()
        assert (job / 'input/request.json').is_file()
        observed_jobs.append(job)
        return original_runner(arguments, cwd=cwd, **kwargs)

    monkeypatch.setattr(local_executor, 'process_runner', observe_runner)

    raw = Scenario().model_dump(mode='json')
    raw['cable']['r20_ohm_km'] = .0754
    converted = convert(raw)
    model = system_models()[0]
    model_payload = {
        **model['payload'],
        'name': model['name'],
        'version': model['version'],
        'sources': {'/cable_type': {'kind': 'demo', 'reference': model['source'], 'reviewed': False}},
    }
    document = apply(converted['document'], {
        'id': model['id'],
        'state': 'demo',
        'digest': model['content_sha256'],
        'payload': model_payload,
    })
    document['circuits'][0]['bonding']['kind'] = 'both_ends'

    with TestClient(app) as client:
        assert app.state.research.runtime_root == expected_root
        assert local_executor.jobs_root == expected_jobs
        assert expected_jobs.is_dir()

        workspace = client.post('/api/workspaces', json={})
        assert workspace.status_code == 201, workspace.text
        w = workspace.json()

        pin = next(m['method'] for m in client.get('/api/methods').json() if m['method']['plugin_id'] == 'cablesim.iec60287')
        study = client.post(f'/api/workspaces/{w["id"]}/studies', json={
            'expected_revision': w['revision'],
            'title': 'Study jobs root check',
            'method': {**pin, 'capability': 'steady-rating'},
            'input_source': 'study',
            'method_input': document,
            'parameters': deepcopy(METHOD_DEFAULTS['cablesim.iec60287']),
        })
        assert study.status_code == 201, study.text
        s = study.json()

        run = client.post(f'/api/workspaces/{w["id"]}/studies/{s["id"]}/runs', json={
            'request_id': str(uuid4()),
            'expected_revision': w['revision'],
            'expected_study_revision': s['revision'],
            'scope_acknowledged': True,
            'lock_digest': s['lock']['digest'],
        })
        assert run.status_code == 200, run.text
        body = run.json()
        assert body['status'] == 'succeeded'
        assert body['integrity'] == 'verified'

    assert len(observed_jobs) >= 2
    assert all(job.name.startswith('csp-job-') and job.parent == expected_jobs for job in observed_jobs)
    assert not list(expected_jobs.iterdir())
    assert not list(system_temp.iterdir())
    if use_explicit_db:
        assert not inherited_db.parent.exists()
        assert not inherited_data.exists()


def test_leading_space_relative_db_path_and_exact_uri_matching(tmp_path, monkeypatch):
    from pathlib import Path
    import tempfile
    from types import SimpleNamespace
    from backend.kernel.research import Research
    from backend.main import create_app

    monkeypatch.chdir(tmp_path)
    system_temp = tmp_path / 'system-temp'
    system_temp.mkdir()
    monkeypatch.setattr(tempfile, 'tempdir', str(system_temp))
    monkeypatch.setenv('CABLESIM_DB', str(tmp_path / 'inherited/engineering.sqlite'))

    app = create_app(' workspace/project.sqlite')
    research = app.state.research
    previews = app.state.previews
    expected_root = (tmp_path / ' workspace/runtime').resolve()
    observed_jobs = []
    local_executor = research.executor.local
    original_runner = local_executor.process_runner

    def observe_runner(arguments, *, cwd, **kwargs):
        observed_jobs.append(Path(cwd).resolve())
        return original_runner(arguments, cwd=cwd, **kwargs)

    monkeypatch.setattr(local_executor, 'process_runner', observe_runner)
    try:
        assert expected_root.parent.name == ' workspace'
        assert research._owns_runtime_root is False
        assert research.runtime_root == expected_root
        assert local_executor.jobs_root == expected_root / 'study-jobs'
        assert (expected_root / 'study-jobs').is_dir()
        assert research.resident_runner.root == expected_root / 'study-workers'
        assert previews.jobs == expected_root / 'cad-jobs'
        assert previews.runner.root == expected_root / 'cad-workers'
        assert not (tmp_path / 'workspace').exists()
        assert not (tmp_path / 'inherited').exists()

        run = research.executor.run('cablesim.iec60287', 'reference-rating',
                                    [{'case_id': 'a', 'input': deepcopy(SYNTHETIC_IEC)}])
        assert run.cases[0].status == 'succeeded'
        assert observed_jobs and all(job.parent == expected_root / 'study-jobs' for job in observed_jobs)
        assert not list(system_temp.iterdir())
    finally:
        previews.close()
        research.close()
        app.state.workspace_store.close()
    assert expected_root.is_dir()
    assert not (tmp_path / 'workspace').exists()

    uri_research = Research(SimpleNamespace(path='file:memdb1?mode=memory&cache=shared'))
    try:
        assert uri_research._owns_runtime_root is True
        assert uri_research.runtime_root.parent == system_temp
        assert uri_research.runtime_root.name.startswith('cablesim-runtime-')
    finally:
        uri_research.close()
    assert not uri_research.runtime_root.exists()
