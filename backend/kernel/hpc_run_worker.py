"""Execute one frozen method request in Slurm and retain its complete RunResult."""
from dataclasses import asdict
import gzip
from hashlib import sha256
import os
from pathlib import Path
import re
import shutil
import sys
from threading import Event
import time

ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT))
from backend.kernel.batch_files import atomic,digest,encoded,read
from backend.plugin_host import Executor
from backend.plugin_host.manifest import Manifest
from backend.plugin_host.registry import Registry
from backend.plugin_host.process import run_process

CASE_ID_RE=re.compile(r'^[A-Za-z0-9_-]{1,80}$')


def _validate_cases_and_paths(directory:Path,plan:dict,index:int|None):
    cases=plan.get('cases')
    if not isinstance(cases,list) or not 1<=len(cases)<=100 or any(not isinstance(c,dict) for c in cases):
        raise RuntimeError('Frozen research plan cases invalid')
    case_ids=[c.get('case_id') for c in cases]
    if any(not isinstance(cid,str) or not CASE_ID_RE.fullmatch(cid) for cid in case_ids) or len(set(case_ids))!=len(case_ids):
        raise RuntimeError('Frozen research plan case_id invalid or duplicate')
    raw_base=(directory/'raw').resolve()
    scratch_base=(directory/'scratch').resolve()
    if raw_base.parent!=directory or scratch_base.parent!=directory:
        raise RuntimeError('Worker base directories escaped job directory')
    if plan.get('case_array'):
        samples=plan.get('samples')
        if not isinstance(samples,list) or [s.get('case_id') if isinstance(s,dict) else None for s in samples]!=case_ids:
            raise RuntimeError('Frozen array samples do not match cases')
        if index is None or not 0<=index<len(cases):
            raise RuntimeError('Array case index missing or invalid')
        selected=[cases[index]]
        suffix=selected[0]['case_id']
        output=(raw_base/suffix).resolve()
        jobs=(scratch_base/suffix).resolve()
        if output.parent!=raw_base or not output.is_relative_to(raw_base) or jobs.parent!=scratch_base or not jobs.is_relative_to(scratch_base):
            raise RuntimeError('Worker case output path escaped job directory')
    else:
        selected=cases
        output=raw_base
        jobs=scratch_base
    return selected,output,jobs


def main():
    if not os.environ.get('SLURM_JOB_ID'):
        raise RuntimeError('研究求解必须在 Slurm 计算节点执行。')
    directory=Path(sys.argv[1]).resolve();runtime=directory/'runtime'
    plan=read(directory/'plan.json');manifest=read(runtime/'runtime-manifest.json')
    if digest(plan)!=read(directory/'integrity.json')['plan_sha256'] or digest(manifest)!=plan['runtime_sha256']:
        raise RuntimeError('Frozen research plan/runtime integrity mismatch')
    for name,expected in manifest['files'].items():
        path=(runtime/name).resolve()
        if not path.is_relative_to(runtime) or sha256(path.read_bytes()).hexdigest()!=expected:
            raise RuntimeError('Runtime digest mismatch: '+name)
    index=int(sys.argv[sys.argv.index('--index')+1]) if '--index' in sys.argv else None
    selected,output,jobs=_validate_cases_and_paths(directory,plan,index)
    output.mkdir(parents=True,exist_ok=True)
    jobs.mkdir(parents=True,exist_ok=True)
    status={'job_id':os.environ['SLURM_JOB_ID'],'node':os.environ.get('SLURM_JOB_NODELIST'),
            'plan_sha256':digest(plan),'runtime_sha256':plan['runtime_sha256']}
    started=time.monotonic()
    try:
        attachments=[]
        for record in plan.get('attachments',[]):
            name=record['name']
            if name!='preload-'+record['sha256']+'.tar.gz' or len(record['sha256'])!=64 or any(c not in '0123456789abcdef' for c in record['sha256']):raise RuntimeError('初场附件路径无效。')
            path=directory/'inputs'/name;checksum=sha256()
            with path.open('rb') as stream:
                for block in iter(lambda:stream.read(1024*1024),b''):checksum.update(block)
            if path.stat().st_size!=record['size'] or checksum.hexdigest()!=record['sha256']:raise RuntimeError('冻结初场附件摘要不符。')
            attachments.append(path)
        def controlled(arguments,**kwargs):
            job=Path(kwargs['cwd'])
            for source in attachments:shutil.copyfile(source,job/'input'/source.name)
            return run_process(arguments,stop_event=Event(),**kwargs)
        executor=Executor(Registry(runtime/'plugins',discover=False),jobs_root=jobs,
                          process_runner=controlled)
        result=executor.run(plan['plugin_id'],plan['capability'],selected,
                            plan['timeout_s'],phase=plan['phase'],
                            expected_manifest=Manifest.model_validate(plan['plugin_manifest']),
                            reuse_artifacts=plan.get('reuse_artifacts'))
        result.environment['compute_node']={'job_id':status['job_id'],'node':status['node'],
                                           'license_source':'hpc-installation'}
        result.environment['host_execution']['process_tree_cleanup_enforced']=True
        packed=gzip.compress(encoded(asdict(result)),mtime=0)
        (output/'run-result.json.gz').write_bytes(packed)
        status.update(state='completed',result_sha256=sha256(packed).hexdigest())
        returncode=0
    except Exception as exc:
        status.update(state='failed',error={'code':getattr(exc,'code',type(exc).__name__),'message':str(exc)})
        returncode=1
    status['wall_seconds']=time.monotonic()-started
    atomic(output/'status.json',status)
    return returncode


if __name__=='__main__':raise SystemExit(main())
