import { createContext } from 'react';
import type { CardRef } from '@shared/types';
import type { Activity } from '../../fusion/activity';
import type { HostActiveContext } from './open';

export type StageSelection =
  | { kind:'run'; context:HostActiveContext }
  | { kind:'file'; card:Extract<CardRef,{kind:'saved_file'}> }
  | { kind:'comparison'; activity:Extract<Activity,{kind:'comparison'}> };

export const ShowInStage = createContext<(target:StageSelection) => void>(() => {});

export function runTarget(href:string, title:string, caseId?:string): Extract<StageSelection,{kind:'run'}> {
  const url = new URL(href);
  return {kind:'run',context:{workspaceId:url.searchParams.get('workspace') || undefined,
    studyId:decodeURIComponent(url.pathname.slice('study/'.length)), runId:url.searchParams.get('run') || undefined,
    caseId, objectKind:'study', objectTitle:title, studyTitle:title}};
}
