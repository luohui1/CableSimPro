import { useEffect, useRef, useState } from 'react';
import { message, optionalRecord, text } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { NumberField } from '@/components/ui/number-field';
import { Select } from '@/components/ui/select';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';
import { change } from '@/lib/domain-fields';
import { saveType } from './api';
import { useTypeWorkspace } from './provider';
import { focusRequestFieldAfterOpen } from '@/features/documents/request-fields';

type EngineeringFieldSpec = { field: string; label: string; unit: string; type: string; storage: string; scale: number; display_unit: string; min?: number; max?: number; context: string };
const materialOptions = [{value:'steel_galvanized',label:'镀锌钢',group:'材料类别'},{value:'steel_stainless_nonmagnetic',label:'非磁性不锈钢',group:'材料类别'},{value:'aluminium',label:'铝',group:'材料类别'},{value:'aluminium_alloy',label:'铝合金',group:'材料类别'},{value:'other',label:'其他（保留缺项）',group:'材料类别'}];
export function hasEngineeringInputs(checks: Record<string, unknown>[]) {
  return checks.some(check => {
    const row = optionalRecord(check.result);
    return Array.isArray(row.engineering_inputs) && row.engineering_inputs.some(value => Boolean(text(optionalRecord(value).field)));
  });
}

export function EngineeringInputEntry({
  checks,
  label = '录入工程输入',
  focusField,
  open: controlledOpen,
  onOpenChange,
  hideTrigger = false,
}: {
  checks: Record<string, unknown>[];
  label?: string;
  focusField?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  hideTrigger?: boolean;
}) {
  const state=useTypeWorkspace(), fields=new Map<string,EngineeringFieldSpec>();
  for(const check of checks){
    const row=optionalRecord(check.result),target=optionalRecord(row.target),index=state.document?.cable_types[0].cores.findIndex(core=>core.id===target.core_id) ?? -1;
    for(const value of Array.isArray(row.engineering_inputs)?row.engineering_inputs:[]){
      const spec=optionalRecord(value),key=text(spec.field);
      if(key&&!fields.has(key))fields.set(key,{field:key,label:text(spec.label),unit:text(spec.unit)||'1',type:text(spec.type),storage:text(spec.storage)||'provenance',scale:Number(spec.scale)||1,display_unit:text(spec.display_unit)||text(spec.unit),min:spec.min==null?undefined:Number(spec.min),max:spec.max==null?undefined:Number(spec.max),context:index>=0?'芯 '+(index+1):'公共护层'});
    }
  }
  const [internalOpen,setInternalOpen]=useState(false),[values,setValues]=useState<Record<string,string|number|boolean|null>>({}),[drafts,setDrafts]=useState<Record<string,string|undefined>>({}),[reference,setReference]=useState(''),[ack,setAck]=useState(false),[error,setError]=useState('');
  const open = controlledOpen ?? internalOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };
  const pending=useRef(false), wasOpen=useRef(false), disabled=state.readOnly||state.dirty||state.busy;
  useEffect(() => {
    const opening = !wasOpen.current && open;
    wasOpen.current = open;
    if (opening) {
      setValues({});
      setDrafts({});
      setReference('');
      setAck(false);
      setError('');
    }
  }, [open]);
  useEffect(()=>{
    if(!open||!focusField)return;
    return focusRequestFieldAfterOpen(focusField);
  },[open,focusField]);
  const provided=[...fields.values()].filter(field=>values[field.field]!=null&&values[field.field]!=='');
  async function save(){
    if(pending.current||disabled||!provided.length||!reference.trim()||!ack)return;
    pending.current=true;setError('');
    try{
      await state.commitResourceValue(async()=>{
        let document=structuredClone(state.document!);
        for(const field of provided){
          const raw=values[field.field],value=field.type==='number'?Number(raw)/field.scale:raw;
          if(field.type==='number'&&(!Number.isFinite(Number(value))||field.min!=null&&Number(value)<field.min||field.max!=null&&Number(value)>field.max))throw new Error(field.label+'：请核对单位与范围。');
          const source={kind:'user' as const,reviewed:false,reference:field.storage==='domain'?'工程师声明：'+reference.trim():JSON.stringify({schema:'cablesim.manufacturing-input/1',value,unit:field.unit,reference:reference.trim(),recorded_at:new Date().toISOString()})};
          if(field.storage==='domain')document=change(document,field.field,value);
          document.provenance={...document.provenance,[field.field]:source};
        }
        return saveType(state.workspace!,document);
      },'工程输入已保存为新修订；请重新核对标准。撤销可回到录入前。');
      setOpen(false);
    }catch(failure){setError(message(failure));}finally{pending.current=false;}
  }
  if(!fields.size)return null;
  return <>{!hideTrigger && <Button size="compact" variant="outline" disabled={disabled} onClick={event=>{event.stopPropagation();setOpen(true);}}>{label}</Button>}
    <Dialog open={open} onOpenChange={value=>{if(!pending.current)setOpen(value);}} title="录入工程输入" description="仅保存明确声明的输入；屏蔽截面仍需独立短路容量校核，不自动批准。留空项保持缺项。" actions={<Button variant="primary" loading={state.busy} disabled={disabled||!provided.length||!reference.trim()||!ack||Object.values(drafts).some(v=>v!==undefined)} onClick={()=>void save()}>保存工程输入</Button>}>
      <div className="type-measurements">
        <div className="type-measured-values type-engineering-values">{[...fields.values()].map(field=>{const itemLabel=field.context+' · '+field.label;const groupName=field.type==='material'?'材料类别':'选项';return <div key={field.field} data-engineering-field={field.label} data-request-path={field.field}>
          {field.type==='number'?<NumberField label={itemLabel} value={typeof values[field.field]==='number'?values[field.field] as number:null} precision={3} unit={field.display_unit} min={(field.min??0)*field.scale} max={field.max==null?undefined:field.max*field.scale} minExclusive={(field.min??0)>0} draftText={drafts[field.field]} onDraftChange={value=>setDrafts(previous=>({...previous,[field.field]:value}))} onCommit={value=>setValues(previous=>({...previous,[field.field]:value}))}/>:field.type==='text'?<Field><FieldLabel>{itemLabel}</FieldLabel><Input aria-label={itemLabel} value={text(values[field.field])} maxLength={1000} onChange={event=>setValues(previous=>({...previous,[field.field]:event.target.value}))}/></Field>:<Select label={itemLabel} value={values[field.field]==null?'':String(values[field.field])} options={[{value:'',label:'尚未声明',group:groupName},...(field.type==='material'?materialOptions:[{value:'true',label:'是',group:groupName},{value:'false',label:'否',group:groupName}])]} onChange={value=>setValues(previous=>({...previous,[field.field]:value===''?null:field.type==='boolean'?value==='true':value}))}/>}</div>;})}</div>
        <Field><FieldLabel htmlFor="engineering-input-reference">工程输入出处</FieldLabel><Input id="engineering-input-reference" aria-label="工程输入出处" value={reference} maxLength={1000} onChange={event=>setReference(event.target.value)}/></Field>
        <Field orientation="horizontal" className="type-confirm"><Checkbox id="engineering-input-ack" checked={ack} onCheckedChange={value=>setAck(value===true)}/><FieldLabel htmlFor="engineering-input-ack">已逐项核对输入、单位与出处；这是工程声明，不代替实测或要求批准</FieldLabel></Field>
        {error&&<FieldError className="field-error">{error}</FieldError>}
      </div>
    </Dialog></>;
}
