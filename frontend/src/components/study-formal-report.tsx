import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { studyModuleRoute } from '@/router';
import { ApiError, message, numeric, optionalRecord, text } from '@/api/client';
import {
  exportFormalPdf, formalCalculationRequest, previewFormalCalculation, readFormalRun, readFormalWorkspace,
  type FormalCalculationRequest, type FormalDocumentDraft, type FormalPdf, type FormalPreview,
} from '@/api/formal-calculation';
import { selectionView } from '@/lib/selection-view';
import { downloadBlob } from '@/lib/download';
import { useStudy } from './study-provider';
import { savedCaseLabel, savedRunLabel } from './study-run-label';
import { TraceDisclosure } from './trace-disclosure';
import { Alert, AlertDescription } from './ui/alert';
import { Button } from './ui/button';
import { Dialog } from './ui/dialog';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Field, FieldDescription, FieldGroup, FieldLabel } from './ui/field';
import { Toolbar } from './toolbar';
import { Table, TableBody, TableCell, TableRow } from './ui/table';
import { Input } from './ui/input';
import { EmptyState, LoadingState } from './states';
import { StudyErrorState } from './study-error-state';
import { StatusMark } from './status-mark';
import { FormalExport } from './formal-export';
import { DatePickerInput } from './ui/date-picker-input';
import type { HTMLInputTypeAttribute } from 'react';

type Props = {
  wid: string; sid: string; run?: Record<string, unknown>; tab: string; dirty: boolean;
  calculationLabel: string; onReturnToCalculation: () => void;
  autoGenerate?: boolean; onGenerateConsumed?: () => void;
};
type Prepared = { scope: string; request: FormalCalculationRequest; preview: FormalPreview; file: FormalPdf };
const asError = (problem: unknown): Error => problem instanceof Error ? problem : new Error(message(problem));
const fields = [
  { key: 'organization', label: '单位名称', limit: 120, required: true },
  { key: 'number', label: '文件编号', limit: 80, required: true },
  { key: 'revision', label: '版次', limit: 32, required: true },
  { key: 'issued_on', label: '签发日期（可选）', type: 'date' },
  { key: 'header', label: '页眉（可选）', limit: 160 },
  { key: 'footer', label: '页脚（可选）', limit: 160 },
] as const;

export function StudyFormalReport({ wid, sid, run, tab, dirty, calculationLabel, onReturnToCalculation,
  autoGenerate = false, onGenerateConsumed }: Props) {
  const context = useStudy();
  const search = studyModuleRoute.useSearch();
  const navigate = studyModuleRoute.useNavigate();
  const caseId = search.case || undefined, rid = text(run?.id);
  const workspace = useQuery({
    queryKey: ['formal-calculation-workspace', wid, context.workspace.revision],
    enabled: !!rid, retry: false, refetchOnWindowFocus: false,
    queryFn: ({ signal }) => readFormalWorkspace(wid, signal),
  });
  const revision = workspace.data?.revision;
  const full = useQuery({
    queryKey: ['formal-calculation-run', wid, sid, rid, run?.input_digest, run?.output_digest],
    enabled: !!rid, retry: false, staleTime: 30000, refetchOnWindowFocus: false,
    queryFn: ({ signal }) => readFormalRun(wid, sid, rid, signal),
  });
  const [document, setDocument] = useState<FormalDocumentDraft>({
    organization: '', number: '', revision: '', issued_on: '', header: '', footer: '',
  });
  const [prepared, setPrepared] = useState<Prepared>();
  const [review, setReview] = useState<Omit<Prepared, 'file'>>();
  const [pdfUrl, setPdfUrl] = useState<{ file: FormalPdf; url: string }>();
  const [error, setError] = useState<Error>();
  const [phase, setPhase] = useState<'idle' | 'preview' | 'pdf' | 'download'>('idle');
  const form = useRef<HTMLFormElement>(null);
  const controller = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  const scope = JSON.stringify([wid, sid, rid, revision, run?.input_digest, run?.output_digest,
    run?.freshness, run?.status, caseId]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const invalidate = useCallback(() => {
    sequence.current += 1;
    controller.current?.abort();
    controller.current = null;
    setPrepared(undefined);
    setReview(undefined);
    setError(undefined);
    setPhase('idle');
  }, []);
  useEffect(() => { invalidate(); }, [scope, invalidate]);
  useEffect(() => () => { sequence.current += 1; controller.current?.abort(); }, []);
  useEffect(() => {
    if (!prepared) { setPdfUrl(undefined); return; }
    const url = URL.createObjectURL(prepared.file.blob);
    setPdfUrl({ file: prepared.file, url });
    return () => URL.revokeObjectURL(url);
  }, [prepared]);
  const consumed = useRef('');
  useEffect(() => {
    if (!autoGenerate) { consumed.current = ''; return; }
    if (rid && consumed.current !== rid) {
      consumed.current = rid;
      onGenerateConsumed?.();
      const input = form.current?.elements.namedItem('organization');
      if (input instanceof HTMLInputElement) input.focus();
    }
  }, [autoGenerate, rid, onGenerateConsumed]);

  const origin = useMemo<{ count: number; selection: boolean; label: string; error?: Error }>(() => {
    if (!full.data) return { count: 0, selection: false, label: '' };
    const snapshot = optionalRecord(full.data.snapshot);
    const inputs = (Array.isArray(snapshot.cases) ? snapshot.cases : []).map(optionalRecord);
    const selection = optionalRecord(optionalRecord(snapshot.definition).driver).kind === 'selection';
    try {
      if (text(run?.input_digest) && full.data.input_digest !== run?.input_digest
        || text(run?.output_digest) && full.data.output_digest !== run?.output_digest)
        throw new ApiError(409, '完整源运行摘要与页面所选运行不一致，请重新读取来源。');
      if (!caseId) return { count: inputs.length, selection, label: '' };
      const outputs = (Array.isArray(optionalRecord(full.data.output).cases)
        ? optionalRecord(full.data.output).cases as unknown[] : []).map(optionalRecord);
      if (inputs.filter(item => item.case_id === caseId).length !== 1
        || outputs.filter(item => item.case_id === caseId).length !== 1)
        throw new ApiError(409, '页面所选工况不存在于此保存运行，不能替换成另一候选。');
      const label = selection ? selectionView(full.data).rows.find(row => row.id === caseId)?.name
        : savedCaseLabel(full.data, caseId);
      if (!label) throw new ApiError(409, '所选候选身份无法核对，请返回结果重新选择。');
      return { count: inputs.length, selection, label };
    } catch (problem) { return { count: inputs.length, selection, label: '', error: asError(problem) }; }
  }, [full.data, caseId, run?.input_digest, run?.output_digest]);

  const sourceError = workspace.error || full.error || origin.error;
  const sourcePending = workspace.isPending || workspace.isFetching || full.isPending || full.isFetching;
  const formalSource = full.data && Number.isSafeInteger(revision) && !sourceError
    ? { workspace_id: wid, expected_revision: Number(revision),
        runs: [{ run_id: rid, input_digest: text(full.data.input_digest), output_digest: text(full.data.output_digest) }] }
    : null;
  const driver = optionalRecord(optionalRecord(optionalRecord(full.data?.snapshot).definition).driver);
  const ratingCases = Array.isArray(driver.cases) ? driver.cases : [];
  const formalRating = driver.kind === 'batch' && ratingCases.length > 0
    && ratingCases.every(value => optionalRecord(optionalRecord(value).metadata).kind === 'type-rating-table');
  const ready = prepared?.scope === scope && !sourceError ? prepared : undefined;
  const previewUrl = ready && pdfUrl?.file === ready.file ? pdfUrl.url : '';
  const busy = phase !== 'idle';
  const visibleError = sourceError || error;
  const invalidField = error instanceof ApiError ? text(optionalRecord(error.detail).field) : '';
  function update(field: keyof FormalDocumentDraft, value: string) {
    invalidate();
    setDocument(previous => ({ ...previous, [field]: value }));
  }
  function refreshSource() {
    invalidate();
    context.refresh();
    void workspace.refetch();
    void full.refetch();
  }
  function start() {
    controller.current?.abort();
    const active = new AbortController(), attempt = ++sequence.current;
    controller.current = active;
    return { signal: active.signal, valid: () => !active.signal.aborted
      && sequence.current === attempt && currentScope.current === scope };
  }
  async function prepare() {
    if (busy || !full.data || sourcePending || sourceError) return;
    const operation = start();
    setPrepared(undefined); setError(undefined); setPhase('preview');
    try {
      const request = formalCalculationRequest(wid, sid, revision, full.data, document);
      const preview = await previewFormalCalculation(request, sid, operation.signal);
      if (!operation.valid()) return;
      setReview({ scope, request, preview });
    } catch (problem) {
      if (operation.valid()) {
        setError(asError(problem));
        const field = problem instanceof ApiError ? text(optionalRecord(problem.detail).field) : '';
        const input = field && form.current?.elements.namedItem(field);
        if (input instanceof HTMLInputElement) input.focus();
      }
    } finally { if (operation.valid()) setPhase('idle'); }
  }
  async function approvePdf() {
    if (!review || review.scope !== scope || busy || sourceError) return;
    const operation = start();
    setPhase('pdf');
    try {
      const file = await exportFormalPdf(review.request, review.preview, operation.signal);
      if (operation.valid()) {
        setPrepared({ ...review, file });
        setReview(undefined);
        if (tab !== 'preview') void navigate({ params: { sid, module: 'report', tab: 'preview' },
          search: previous => ({ ...previous, generate: false }) });
      }
    } catch (problem) {
      if (operation.valid()) { setError(asError(problem)); setReview(undefined); }
    } finally { if (operation.valid()) setPhase('idle'); }
  }
  async function download() {
    if (!ready || !previewUrl || busy) return;
    const operation = start();
    setError(undefined); setPhase('download');
    try {
      // Recheck current source identity, then download the exact bytes already shown.
      // Do not assume separate PDF renders have identical binary metadata.
      const checked = await previewFormalCalculation(ready.request, sid, operation.signal);
      if (checked.model_digest !== ready.preview.model_digest || checked.source_digest !== ready.preview.source_digest)
        throw new ApiError(409, '预览后的来源或文件模型已变化，请重新预览计算书。');
      if (operation.valid()) downloadBlob(ready.file.blob, ready.file.filename);
    } catch (problem) {
      if (operation.valid()) { setPrepared(undefined); setError(asError(problem)); }
    } finally { if (operation.valid()) setPhase('idle'); }
  }

  if (!run) return <EmptyState art="report" title="尚无可交付运行"
    description="计算书只引用已经保存的完整运行。先在计算模块运行，再回来填写文件信息。"
    action={<Button variant="primary" onClick={onReturnToCalculation}>返回{calculationLabel}</Button>} />;

  return <section className="report-module" aria-label="正式计算书">
    <Dialog title="核对计算书来源" open={!!review && review.scope === scope}
      onOpenChange={open => { if (!open && !busy) setReview(undefined); }}
      description={review ? [review.request.document.organization, review.request.document.number, review.request.document.revision].join(' · ') : ''}
      actions={<Button variant="primary" loading={phase === 'pdf'} onClick={() => void approvePdf()}>确认生成 PDF</Button>}>
      <FieldDescription>{context.study.title} · 工程修订 {numeric(revision) ?? '尚未读取'} · {origin.count} 个保存工况</FieldDescription>
      {review && <TraceDisclosure rows={[
        {label: '来源校验码', value: review.preview.source_digest, mono: true},
        {label: '文件模型校验码', value: review.preview.model_digest, mono: true},
      ]} />}
    </Dialog>
    <Toolbar label="计算书文件操作" className="report-toolbar">
      <StatusMark kind={busy ? 'running' : ready ? 'saved' : run.freshness === 'historical' ? 'historical' : 'saved'}
        label={phase === 'preview' ? '核对正式文件来源' : phase === 'pdf' ? '生成 PDF 预览'
          : phase === 'download' ? '重新核对下载来源' : ready ? '正式 PDF 已核对'
            : run.freshness === 'historical' ? '历史保存运行' : '所选保存运行'} />
      <span>{savedRunLabel({ ...optionalRecord(full.data || run), sequence: context.runOrdinals[rid], study_ordinal: context.runOrdinals[rid] })}</span>
      <FormalExport kind="calculation" alternativeKinds={formalRating ? ['rating_table', 'research_report'] : ['research_report']}
        source={formalSource} triggerLabel="导出 Excel / 其他格式"
        disabledReason={sourceError ? message(sourceError) : sourcePending ? '正在读取完整保存来源' : undefined} />
      <Button type="button" size="compact" onClick={() => void download()}
        title={!ready ? '先预览并核对正式 PDF' : busy ? '等待当前读取完成' : undefined}
        disabled={!ready || !previewUrl || busy || !!sourceError} loading={phase === 'download'}>下载 PDF</Button>
    </Toolbar>
    {tab === 'preview' && <form ref={form} className="formal-report-form" aria-label="正式计算书文件信息" noValidate
        onSubmit={event => { event.preventDefault(); void prepare(); }}>
        <Card aria-label="文件信息">
          <CardHeader>
            <CardTitle>文件信息</CardTitle>
            <CardDescription>填写单位、文件编号和版次。签栏沿用源运行的签核记录。</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <FieldGroup className="formal-export-fields">
              {fields.map(field => <Field key={field.key}>
                <FieldLabel htmlFor={'formal-document-' + field.key}>{field.label}</FieldLabel>
                {field.key === 'issued_on'
                  ? <DatePickerInput id={'formal-document-' + field.key} label={field.label} value={document[field.key]} disabled={!!busy}
                      onChange={value => update(field.key, value)} />
                  : <Input id={'formal-document-' + field.key} name={field.key}
                      type={'type' in field ? field.type as HTMLInputTypeAttribute : 'text'}
                      required={'required' in field && field.required}
                      maxLength={'limit' in field ? field.limit : undefined}
                      autoComplete="off" value={document[field.key]}
                      aria-invalid={invalidField === field.key || undefined}
                      onChange={event => update(field.key, event.target.value)} />}
              </Field>)}
            </FieldGroup>
            {full.data && <Alert role="status"><AlertDescription>本文件包含保存运行的全部 {origin.count} 个工况{origin.selection ? '，不只当前候选' : ''}。
              {origin.label && <> 当前查看：{origin.label}。</>}</AlertDescription></Alert>}
            {dirty && <Alert variant="warning"><AlertDescription>当前修改尚未保存；本文件只包含所选保存运行，草稿保留。</AlertDescription></Alert>}
            <Toolbar label="计算书预览">
              <Button type="submit" variant="primary" loading={phase === 'preview' || phase === 'pdf'}
                title={sourcePending ? '正在读取完整保存来源' : sourceError ? '先处理下方来源错误' : busy ? '等待当前文件处理完成' : undefined}
                disabled={busy || !full.data || sourcePending || !!sourceError}>预览计算书</Button>
            </Toolbar>
          </CardContent>
        </Card>
      </form>}
        {visibleError && <StudyErrorState title="正式计算书不可用" description={message(visibleError)}
          action={invalidField ? undefined : <Button type="button" disabled={busy} onClick={refreshSource}>重新读取来源</Button>} />}
        {full.isPending || workspace.isPending ? <LoadingState title="正在读取完整保存运行与当前工程修订" />
          : phase === 'preview' || phase === 'pdf' ? <LoadingState title={phase === 'preview' ? '正在核对文件信息与完整来源' : '正在生成实际 PDF 预览'} />
          : tab === 'sources' ? <Card>
            <CardHeader><CardTitle>计算依据</CardTitle></CardHeader>
            <CardContent className="grid gap-4"><Table><TableBody>
              <TableRow><TableCell>源运行</TableCell><TableCell>{savedRunLabel({ ...optionalRecord(full.data || run), sequence: context.runOrdinals[rid], study_ordinal: context.runOrdinals[rid] })}</TableCell></TableRow>
              <TableRow><TableCell>工程修订</TableCell><TableCell>{typeof revision === 'number' ? revision : '尚未读取'}</TableCell></TableRow>
            </TableBody></Table>
            <TraceDisclosure
              rows={[
                { label: '运行记录', value: rid, mono: true },
                { label: '输入校验码', value: text(full.data?.input_digest) || '尚未读取', mono: true },
                { label: '结果校验码', value: text(full.data?.output_digest) || '尚未读取', mono: true },
                ...(ready ? [
                  { label: '来源校验码', value: ready.file.sourceDigest, mono: true },
                  { label: '文件模型校验码', value: ready.file.modelDigest, mono: true },
                  { label: 'PDF 校验码', value: ready.file.artifactDigest, mono: true },
                ] : []),
              ]}
            />
            </CardContent>
          </Card> : tab === 'content' ? <Card aria-label="正式计算书内容">
            <CardHeader><CardTitle>章节目录</CardTitle></CardHeader>
            <CardContent>{ready ? <Table><TableBody>{(Array.isArray(ready.preview.sections) ? ready.preview.sections : []).map(optionalRecord)
              .map((section, index) => <TableRow key={text(section.id) || index}><TableCell>{index + 1}</TableCell><TableCell>{text(section.heading)}</TableCell></TableRow>)}</TableBody></Table>
              : <Button variant="outline" onClick={() => void navigate({params:{sid,module:'report',tab:'preview'},search:previous=>previous})}>填写文件信息并预览</Button>}</CardContent>
          </Card> : previewUrl ? <>
            {optionalRecord(ready?.preview.state).purpose === 'demo' && <FieldDescription>文件按保存来源标为演示用途。</FieldDescription>}
            <iframe className="report-frame" title="计算书预览" src={previewUrl} />
          </> : ready ? <LoadingState title="正在打开 PDF 预览" />
            : null}
  </section>;
}
