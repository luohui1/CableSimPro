import { Suspense, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { message, numeric, optionalRecord, text } from '@/api/client';
import { hpcJson } from '@/features/field/run-label';
import { seriesChart } from '@/lib/heavy-components';
import type { TemperatureView } from '@/lib/temperature-view';
import { Button } from './ui/button';
import { Dialog } from './ui/dialog';
import { Select } from './ui/select';
import { LoadingState } from './states';
import { StudyErrorState } from './study-error-state';

const SeriesChart = seriesChart.Component;

export function StudyFieldProfile({ workspace, runId, field }: { workspace: string; runId: string; field: TemperatureView }) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState('');
  const cables = field.geometry?.cables || [];
  const target = cables.find(cable => cable.id === selected) || cables[0];
  const [x, z] = target ? [target.x, target.z] : field.hotspot.point;
  const top = field.points.reduce((highest, point) => Math.max(highest, point[1]), -Infinity);
  const caseId = text(field.case.case_id);
  const digest = text(optionalRecord(field.case.artifact_digests)['x-cablesim.temperature-field']);
  const profile = useQuery({
    queryKey: ['field-profile', workspace, runId, caseId, digest, x, z, top],
    enabled: open && !!digest && top > z,
    staleTime: Infinity,
    retry: false,
    queryFn: async ({ signal }) => {
      const points = Array.from({ length: 41 }, (_, index) => [x, top + (z - top) * index / 40]);
      const response = await hpcJson(`/workspaces/${workspace}/fields/${runId}/sample?case_id=${encodeURIComponent(caseId)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(points), signal,
      });
      const values = response.temperature_k;
      if (response.artifact_digest !== digest || response.mesh !== 'full' || !Array.isArray(values) || values.length !== points.length)
        throw Error('取样响应与所选工况的完整温度场不匹配。');
      return points.map((point, index) => ({ x: top - point[1], y: numeric(values[index]) }));
    },
  });
  if (!digest || !(top > z)) return null;
  return <>
    <Button size="compact" variant="outline" onClick={() => setOpen(true)}>垂直剖面测温</Button>
    <Dialog open={open} onOpenChange={setOpen} title="垂直剖面测温"
      description={`从网格上边界到${target?.label || '热点'}，横坐标 x = ${x.toFixed(3)} m。`}>
      {cables.length > 1 && <Select label="剖面终点" value={target!.id} onChange={setSelected}
        options={cables.map(cable => ({ value: cable.id, label: cable.label }))} />}
      {profile.error ? <StudyErrorState title="剖面取样失败" description={message(profile.error)}
        action={<Button onClick={() => void profile.refetch()}>重新取样</Button>} />
        : profile.data ? <Suspense fallback={<LoadingState title="正在绘制剖面" />}>
          <SeriesChart series={[{id: digest, label: target?.label || '热点剖面', points: profile.data}]}
            xLabel="距上边界深度 / m" yLabel="温度" quantity="conductor_temperature" unit="K" />
        </Suspense> : <LoadingState title="正在读取完整网格的 41 个采样点" />}
    </Dialog>
  </>;
}
