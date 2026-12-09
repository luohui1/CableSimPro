import {useState} from 'react';
import type {ComponentProps} from 'react';
import {message} from '@/api/client';
import {at, change, entityLabel, isLocked, type DomainDocument} from '@/lib/domain-fields';
import {StudyDrawing} from './study-drawing';
import {useStudy} from './study-provider';
import {Dialog} from './ui/dialog';
import {Button} from './ui/button';
import {FieldError} from './ui/field';
import {DataTable} from './data-table';

type Changes = Parameters<NonNullable<ComponentProps<typeof StudyDrawing>['onPropose']>>[0];
export type GeometryProposal = {changes: Changes; revision: number; studyRevision: number};
/** Geometry supplies changes; an engineer reviews them before they enter the ordinary unsaved draft. */
export function StudyGeometryProposal({proposal,onClose}: {proposal?: GeometryProposal;onClose:()=>void}) {
  const context=useStudy(), [error,setError]=useState('');
  const rows=(proposal?.changes || []).map(item=>({id:item.path,...item}));
  function adopt() {
    try {
      if(!proposal || !context.domain || context.dirty || context.workspace.revision!==proposal.revision || context.study.revision!==proposal.studyRevision)
        throw Error('工程或研究已变化，请重新试算；方案内容保留。');
      let next=context.domain;
      for(const item of proposal.changes) {
        const locks = context.workspace.locks;
        if((item.unit === 'm' && !Number.isFinite(item.value)) || JSON.stringify(at(next,item.path)) !== JSON.stringify(item.previousValue)
          || isLocked(locks,item.path) || Array.isArray(locks) && locks.some(path => typeof path === 'string' && path.startsWith(item.path + '/')))
          throw Error('字段原值或锁定状态已变化，请重新核对。');
        next=change(next,item.path,item.value);
      }
      context.editDomainDocument(next as DomainDocument,'section',rows.map(row=>row.path));
      onClose(); setError('');
    } catch(problem) {setError(message(problem));}
  }
  const label=(path:string)=>{
    const parts=path.split('/').map(p=>p.replaceAll('~1','/').replaceAll('~0','~'));
    const field = { x: '水平位置', z: '高程', enclosures: '构筑物', soil_layers: '土层', backfill: '回填区', enclosure: '构筑物引用' }[parts.at(-1) || ''];
    return `${entityLabel(context.domain,parts.at(-2) || '')} · ${field || parts.at(-1)}`;
  };
  function valueText(value: unknown): string {
    if (value == null) return '无';
    if (typeof value === 'number') return value.toFixed(4) + ' m';
    if (Array.isArray(value)) return value.length ? value.map(valueText).join(' · ') : '无';
    if (typeof value === 'string') return entityLabel(context.domain, value);
    const item = value as Record<string, unknown>;
    return [item.label || (item.type === 'duct' ? '排管' : item.type) || item.id,
      typeof item.material === 'string' && entityLabel(context.domain, item.material),
      ...['x', 'z', 'top_z', 'bottom_z', 'width', 'height', 'inner_diameter', 'outer_diameter'].flatMap(key =>
        typeof item[key] === 'number' ? [`${{ x: 'x', z: 'z', top_z: '顶界', bottom_z: '底界', width: '宽', height: '高', inner_diameter: '内径', outer_diameter: '外径' }[key]} ${valueText(item[key])}`] : [])
    ].filter(Boolean).join(' · ');
  }
  return <Dialog open={!!proposal} onOpenChange={open=>{if(!open){onClose();setError('');}}} title="审核几何方案" description="采纳后进入未保存草稿；保存和正式运行仍由工程师执行。"
    actions={<Button variant="primary" disabled={!rows.length || context.saving} onClick={adopt}>采纳为草稿</Button>}>
    <DataTable label="几何方案改动" columns={[
      {id:'field',label:'字段',wrap:true,render:row=>label(row.path)},
      {id:'before',label:'原值',wrap:true,render:row=>valueText(row.previousValue)},
      {id:'after',label:'新值',wrap:true,render:row=>valueText(row.value)},
    ]} groups={[{id:'changes',label:'改动',rows}]} showGroups={false} rowLabel={row=>label(row.path)} />
    {error && <FieldError className="field-error">{error}</FieldError>}
  </Dialog>;
}
