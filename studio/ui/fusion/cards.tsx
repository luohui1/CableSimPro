// What a step leaves in the conversation: a saved run as the kit's rating card, any other object as a way to it in the old workbench.
// A card draws what the sidecar read from the run record; it computes nothing and fills nothing the record did not give.
import type { CardRef, ChatStep } from '@shared/types';
import type { SavedRunView } from '@shared/fusion-types';
import { engineeringRow } from '@shared/fusion-presentation';
import { DocumentReference } from '@/components/ui/assistant-ui/elements/document-reference';
import { ItemActions, ItemTitle, ItemDescription } from '@/components/ui/item';
import { CurrentObject } from './current-object';
import { ComparedRuns } from './run-comparison';
import { ShowInStage, runTarget } from './stage-selection';
import { TypeReview } from './type-review';
import { useContext, useEffect, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { CardAction, CardFrame, OpenInWorkbench } from '@/kit/chat/cards';
import { SpecSheet } from '@/components/ui/assistant-ui/elements/spec-sheet';
import { JobProgress } from '@/components/ui/assistant-ui/elements/job-progress';
import { ToolError } from '@/components/ui/assistant-ui/elements/tool-error';
import { ArtifactCard } from '@/components/ui/assistant-ui/elements/artifact-card';
import type { Activity } from '../../fusion/activity';
import { SAVED_RUN_ACTION, TYPE_ACTION } from './evidence';
import { useOpen } from './open';
import { ProposalBlock } from './proposal';
import { SavedRatingTable } from './rating-table';
import { SavedStructureCheck, SavedStructureImport, SavedStructurePreview } from './structure-import';

function SavedRun({ view, href, caseId }: { view: SavedRunView; href: string; caseId?: string }) {
  const open = useOpen();
  const show = useContext(ShowInStage);
  const target = runTarget(href,view.title,caseId);
  return <><CurrentObject context={target.context} />
    <ItemActions><CardAction icon="action/visible" onClick={() => show(target)}>打开截面与量值</CardAction>
      <OpenInWorkbench label={SAVED_RUN_ACTION} onClick={() => open(href)} /></ItemActions></>;
}

/** A button that takes the engineer to something the agent read, named by the record type it opens. */
function OpenResult({ card }: { card: Extract<CardRef, { kind: 'open' }> }) {
  const open = useOpen();
  return <ItemActions><CardAction icon="action/external" title={card.label}
    className="h-auto min-h-8 w-full min-w-0 items-start justify-start py-2 text-left whitespace-normal" onClick={() => open(card.href)}>
    <ItemTitle className="min-w-0 break-words whitespace-normal">{card.label}</ItemTitle>
  </CardAction></ItemActions>;
}

/** Files always come from the platform's saved artifact API, never an arbitrary URL suggested by the model. */
function artifactUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value, window.location.origin);
    return url.origin === window.location.origin && url.pathname.startsWith('/api/') ? url.href : undefined;
  } catch { return undefined; }
}

export function FilePreview({ card }: { card: Extract<CardRef, { kind: 'saved_file' }> }) {

  const [file, setFile] = useState<{ url?: string; pdf?: boolean; error?: string }>({});
  const download = artifactUrl(card.download_url);
  const preview = artifactUrl(card.preview_url) || download;
  useEffect(() => {
    if (!preview) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    setFile({});
    void fetch(preview, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('保存文件暂时无法读取，请在工作台检查交付记录。');
      const blob = await response.blob();
      const pdf = card.format === 'pdf';
      if (pdf && (blob.type.split(';')[0] !== 'application/pdf' || await blob.slice(0, 5).text() !== '%PDF-'))
        throw new Error('保存文件不是有效的 PDF，无法预览；请核对文件记录。');
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setFile({ url: objectUrl, pdf });
    }).catch(error => { if (!controller.signal.aborted) setFile({ error: error instanceof Error ? error.message : '文件未能打开。' }); });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [preview, card.format]);
  return file.url ? <iframe title={card.title} src={file.url} sandbox={file.pdf ? undefined : ''} className="min-h-40 w-full flex-1 border-0 bg-surface" />
    : <Alert variant={file.error ? 'destructive' : 'default'}><AlertDescription>{file.error || '正在打开保存的文件…'}</AlertDescription></Alert>;
}

function SavedFile({card}: {card:Extract<CardRef,{kind:'saved_file'}>}) {
  const show = useContext(ShowInStage);
  const open = useOpen();
  const download = artifactUrl(card.download_url), excel = artifactUrl(card.xlsx_url);
  return <><ArtifactCard title={card.title} meta={card.document_kind + ' · ' + card.format.toUpperCase()} />
    {(download || artifactUrl(card.preview_url)) && <CardAction icon="action/visible" onClick={() => show({kind:'file',card})}>打开文件</CardAction>}
    {download && <CardAction icon="action/download" render={<a href={download} download />}>下载 {card.format.toUpperCase()}</CardAction>}
    {excel && <CardAction icon="action/download" render={<a href={excel} download />}>下载 Excel</CardAction>}
    <OpenInWorkbench onClick={() => open(card.href)} /></>;
}

function SavedType({ card }: { card: Extract<CardRef, { kind: 'saved_type' }> }) {
  const open = useOpen();
  return <CardFrame icon="resource/cable-type" title={card.view.title} data-card="type" actions={<OpenInWorkbench label={TYPE_ACTION} onClick={() => open(card.href)} />}>
    <SpecSheet title="保存结构" rows={card.view.fields.map(f=>({ label:f.label, value:[f.value,f.unit,f.source].filter(Boolean).join(' · ') }))} visibleCount={card.view.fields.length} />
    {card.view.source && <p className="mb-0 mt-3 break-words text-sm text-ink-2">{card.view.source}</p>}
    {card.view.checks.length > 0 && <ul className="mb-0 mt-3 list-disc space-y-1 pl-4 text-sm text-ink-2">{card.view.checks.map((check, index) => <li key={index}>{check}</li>)}</ul>}
    {!card.view.complete && <p className="mb-0 mt-3 text-sm text-attention">这里只显示已读取的部分字段，完整结构与缺项请在工作台查看。</p>}
    <TypeReview workspace={decodeURIComponent(new URL(card.href).pathname.slice('type/'.length))} />
  </CardFrame>;
}

function ActivityResult({ activity }: { activity: Activity }) {
  const show = useContext(ShowInStage);
  if (activity.kind === 'document') return <DocumentReference title={activity.title} anchors={activity.quote ? [{page:activity.page,quote:activity.quote}] : []} activePage={activity.page} />;
  if (activity.kind === 'sheet') return <SpecSheet title={activity.title} rows={activity.rows.map(engineeringRow)} visibleCount={activity.rows.length} />;
  if (activity.kind === 'jobs' && !activity.jobs.length) return <ItemDescription>此研究没有保存的超算作业。</ItemDescription>;
  if (activity.kind === 'plan') return null;
  if (activity.kind === 'jobs') return <>{activity.jobs.map(job=><JobProgress key={job.job_id} title="Slurm 有限元复核" recordedStatus={job.job_status + ' · 已记录 ' + job.completed_levels + ' 级'} stages={[]} stageIndex={0} stageProgress={0} eta="" />)}</>;
  if (activity.kind === 'preview') return <SpecSheet title="试算预览（未保存）" rows={activity.rows.map(engineeringRow)} visibleCount={activity.rows.length} />;
  return <><ComparedRuns activity={activity} /><CardAction icon="action/compare" onClick={() => show({kind:'comparison',activity})}>打开对比表</CardAction></>;
}
export function StepCards({ step }: { step: ChatStep }) {
  const show = useContext(ShowInStage);
  const activity = (step as ChatStep & { activity?: Activity }).activity;
  const unfinishedCheck = step.proposal?.status === 'accepted' && step.card?.kind === 'structure_check'
    && ['running', 'interrupted'].includes(step.card.view.status);
  const card = step.status === 'done' || unfinishedCheck ? step.card : undefined;
  const caseId = (step as ChatStep & {input?: {case_id?: string}}).input?.case_id;
  return <>
    {step.status === "done" && activity && <ActivityResult activity={activity} />}
    {step.proposal && <ProposalBlock proposal={step.proposal} step={step} />}
    {card?.kind === 'saved_run' && <SavedRun view={card.view} href={card.href} caseId={(card as typeof card & {caseId?: string}).caseId} />}
    {card?.kind === 'saved_rating_table' && <><SavedRatingTable card={card} /><CardAction icon="action/visible" onClick={() => show({kind:'table',title:'载流量表',content:<SavedRatingTable card={card} />})}>打开载流量表</CardAction></>}
    {card?.kind === 'saved_type' && <SavedType card={card} />}
    {card?.kind === 'saved_file' && <SavedFile card={card} />}
    {card?.kind === 'structure_preview' && <SavedStructurePreview card={card} />}
    {card?.kind === 'structure_import' && <SavedStructureImport card={card} />}
    {card?.kind === 'structure_check' && <SavedStructureCheck card={card} />}
    {card?.kind === 'open' && <>{card.href.startsWith('cablesim:study/') && new URL(card.href).searchParams.has('run') && <><CurrentObject context={runTarget(card.href,card.label,caseId).context} interactive={activity?.kind === 'preview'} />
      <CardAction icon="action/visible" onClick={() => show(runTarget(card.href,card.label,caseId))}>打开保存结果</CardAction></>}<OpenResult card={card} /></>}
    {!step.proposal && step.status === 'failed' && step.reason && <ToolError name={step.label} target={step.target || step.tool} message={step.reason} retrying={false} />}
  </>;
}
