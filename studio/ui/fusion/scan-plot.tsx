import { useEffect, useRef, useState } from 'react';
import { CardContent } from '@/components/ui/card';
import { ItemDescription } from '@/components/ui/item';
import { Badge } from '@/components/ui/badge';

interface Sample { x: number | null; common: number | null; individual: number | null }
interface Plot { destroy(): void; setSize(size: {width: number; height: number}): void }

// The host ships uPlot with the release. Both bundles use the same fingerprinted assets.
function asset(key: string, suffix: string) {
  const value = new URLSearchParams(location.search).get(key);
  if (!value) return;
  const url = new URL(value, location.origin);
  return url.origin === location.origin && url.pathname.startsWith('/assets/') && url.pathname.endsWith(suffix) ? url.href : undefined;
}

export function ScanPlot({rows, axis, entity}: {rows: Sample[]; axis: string; entity: string}) {
  const host = useRef<HTMLDivElement>(null);
  const [error,setError] = useState('');
  const available = rows.filter(row => row.x !== null && row.individual !== null).length;
  const complete = available >= 2 && available === rows.length;
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    let disposed = false, plot: Plot | undefined, resize: ResizeObserver | undefined;
    const css = asset('plotStyles','.css'), module = asset('plotModule','.js');
    if (!module || !css) { setError('图表资源未加载，可在下表查看采样值。'); return; }
    const style = document.createElement('link');
    style.rel = 'stylesheet'; style.href = css;
    document.head.appendChild(style);
    void import(/* @vite-ignore */ module).then(({default: UPlot}) => {
      if (disposed) return;
      const samples = rows.filter(row => row.x !== null).sort((a,b) => a.x! - b.x!);
      const palette = getComputedStyle(document.documentElement);
      const ink = palette.getPropertyValue('--text').trim();
      const blue = palette.getPropertyValue('--chart-1').trim();
      const copper = palette.getPropertyValue('--chart-2').trim();
      const size = () => ({width:Math.max(1,element.clientWidth),height:220});
      const missing = samples.filter(row => row.individual === null);
      const warning = palette.getPropertyValue('--state-warning-ink').trim();
      plot = new UPlot({...size(),scales:{x:{time:false}},legend:{show:false},
        hooks:{draw:[(u:{ctx:CanvasRenderingContext2D;bbox:{top:number;height:number};valToPos:(value:number,scale:string,canvas:boolean)=>number})=>{
          const {ctx,bbox} = u;
          ctx.save(); ctx.strokeStyle=warning; ctx.setLineDash([3,4]);
          for (const row of missing) {
            const x = u.valToPos(row.x!, 'x', true);
            ctx.beginPath(); ctx.moveTo(x,bbox.top); ctx.lineTo(x,bbox.top+bbox.height); ctx.stroke();
          }
          ctx.restore();
        }]},
        axes:[{label:axis,stroke:ink},{label:'允许电流 / A',stroke:ink}],
        series:[{}, {label:'共同能力',stroke:blue,width:2.25,spanGaps:false,fill:(u:{ctx:CanvasRenderingContext2D;bbox:{top:number;height:number}})=>{
          const gradient=u.ctx.createLinearGradient(0,u.bbox.top,0,u.bbox.top+u.bbox.height);
          gradient.addColorStop(0,`color-mix(in oklab, ${blue} 16%, transparent)`);
          gradient.addColorStop(1,'transparent');
          return gradient;
        }}, {label:'条件上限',stroke:copper,width:2,points:{show:true},dash:[6,4],spanGaps:false}]},
        [samples.map(r=>r.x), samples.map(r=>r.common), samples.map(r=>r.individual)], element);
      resize = new ResizeObserver(() => plot?.setSize(size()));
      resize.observe(element);
    }).catch(() => { if (!disposed) setError('图表加载失败，可在下表查看采样值。'); });
    return () => { disposed = true; resize?.disconnect(); plot?.destroy(); style.remove(); };
  },[rows,axis,complete]);
  return <><div className="flex flex-wrap items-center gap-2">
    <Badge variant="current">共同能力</Badge>
    <Badge variant={complete ? 'outline' : 'warning'}>{complete ? '虚线 · 条件上限' : `条件上限 · ${available} / ${rows.length} 点有值`}</Badge>
    {!complete && <ItemDescription>竖虚线表示该采样点缺少条件上限。</ItemDescription>}
    {entity && <ItemDescription>{entity}</ItemDescription>}
  </div>
  <CardContent ref={host} aria-label="双口径载流量曲线" className="w-full min-w-0 p-0" />{error && <ItemDescription>{error}</ItemDescription>}</>;
}
