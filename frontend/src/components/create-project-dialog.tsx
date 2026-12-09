import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, message, optionalRecord, record, responseData, text } from '@/api/client';
import { modelVersions } from '@/api/research';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog } from '@/components/ui/dialog';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { TraceDisclosure } from '@/components/trace-disclosure';

export function CreateProjectDialog({ close, onCreated }: { close: () => void; onCreated: (wid: string) => void }) {
  const queries = useQueryClient();
  const models = useQuery({ queryKey: ['model-versions'], queryFn: ({ signal }) => modelVersions(signal) });
  const [name, setName] = useState(''), [modelId, setModelId] = useState(''), [approved, setApproved] = useState(false);
  const model = models.data?.find(item => item.id === modelId);
  const available = !!optionalRecord(model?.payload).cable_type;
  const create = useMutation({ retry: false, mutationFn: async () => {
    if (!model || !available || !approved || !name.trim()) throw new Error('请核对工程名称和型号版本。');
    const data = record(await responseData(api.POST('/api/design/study-workspaces', { body: {
      model_id: modelId, content_sha256: text(model.content_sha256), project_name: name.trim(),
    } })), '新工程');
    if (!text(data.id)) throw new Error('宿主未返回工程身份');
    return text(data.id);
  }, onSuccess: wid => {
    void queries.invalidateQueries({ queryKey: ['index-objects', 'project'] });
    void queries.invalidateQueries({ queryKey: ['workspace-index'] });
    close(); onCreated(wid);
  } });
  return <Dialog open onOpenChange={open => { if (!open && !create.isPending) close(); }} title="新建工程" initialFocus="form"
    description="先建立共用工程模型，再按需要添加载流量、扫描或仿真研究。"
    actions={<Button variant="primary" disabled={!name.trim() || !available || !approved || create.isPending} loading={create.isPending} onClick={() => create.mutate()}>确认建立工程</Button>}>
    <FieldGroup><Field><FieldLabel htmlFor="project-name">工程名称</FieldLabel><Input id="project-name" maxLength={120} disabled={create.isPending} value={name} onChange={event => { setName(event.target.value); setApproved(false); }} /></Field>
      <Select label="引用型号版本" searchable value={modelId} disabled={models.isPending || create.isPending} onChange={value => { setModelId(value); setApproved(false); }} options={(models.data || []).map(item => ({ value: text(item.id), label: text(item.name) + ' · ' + text(item.version), group: optionalRecord(item.payload).cable_type ? '可建立工程' : '结构待补齐' }))} />
      {models.error && <FieldError>{message(models.error)} <Button onClick={() => void models.refetch()}>重试</Button></FieldError>}
      {model && <><FieldDescription>{available ? `固定引用 ${text(model.name)} · ${text(model.version)}` : '该型号缺少完整结构。可先在型号设计中补齐，或选择另一个版本。'}</FieldDescription>
        <TraceDisclosure rows={[{ label: '型号内容 SHA-256', value: text(model.content_sha256), mono: true }]} /></>}
      <Field orientation="horizontal"><Checkbox id="project-approved" checked={approved} disabled={!available || !name.trim() || create.isPending} onCheckedChange={value => setApproved(value === true)} /><FieldLabel htmlFor="project-approved">已核对工程名称和引用版本</FieldLabel></Field>
      {create.error && <FieldError>{message(create.error)}</FieldError>}
    </FieldGroup>
  </Dialog>;
}
