import { useState } from 'react';
import { assertFormalSource, type FormalRequest } from '@/api/formal-deliveries';
import { message, numeric } from '@/api/client';
import { DataTable } from '@/components/data-table';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog } from '@/components/ui/dialog';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { deliveryDefaults } from '@/lib/delivery-defaults';
import { downloadBlob } from '@/lib/download';
import type { TypeRow } from './api';
import { typeSpecification } from './version-api';

type BatchRequest = {
  scope: { kind: 'series'; series_name: string; workspace_ids: string[] };
  items: (FormalRequest & { key: string; formats: ('pdf' | 'xlsx')[] })[];
};
type Plan = { batch_digest: string; file_count: number; items: { key: string; title: string; document: { number: string }; files: { path: string }[] }[] };
async function post(action: 'preview' | 'export', body: object) {
  const response = await fetch('/api/formal-deliveries/batch/' + action, { method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) {
    const error = (await response.json().catch(() => null))?.detail;
    throw new Error(error?.message || (typeof error === 'string' ? error : `交付核验失败（${response.status}）`));
  }
  return response;
}

export function SeriesDelivery({ rows }: { rows: TypeRow[] }) {
  const [open, setOpen] = useState(false);
  const [defaults] = useState(deliveryDefaults);
  const [form, setForm] = useState({ series: '', organization: defaults.organization, number: '', revision: '' });
  const [verified, setVerified] = useState<{ request: BatchRequest; plan: Plan } | null>(null);
  const [ack, setAck] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const valid = rows.length > 0 && rows.length <= 16 && Object.values(form).every(value => value.trim());
  function reset() { setVerified(null); setAck(false); setError(''); }
  async function preview() {
    if (!valid || busy) return;
    reset(); setBusy(true);
    try {
      const items: BatchRequest['items'] = [];
      for (const [index, row] of rows.entries()) {
        const spec = await typeSpecification(row.id);
        const revision = numeric(spec.payload.revision);
        if (revision == null || revision !== numeric(row.raw.revision)) throw new Error(row.name + ' 的修订已变化，请刷新型号目录。');
        const key = 'spec-' + String(index + 1).padStart(2, '0');
        const item: BatchRequest['items'][number] = { key, kind: 'specification', formats: ['pdf', 'xlsx'],
          source: { workspace_id: row.id, expected_revision: revision, specification_digest: spec.digest },
          document: { organization: form.organization.trim(), number: form.number.trim() + '-' + key.slice(5), revision: form.revision.trim(), header: defaults.header, footer: defaults.footer },
        };
        assertFormalSource(item); items.push(item);
      }
      const request: BatchRequest = { scope: { kind: 'series', series_name: form.series.trim(), workspace_ids: rows.map(row => row.id) }, items };
      const plan: Plan = await (await post('preview', request)).json();
      if (!/^[a-f0-9]{64}$/.test(plan.batch_digest) || plan.items.length !== rows.length || plan.file_count !== items.length * 2) throw new Error('预览清单与所选文件不一致。');
      setVerified({ request, plan });
    } catch (cause) { setError(message(cause)); } finally { setBusy(false); }
  }
  async function download() {
    if (!verified || !ack || busy) return;
    setBusy(true); setError('');
    try {
      const response = await post('export', { ...verified.request, expected_batch_digest: verified.plan.batch_digest });
      const bytes = await response.arrayBuffer();
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
      if (response.headers.get('X-Delivery-Batch-SHA256') !== verified.plan.batch_digest || response.headers.get('X-Artifact-SHA256') !== digest) throw new Error('交付包与预览清单或文件摘要不一致。');
      downloadBlob(new Blob([bytes], { type: 'application/zip' }), form.series.replace(/[<>:"/\\|?*]/g, '_') + '-正式交付.zip');
      setOpen(false);
    } catch (cause) { reset(); setError(message(cause)); } finally { setBusy(false); }
  }
  return <><Button size="compact" disabled={!rows.length || rows.length > 16} title="在型号目录勾选 1 至 16 个型号" onClick={() => { reset(); setOpen(true); }}>系列交付包</Button>
    <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value); }} title="系列规格书交付包" description={`已选 ${rows.length} 个型号，每个型号各生成 PDF 和 Excel。文件编号按所选顺序追加序号。`}
      actions={verified ? <Button variant="primary" disabled={!ack || busy} loading={busy} onClick={() => void download()}>批准并下载 ZIP</Button> : <Button variant="primary" disabled={!valid || busy} loading={busy} onClick={() => void preview()}>核验文件清单</Button>}>
      <FieldGroup>{([['series', '交付包名称', 120], ['organization', '单位名称', 120], ['number', '文件编号前缀', 77], ['revision', '文件版次', 32]] as const).map(([key, label, length]) =>
        <Field key={key}><FieldLabel htmlFor={'batch-' + key}>{label}</FieldLabel><Input id={'batch-' + key} value={form[key]} maxLength={length} disabled={busy} onChange={event => { reset(); setForm({ ...form, [key]: event.target.value }); }} /></Field>)}</FieldGroup>
      <DataTable label="交付包清单" showGroups={false} rowLabel={row => row.name} groups={[{ id: 'models', label: '型号', rows }]} columns={[
        { id: 'name', label: '型号', wrap: true, render: row => row.name },
        { id: 'revision', label: '型号修订', render: row => numeric(row.raw.revision) ?? '—' },
        { id: 'file', label: '文件编号', render: row => verified?.plan.items[rows.indexOf(row)]?.document.number || '待核验' },
      ]} />
      {verified && <Field orientation="horizontal"><Checkbox id="series-approve" checked={ack} disabled={busy} onCheckedChange={value => setAck(value === true)} /><FieldLabel htmlFor="series-approve">已核对 {verified.plan.file_count} 份文件及所选型号版本</FieldLabel></Field>}
      {error && <FieldError>{error}</FieldError>}
      <FieldDescription>交付包包含来源与文件摘要清单 manifest.json。</FieldDescription>
    </Dialog></>;
}
