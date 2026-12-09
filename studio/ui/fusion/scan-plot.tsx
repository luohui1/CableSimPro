import { useEffect, useRef, useState } from 'react';
import { CardContent } from '@/components/ui/card';
import { ItemDescription } from '@/components/ui/item';

interface Sample { x: number | null; common: number | null; individual: number | null }
interface Plot { destroy(): void; setSize(size: {width: number; height: number}): void }

// The host ships uPlot with the release. Both bundles use the same fingerprinted assets.
function asset(key: string, suffix: string) {
  const value = new URLSearchParams(location.search).get(key);
  if (!value) return;
  const url = new URL(value, location.origin);
  return url.origin === location.origin && url.pathname.startsWith('/assets/') && url.pathname.endsWith(suffix) ? url.href : undefined;
}

export function ScanPlot({rows, axis}: {rows: Sample[]; axis: string}) {
  const host = useRef<HTMLDivElement>(null);
  const [error,setError] = useState('');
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
      const ink = palette.getPropertyValue('--text').trim(), copper = palette.getPropertyValue('--copper').trim();
      const size = () => ({width:Math.max(1,element.clientWidth),height:220});
      plot = new UPlot({...size(),scales:{x:{time:false}},legend:{show:false},
        axes:[{label:axis,stroke:ink},{label:'允许电流 / A',stroke:ink}],
        series:[{}, {label:'共同能力',stroke:ink,width:2,spanGaps:false},
          {label:'条件上限',stroke:copper,width:2,dash:[6,4],spanGaps:false}]},
        [samples.map(r=>r.x), samples.map(r=>r.common), samples.map(r=>r.individual)], element);
      resize = new ResizeObserver(() => plot?.setSize(size()));
      resize.observe(element);
    }).catch(() => { if (!disposed) setError('图表加载失败，可在下表查看采样值。'); });
    return () => { disposed = true; resize?.disconnect(); plot?.destroy(); style.remove(); };
  },[rows,axis]);
  return <><CardContent ref={host} aria-label="双口径载流量曲线" className="w-full min-w-0 p-0" />{error && <ItemDescription>{error}</ItemDescription>}</>;
}
