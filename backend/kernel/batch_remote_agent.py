"""Small standard-library Slurm endpoint, installed through the administrator SSH profile."""
import argparse
from contextlib import contextmanager
from datetime import datetime,timezone
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import tarfile
from uuid import UUID,uuid4


def now():return datetime.now(timezone.utc).isoformat()
def read(path):return json.loads(Path(path).read_text('utf-8'))
def atomic(path,value):
    path=Path(path);path.parent.mkdir(parents=True,exist_ok=True)
    temporary=path.with_name(path.name+'.'+uuid4().hex+'.part')
    with temporary.open('w',encoding='utf-8') as stream:
        json.dump(value,stream,ensure_ascii=False,sort_keys=True,allow_nan=False);stream.flush();os.fsync(stream.fileno())
    os.replace(temporary,path)


@contextmanager
def lock(path):
    path.parent.mkdir(parents=True,exist_ok=True)
    with path.open('a+b') as stream:
        fcntl.flock(stream,fcntl.LOCK_EX)
        yield


def command(arguments):
    result=subprocess.run(arguments,capture_output=True,text=True,timeout=45,env={**os.environ,'TZ':'UTC'})
    if result.returncode:raise RuntimeError(result.stderr[-3000:] or result.stdout[-3000:])
    return result.stdout


def validate_root(value):
    path=Path(value).resolve()
    # The installed agent is <workdir>/bin/cablesim-remote.py. Frozen copies
    # run under <workdir>/jobs/<uuid>/submissions/<token>/agent.py.
    agent=Path(__file__).resolve()
    jobs=agent.parents[3] if agent.parent.parent.name=='submissions' else agent.parents[1]/'jobs'
    if path.parent!=jobs or str(UUID(path.name))!=path.name:
        raise ValueError('Batch directory must be a UUID under the configured workspace jobs directory')
    return path


def unpack(root,archive_path,expected):
    archive_path=Path(archive_path)
    if sha256(archive_path.read_bytes()).hexdigest()!=expected:raise ValueError('ARCHIVE_DIGEST_MISMATCH')
    with lock(root/'stage.lock'):
        marker=root/'staged.json'
        if marker.exists():
            value=read(marker)
            if value['archive_sha256']!=expected:raise ValueError('Immutable staged batch has different source')
            return value
        with tarfile.open(archive_path,'r:gz') as archive:
            members=archive.getmembers()
            for item in members:
                p=Path(item.name)
                allowed=(item.name in ('plan.json','integrity.json') or
                    item.name.startswith(('runtime/backend/','runtime/cablesim_sdk/','runtime/plugins/','runtime/plugin-tests/','runtime/tests/','inputs/')) or
                    item.name in ('runtime/runtime-manifest.json','runtime/pytest.ini','runtime/scripts/evaluate_datasheets.py'))
                if not allowed or p.is_absolute() or '..' in p.parts or not item.isfile() or item.size>100*1024*1024:
                    raise ValueError('UNSAFE_ARCHIVE_MEMBER: '+item.name)
            for item in members:
                destination=root/item.name;destination.parent.mkdir(parents=True,exist_ok=True)
                with archive.extractfile(item) as source,destination.open('wb') as target:
                    import shutil
                    shutil.copyfileobj(source,target)
        value={'archive_sha256':expected,'staged_at':now()};atomic(marker,value);return value


class PreSubmitValidationError(ValueError):
    """Raised strictly before writing remote submission intent or invoking sbatch."""


def discover_job(name,created):
    # Query both live and historical allocation records after an interrupted SSH reply.
    live=command(['squeue','--noheader','--name',name,'--format','%F'])
    ids={line.strip() for line in live.splitlines() if line.strip().isdigit()}
    history=command(['sacct','-X','-n','-P','--starttime',created[:19],
                     '--name',name,'--format','JobID,JobName%80'])
    for line in history.splitlines():
        fields=line.split('|')
        if len(fields)>=2 and fields[1]==name:
            match=re.match(r'^(\d+)',fields[0])
            if match:ids.add(match.group(1))
    if len(ids)>1:raise RuntimeError('SUBMISSION_AMBIGUOUS: multiple allocation IDs for one submission token')
    return next(iter(ids),None)


def reconcile_receipt(record, saved, token):
    if saved.get('token', token) != token:
        raise ValueError('SUBMISSION_TOKEN_CONFLICT')
    if saved.get('job_id'):
        return {**saved, 'outcome': 'accepted'}
    if saved['state'] == 'rejected' and saved.get('rejection_confirmed'):
        return {**saved, 'outcome': 'not_submitted'}
    try:
        found = discover_job('csp-' + UUID(token).hex[:24], saved['created'])
    except (RuntimeError, subprocess.SubprocessError, OSError):
        found = None
    if not found:
        return {**saved, 'state': 'submission_unknown', 'outcome': 'reconcile_required',
                'reconciliation_checked': True, 'message': 'Slurm has not confirmed an allocation.'}
    saved = {**saved, 'state': 'submitted', 'outcome': 'accepted', 'job_id': found}
    saved.pop('message', None)
    atomic(record, saved)
    return saved


def sbatch_rejected(result):
    if result.returncode != 1:
        return False
    # A transport error can use the same prefix as a controller rejection.
    rejections = (
        'Invalid account or account/partition combination specified',
        'Invalid partition name specified',
        'Requested node configuration is not available',
        'Job violates accounting/QOS policy',
        'Invalid job array specification',
        'Invalid generic resource (gres) specification',
        'Invalid time limit',
        'Access/permission denied',
    )
    return any(
        line.startswith('sbatch: error: Batch job submission failed: ' + reason)
        for reason in rejections for line in result.stderr.splitlines()
    )


def submit(root,request_path):
    request=read(request_path);token=str(UUID(request['token']))
    folder=root/'submissions'/token;folder.mkdir(parents=True,exist_ok=True)
    name='csp-'+UUID(token).hex[:24]
    with lock(folder/'submit.lock'):
        record=folder/'submission.json'
        if record.exists():
            saved=read(record)
            if saved['request']!=request:raise RuntimeError('SUBMISSION_TOKEN_CONFLICT')
            return reconcile_receipt(record,saved,token)
        plan=read(root/'plan.json');indices=request['indices'];resources=plan['execution']
        if not indices or len(indices)!=len(set(indices)) or any(type(i)is not int or not 0<=i<len(plan['samples']) for i in indices):
            raise PreSubmitValidationError('Invalid array indices')
        groups=request.get('task_groups',[[i] for i in indices])
        if not groups or any(not group for group in groups) or sorted(i for group in groups for i in group)!=sorted(indices):
            raise PreSubmitValidationError('Invalid task-group partition')
        workers=resources.get('slurm_cpus_per_task',1)
        if type(workers) is not int or not 1<=workers<=32:raise PreSubmitValidationError('Invalid task CPU allocation')
        task_wall=-(-max(map(len,groups))//workers)*resources['slurm_wall_seconds']
        accounting_cpus=max(workers,-(-resources['slurm_memory_mb']//6500))
        if len(groups)*task_wall*accounting_cpus>2000*3600:raise PreSubmitValidationError('SINGLE_BUDGET_EXCEEDED')
        profile=request['profile'];python=profile['python']
        # A FEM-only capability does not need GetDP or Elmer. Validate optional
        # administrator paths when supplied; the actual plugin checks its tools.
        for key in ('python',*[key for key in ('getdp','elmer','control_python') if key in profile]):
            if not re.fullmatch(r'/[A-Za-z0-9_./-]+',profile[key]) or '..' in Path(profile[key]).parts:
                raise PreSubmitValidationError('Invalid administrator executable path')
        build=profile.get('elmer_build')
        if build is not None:
            if not isinstance(build,dict) or not isinstance(build.get('files'),dict) or not re.fullmatch(r'[0-9a-f]{64}',str(build.get('source_archive_sha256',''))):
                raise PreSubmitValidationError('Invalid Elmer build provenance')
            for build_filename,build_checksum in build['files'].items():
                if not isinstance(build_filename,str) or build_filename.startswith('/') or '..' in Path(build_filename).parts or not re.fullmatch(r'[0-9a-f]{64}',str(build_checksum)):
                    raise PreSubmitValidationError('Invalid Elmer build file provenance')
        modules=profile.get('modules',[])
        if any(not re.fullmatch(r'[A-Za-z0-9_.+/-]+',m) for m in modules):raise PreSubmitValidationError('Invalid module')
        if not re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}',profile['partition']):raise PreSubmitValidationError('Invalid partition')
        gres=profile.get('gres')
        if gres is not None and (not isinstance(gres,str) or not re.fullmatch(r'[A-Za-z0-9_.:,-]{1,64}',gres)):
            raise PreSubmitValidationError('Invalid GRES specification')
        if profile.get('comsol') and profile['comsol']!='/data/app/comsol/62/multiphysics/bin/comsol':raise PreSubmitValidationError('Invalid COMSOL installation')
        config={k:profile[k] for k in ('getdp','elmer','elmer_build','comsol','library_paths') if k in profile}
        config['comsol_lock']=str(Path.home()/'cablesim/comsol.lock')
        atomic(root/'runtime/.data/cablesim-solvers.json',config)
        atomic(folder/'indices.json',indices)
        atomic(folder/'groups.json',groups)
        agent_bytes=Path(__file__).read_bytes()
        (folder/'agent.py').write_bytes(agent_bytes)
        script='#!/bin/bash\nset -euo pipefail\n'
        if modules:script+='module load '+' '.join(shlex.quote(m) for m in modules)+'\n'
        script+='export OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1\n'
        arguments=[profile.get('control_python',python),'-I',str(folder/'agent.py'),'run-group',str(root),token]
        script+='exec '+' '.join(shlex.quote(a) for a in arguments)+'\n'
        (folder/'worker.sh').write_text(script,encoding='utf-8')
        saved={'token':token,'state':'submitting','created':now(),'request':request,'job_id':None,'job_name':name,
               'agent_sha256':sha256(agent_bytes).hexdigest(),'task_count':len(groups),'task_wall_seconds':task_wall,
               'budget_core_hours':len(groups)*task_wall*accounting_cpus/3600}
        atomic(record,saved)
        h,rest=divmod(task_wall,3600);m,s=divmod(rest,60)
        args=['sbatch','--parsable','--job-name',name,'--comment',token,'--partition',profile['partition'],
              *(['--gres',gres] if gres else []),
              '--nodes','1','--ntasks','1','--cpus-per-task',str(workers),'--no-requeue',
              '--mem',str(resources['slurm_memory_mb'])+'M','--time',f'{h:02d}:{m:02d}:{s:02d}',
              '--array',f'0-{len(groups)-1}%{min(len(groups),resources["slurm_parallelism"])}',
              '--output',str(folder/'slurm-%A_%a.log'),str(folder/'worker.sh')]
        try:
            result=subprocess.run(args,capture_output=True,text=True,timeout=45)
        except FileNotFoundError as exc:
            saved.update(state='rejected',outcome='not_submitted',rejection_confirmed=True,message=str(exc))
            atomic(record,saved)
            return saved
        except (subprocess.TimeoutExpired,OSError) as exc:
            saved.update(state='submission_unknown',outcome='reconcile_required',
                         message='SUBMISSION_UNKNOWN: sbatch execution outcome uncertain: '+str(exc))
            try:atomic(record,saved)
            except OSError:pass
            return saved
        if sbatch_rejected(result):
            saved.update(state='rejected',outcome='not_submitted',rejection_confirmed=True,message=result.stderr[-3000:])
            atomic(record,saved)
            return saved
        job=result.stdout.strip().split(';')[0]
        if result.returncode or not job.isdigit():
            saved.update(state='submission_unknown',outcome='reconcile_required',
                         message='SUBMISSION_UNKNOWN: sbatch did not confirm an allocation')
            try:atomic(record,saved)
            except OSError:pass
            return saved
        saved.update(state='submitted',outcome='accepted',job_id=job)
        try:atomic(record,saved)
        except OSError as exc:saved['persistence_warning']=str(exc)
        return saved


def cancel(root,token):
    """A signal request is not a terminal state; accounting remains authoritative."""
    token=str(UUID(token));folder=root/'submissions'/token
    with lock(folder/'submit.lock'):
        saved=read(folder/'submission.json')
        if saved.get('token')!=token:raise ValueError('CANCEL_IDENTITY_MISMATCH')
        job=saved.get('job_id')
        if not job or not re.fullmatch(r'[0-9]+',job):raise ValueError('CANCEL_ALLOCATION_UNKNOWN')
        observed=accounting(root,token)
        if observed.get('terminal'):return observed
        if (folder/'cancellation.json').is_file():
            receipt=read(folder/'cancellation.json')
            if receipt.get('token')!=token or receipt.get('job_id')!=job:raise ValueError('CANCEL_IDENTITY_MISMATCH')
            return receipt
        command(['scancel',job])
        receipt={'state':'cancel_requested','job_id':job,'token':token,'requested':now()}
        atomic(folder/'cancellation.json',receipt)
        return receipt


def accounting(root,token):
    token = str(UUID(token))
    folder = root / 'submissions' / token
    record = folder / 'submission.json'
    saved = read(record) if record.is_file() else {}
    if not saved.get('job_id'):
        with lock(folder / 'submit.lock'):
            if not record.is_file():
                return {'token': token, 'state': 'submission_unknown', 'outcome': 'reconcile_required',
                        'reconciliation_checked': True, 'message': 'Remote submission receipt is unavailable.'}
            saved = reconcile_receipt(record, read(record), token)
    if saved.get('token', token) != token:
        raise ValueError('SUBMISSION_TOKEN_CONFLICT')
    if not saved.get('job_id'):
        return saved
    return account_allocation(root, token, saved)


def account_allocation(root,token,saved):
    job=saved['job_id']
    fields=['JobID','State','AllocCPUS','ElapsedRaw','CPUTimeRAW','MaxRSS','NodeList','ExitCode','Start','End']
    try:
        raw=command(['sacct','--array','-n','-P','-j',job,'--format',','.join(fields)])
    except (RuntimeError,subprocess.SubprocessError,OSError):
        return {**saved, 'outcome': 'accepted', 'terminal': False, 'accounting_available': False}
    records=[]
    for line in raw.splitlines():
        values=line.split('|')
        if len(values)>=8:records.append(dict(zip(fields,values)))
    # Charge once per array allocation. Some cluster accounting parents retain
    # zero time/"None assigned" after real completed batch/extern steps. In that
    # case retain the raw rows and use the maximum step CPUTime, never their sum.
    allocations=[r for r in records if re.fullmatch(re.escape(job)+r'_\d+',r['JobID'])]
    terminal_states={'COMPLETED','FAILED','CANCELLED','TIMEOUT','OUT_OF_MEMORY','NODE_FAIL','PREEMPTED','BOOT_FAIL','DEADLINE'}
    expected=saved.get('task_count',len(saved['request']['indices']))
    terminal=len(allocations)==expected and all(r['State'].split()[0].rstrip('+') in terminal_states for r in allocations)
    actual=0;reconciliations=[]
    for allocation in allocations:
        seconds=int(allocation['CPUTimeRAW'] or 0)
        steps=[r for r in records if r['JobID'].startswith(allocation['JobID']+'.')]
        observed=max((int(r['CPUTimeRAW'] or 0) for r in steps),default=0)
        if seconds==0 and observed>0:
            reconciliations.append({'job_id':allocation['JobID'],'allocation_cpu_seconds':seconds,
                'observed_step_maximum_cpu_seconds':observed,'source':'maximum step CPUTimeRAW; overlapping steps are not summed'})
            seconds=observed
        actual+=seconds
    value={**saved,'accounting':records,'actual_cpu_seconds':actual,'accounting_reconciliations':reconciliations,
           'terminal':terminal,'accounted_samples':len(allocations),'updated':now()}
    starts=[r['Start']+'Z' for r in allocations if re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d',r.get('Start',''))]
    ends=[r['End']+'Z' for r in allocations if re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d',r.get('End',''))]
    value.update(started=min(starts) if starts else None,finished=max(ends) if terminal and ends else None)
    value.update(queue_position=None,queue_position_basis='not_pending')
    if not terminal and (not allocations or any(r['State'].split()[0]=='PENDING' for r in allocations)):
        try:
            queue=command(['squeue','--noheader','--partition',saved['request'].get('profile',{}).get('partition','dg83'),'--states','PENDING','--sort=-p,i','--format=%F'])
            ordered=list(dict.fromkeys(queue.split()))
            value['queue_position']=ordered.index(job)+1 if job in ordered else None
            value['queue_position_basis']='partition_priority_order' if job in ordered else 'not_observed'
        except (RuntimeError,subprocess.SubprocessError,OSError):
            value['queue_position_basis']='scheduler_unavailable'
    atomic(root/'submissions'/token/'accounting.json',value)
    return value


def run_group(root,token):
    import signal
    from concurrent.futures import ThreadPoolExecutor
    folder=root/'submissions'/str(UUID(token));saved=read(folder/'submission.json')
    group=read(folder/'groups.json')[int(os.environ['SLURM_ARRAY_TASK_ID'])]
    plan=read(root/'plan.json');failures=[]
    def run_one(index):
        errors=[]
        if plan.get('schema_version')=='cablesim.native-test-plan/1':
            arguments=[saved['request']['profile']['python'],'-I',str(root/'runtime/backend/kernel/hpc_test_worker.py'),str(root)]
        elif plan.get('schema_version')=='cablesim.remote-run-plan/1':
            arguments=[saved['request']['profile']['python'],'-I',str(root/'runtime/backend/kernel/hpc_run_worker.py'),str(root)]
            if plan.get('case_array'):arguments.extend(['--index',str(index)])
        else:
            arguments=[saved['request']['profile']['python'],'-I',str(root/'runtime/backend/kernel/batch_worker.py'),
                       str(root),'--backend','slurm','--index',str(index)]
        if saved['request'].get('retry'):arguments.append('--retry')
        with subprocess.Popen(arguments,stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True) as process:
            try:
                out,error=process.communicate(timeout=plan['execution']['sample_timeout_s']+90)
                if process.returncode:errors.append({'index':index,'code':'WORKER_CRASHED','message':error.decode('utf-8','replace')[-4000:]})
            except subprocess.TimeoutExpired:
                import psutil
                parent=psutil.Process(process.pid);children=parent.children(recursive=True)
                for child in reversed(children):
                    try:child.kill()
                    except psutil.NoSuchProcess:pass
                try:os.killpg(process.pid,signal.SIGKILL)
                except ProcessLookupError:pass
                process.communicate()
                errors.append({'index':index,'code':'WORKER_TIMEOUT','message':'Sample worker exceeded its saved timeout; no result synthesized.'})
        return errors
    workers=plan['execution'].get('slurm_cpus_per_task',1)
    if plan.get('schema_version') in ('cablesim.native-test-plan/1','cablesim.remote-run-plan/1'):workers=1
    if type(workers) is not int or not 1<=workers<=32:raise ValueError('Invalid task worker count')
    allocated=int(os.environ.get('SLURM_CPUS_PER_TASK',str(workers)))
    if workers>allocated:raise ValueError('Saved workers exceed the actual Slurm CPU allocation')
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for errors in pool.map(run_one,group):failures.extend(errors)
    result={'indices':group,'failures':failures,'job_id':os.environ.get('SLURM_JOB_ID'),'updated':now()}
    atomic(folder/('group-'+os.environ['SLURM_ARRAY_TASK_ID']+'.json'),result)
    return result


def _collect_scoped_paths(root,token):
    sub_token=str(UUID(token))
    sub_dir=root/'submissions'/sub_token
    if not (sub_dir/'submission.json').is_file():
        raise ValueError('Authorized submission record missing: '+sub_token)
    saved=read(sub_dir/'submission.json')
    if saved.get('token') and str(UUID(str(saved['token'])))!=sub_token:
        raise ValueError('Submission token mismatch')
    plan=read(root/'plan.json')
    samples=plan.get('samples') or []
    indices=(saved.get('request') or {}).get('indices') or []
    if not indices or any(type(i) is not int or not 0<=i<len(samples) for i in indices):
        raise ValueError('Invalid authorized submission indices')
    selected=[]
    for path in sorted(sub_dir.rglob('*')):
        selected.append(path)
    schema=plan.get('schema_version')
    if schema=='cablesim.dataset-plan/1':
        case_ids={str(samples[i]['case_id']) for i in indices}
        referenced_raw=set()
        for cid in sorted(case_ids):
            sample_row=root/'samples'/(cid+'.json')
            if sample_row.is_file():
                selected.append(sample_row)
                raw_rel=read(sample_row).get('raw_result')
                if isinstance(raw_rel,str) and raw_rel.startswith('raw/'):
                    candidate=(root/raw_rel).resolve()
                    if candidate.is_file() and candidate.is_relative_to((root/'raw').resolve()):
                        referenced_raw.add(candidate)
            err_file=root/'worker-errors'/(cid+'.json')
            if err_file.is_file():selected.append(err_file)
            attempts_dir=root/'attempts'/cid
            if attempts_dir.is_dir():selected.extend(sorted(attempts_dir.rglob('*')))
        raw_dir=root/'raw'
        if raw_dir.is_dir():
            patterns=[re.compile('^'+re.escape(cid)+r'-attempt-\d+\.json\.gz$') for cid in sorted(case_ids)]
            for path in sorted(raw_dir.iterdir()):
                if path.is_file() and (path.resolve() in referenced_raw or any(p.fullmatch(path.name) for p in patterns)):
                    selected.append(path)
    elif schema=='cablesim.remote-run-plan/1' and plan.get('case_array'):
        case_ids={str(samples[i]['case_id']) for i in indices}
        for cid in sorted(case_ids):
            case_raw=root/'raw'/cid
            if case_raw.is_dir():selected.extend(sorted(case_raw.rglob('*')))
            err_file=root/'worker-errors'/(cid+'.json')
            if err_file.is_file():selected.append(err_file)
    else:
        raw_dir=root/'raw'
        if raw_dir.is_dir():
            selected.extend(p for p in sorted(raw_dir.iterdir()) if p.is_file())
    return selected


def collect(root,destination,token=None):
    # Numeric result payloads are already gzip-compressed. Fast outer
    # compression avoids spending collection time recompressing those bytes.
    if token is not None:
        candidates=_collect_scoped_paths(root,token)
    else:
        candidates=[path for name in ('samples','raw','attempts','submissions','worker-errors')
                    for path in sorted((root/name).rglob('*'))]
    seen=set()
    with tarfile.open(destination,'w:gz',compresslevel=1) as archive:
        for path in candidates:
            if path.is_file() and path.suffix not in ('.lock','.part') and '__pycache__' not in path.parts:
                arcname=path.relative_to(root).as_posix()
                if arcname not in seen:
                    seen.add(arcname)
                    archive.add(path,arcname=arcname,recursive=False)
    path=Path(destination)
    return {'path':str(path),'sha256':sha256(path.read_bytes()).hexdigest(),'size_bytes':path.stat().st_size}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['stage','submit','accounting','collect','run-group','cancel'])
    parser.add_argument('root');parser.add_argument('value');parser.add_argument('--sha256');parser.add_argument('--token')
    args=parser.parse_args();root=validate_root(args.root);root.mkdir(parents=True,exist_ok=True)
    try:
        if args.action=='stage':result=unpack(root,args.value,args.sha256)
        elif args.action=='submit':result=submit(root,args.value)
        elif args.action=='accounting':result=accounting(root,args.value)
        elif args.action=='cancel':result=cancel(root,args.value)
        elif args.action=='run-group':result=run_group(root,args.value)
        else:result=collect(root,args.value,args.token)
        print(json.dumps({'ok':True,'result':result},ensure_ascii=False))
        if args.action=='run-group' and result.get('failures'):raise SystemExit(1)
    except Exception as exc:
        print(json.dumps({'ok':False,'code':type(exc).__name__,'message':str(exc)},ensure_ascii=False));raise SystemExit(1)


if __name__=='__main__':main()
