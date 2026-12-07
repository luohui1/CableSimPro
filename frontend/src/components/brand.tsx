import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { preferences } from '@/lib/preferences';
import { Button } from './ui/button';

export const INTRO_SEEN_KEY = 'cablesim:brand-intro-seen';
export const INTRO_TOTAL_MS = 1400;
export const INTRO_REDUCED_MS = 300;

let sessionSeen = false;

const STRANDS = [0, 60, 120, 180, 240, 300].map(angle => {
  const r = (angle * Math.PI) / 180;
  return [50 + 11.2 * Math.cos(r), 50 + 11.2 * Math.sin(r)];
});

export function isBrandReducedMotion(): boolean {
  if (typeof window === 'undefined') return true;
  return (
    preferences().reducedMotion ||
    document.documentElement.dataset.reducedMotion === 'true' ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function now(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function containsNode(root: HTMLElement | null, target: EventTarget | null): boolean {
  if (!root || !target || typeof target !== 'object') return false;
  if (typeof root.contains === 'function' && 'nodeType' in target) {
    return root.contains(target as Node);
  }
  return root === target;
}

export function hasSeenBrandIntro(storage?: Pick<Storage, 'getItem'>): boolean {
  if (sessionSeen) return true;
  if (!storage && typeof window === 'undefined') return true;
  try {
    const target = storage ?? window.sessionStorage;
    return target?.getItem(INTRO_SEEN_KEY) === '1';
  } catch {
    return sessionSeen;
  }
}

export function markBrandIntroSeen(storage?: Pick<Storage, 'setItem'>): void {
  sessionSeen = true;
  if (!storage && typeof window === 'undefined') return;
  try {
    const target = storage ?? window.sessionStorage;
    target?.setItem(INTRO_SEEN_KEY, '1');
  } catch {
    /* Private browsing or blocked storage getter: keep session-only dismissal in memory. */
  }
}

export function resetBrandIntroMemory(): void {
  sessionSeen = false;
}

/** 品牌标记：电缆截面 + 信号线，颜色只取 --brand-* 与 --conductor 令牌，随主题切换。 */
export function BrandMark({ className = 'brand-mark' }: { className?: string }) {
  const mask = useId();
  return <svg viewBox="0 0 112 100" className={className} role="img" aria-label="CableSimPro">
    <defs><mask id={mask}><rect width="112" height="100" fill="white" /><rect x="49" width="2" height="100" fill="black" /></mask></defs>
    <g mask={`url(#${mask})`}>
      <path d="M50 2A48 48 0 0 0 50 98V90.5A40.5 40.5 0 0 1 50 9.5Z" fill="var(--brand-ink)" />
      <path d="M50 13.5A36.5 36.5 0 0 0 50 86.5" fill="none" stroke="var(--brand-primary)" strokeWidth="2.2" />
      <path d="M50 3A47 47 0 0 1 50 97" fill="none" stroke="var(--brand-primary)" strokeWidth="2.6" />
      <path d="M50 8A42 42 0 0 1 50 92" fill="none" stroke="var(--brand-signal)" strokeWidth="1.8" opacity=".85" />
      <path d="M50 13A37 37 0 0 1 50 87" fill="none" stroke="var(--brand-signal)" strokeWidth="1.3" opacity=".6" />
    </g>
    <circle cx="50" cy="50" r="27" fill="var(--brand-insulation)" />
    <circle cx="50" cy="50" r="25.6" fill="none" stroke="var(--brand-insulation-edge)" strokeWidth="2" />
    <circle cx="50" cy="50" r="18.5" fill="var(--brand-core)" />
    {[[50, 50], ...STRANDS].map(([x, y], i) => <circle key={i} cx={x} cy={y} r={i === 0 ? 5.4 : 5.1} fill="var(--conductor)" stroke="var(--brand-strand-edge)" strokeWidth=".9" />)}
    <path d="M77 50h4l2.2-6 3.2 12 3-9 2 3h11" fill="none" stroke="var(--brand-signal)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    <circle cx="105" cy="50" r="2.2" fill="var(--brand-primary)" />
  </svg>;
}

export function BrandWordmark() {
  return <span className="brand-wordmark">Cable<span>Sim</span>Pro</span>;
}

/** 常驻侧栏品牌标志；首次进入开屏由常驻外壳 BrandIntro 独立呈现。 */
export function BrandLogo({ theme, compact = false }: { theme: 'light' | 'dark'; compact?: boolean }) {
  return <Link to="/" search={{ theme }} className="brand-logo" aria-label="CableSimPro 首页">
    <span className="brand-symbol"><BrandMark /></span>
    {!compact && <BrandWordmark />}
  </Link>;
}

/** 首次进入应用的品牌开屏：全窗口底色、淡入→停留→淡出 ≤ 1.6s、右下角跳过、同一会话只播一次。 */
export function BrandIntro({ theme }: { theme: 'light' | 'dark' }) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const shownAtRef = useRef<number | null>(null);
  const tabLeavingRef = useRef(false);
  const [visible, setVisible] = useState(() => {
    if (hasSeenBrandIntro()) return false;
    shownAtRef.current = now();
    return true;
  });
  const [reduced, setReduced] = useState(isBrandReducedMotion);
  const dismiss = useCallback(() => {
    markBrandIntroSeen();
    setVisible(false);
  }, []);

  useEffect(() => {
    if (!visible) return;
    markBrandIntroSeen();
    const firstShownAt = (shownAtRef.current ??= now());
    const totalMs = reduced ? INTRO_REDUCED_MS : INTRO_TOTAL_MS;
    const remainingMs = Math.max(0, totalMs - (now() - firstShownAt));
    if (remainingMs <= 0) {
      dismiss();
      return;
    }
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const syncReduced = () => setReduced(isBrandReducedMotion());
    media.addEventListener('change', syncReduced);
    const timer = window.setTimeout(dismiss, remainingMs);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        dismiss();
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (
        overlayRef.current &&
        target &&
        target !== window &&
        target !== document &&
        target !== document.body &&
        target !== document.documentElement &&
        !containsNode(overlayRef.current, target)
      ) {
        dismiss();
      }
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('focusin', onFocusIn, true);
    return () => {
      window.clearTimeout(timer);
      media.removeEventListener('change', syncReduced);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('focusin', onFocusIn, true);
    };
  }, [visible, reduced, dismiss]);

  if (!visible) return null;

  return (
    <div
      ref={overlayRef}
      className="brand-intro"
      role="region"
      aria-label="品牌开屏"
      data-theme={theme}
      data-reduced={reduced ? 'true' : undefined}
      onKeyDown={(event) => {
        if (event.key === 'Tab') {
          tabLeavingRef.current = true;
        }
      }}
      onBlur={(event) => {
        const leavingByTab = tabLeavingRef.current;
        tabLeavingRef.current = false;
        if (leavingByTab || (event.relatedTarget && !containsNode(event.currentTarget, event.relatedTarget))) {
          dismiss();
        }
      }}
    >
      <div className="brand-intro-center">
        <BrandMark className="brand-intro-mark" />
        <span className="brand-intro-name">CableSimPro</span>
        <span className="brand-intro-progress" aria-hidden="true">
          <span className="brand-intro-progress-bar" />
        </span>
      </div>
      <Button variant="ghost" size="compact" className="brand-intro-skip" onClick={dismiss}>
        跳过
      </Button>
    </div>
  );
}
