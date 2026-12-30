import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface IceHeartArmedPillProps {
  /** True in Official Ranked playing rooms when consecutive preflop folds >= 3 */
  isArmed: boolean;
  /** Total Ice Heart snipe wins accumulated in the current Official Ranked match */
  snipeCount?: number;
  /** Incremented only on arming transition mid-match to play the gentle 1-shot pulse */
  pulseNonce: number;
  className?: string;
}

const ARMED_TOOLTIP_TEXT = '3연속 프리플랍 폴드 완료 · 다음 참여 핸드 승리 시 얼음심장 저격 성공!';

export function IceHeartArmedPill({
  isArmed,
  snipeCount = 0,
  pulseNonce,
  className = '',
}: IceHeartArmedPillProps) {
  const hasCompleted = snipeCount >= 1;
  const activeMode: 'armed' | 'completed' | 'hidden' = isArmed
    ? 'armed'
    : hasCompleted
      ? 'completed'
      : 'hidden';

  const [renderedMode, setRenderedMode] = useState<'armed' | 'completed' | 'hidden'>(activeMode);
  const [isFadingOut, setIsFadingOut] = useState(false);
  const [isPulsing, setIsPulsing] = useState(false);
  const [isTooltipOpen, setIsTooltipOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fadeTimerRef = useRef<number | null>(null);
  const lastHandledPulseRef = useRef<number>(pulseNonce);

  // Smoothly switch between `❄️ 저격 장전`, `❄️ 저격 완료 (×N)`, and hidden state
  useEffect(() => {
    if (fadeTimerRef.current !== null) {
      window.clearTimeout(fadeTimerRef.current);
      fadeTimerRef.current = null;
    }

    if (activeMode !== 'hidden') {
      setRenderedMode(activeMode);
      setIsFadingOut(false);
      return;
    }

    setIsTooltipOpen(false);
    setRenderedMode((prev) => {
      if (prev === 'hidden') return 'hidden';
      setIsFadingOut(true);
      fadeTimerRef.current = window.setTimeout(() => {
        setRenderedMode('hidden');
        setIsFadingOut(false);
        fadeTimerRef.current = null;
      }, 260);
      return prev;
    });
  }, [activeMode]);

  useEffect(() => {
    return () => {
      if (fadeTimerRef.current !== null) {
        window.clearTimeout(fadeTimerRef.current);
        fadeTimerRef.current = null;
      }
    };
  }, []);

  // Play gentle 1-shot pulse strictly on arming transition (never on BB Walk)
  useEffect(() => {
    if (!isArmed || pulseNonce === lastHandledPulseRef.current) return;
    lastHandledPulseRef.current = pulseNonce;
    setIsPulsing(true);
    const timer = window.setTimeout(() => {
      setIsPulsing(false);
    }, 950);
    return () => window.clearTimeout(timer);
  }, [isArmed, pulseNonce]);

  // Dismiss tooltip on outside tap/click or Escape key
  useEffect(() => {
    if (!isTooltipOpen) return;

    const handlePointerDown = (e: MouseEvent | TouchEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsTooltipOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsTooltipOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown, { passive: true });
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isTooltipOpen]);

  if (renderedMode === 'hidden') return null;

  const isArmedDisplay = renderedMode === 'armed';
  const completedLabel = snipeCount >= 2 ? `저격 완료 ×${snipeCount}` : '저격 완료';
  const tooltipText = isArmedDisplay
    ? snipeCount >= 1
      ? `저격 ${snipeCount}회 완료 · 3연속 폴드 재장전! 다음 참여 핸드 승리 시 추가 저격 인정`
      : ARMED_TOOLTIP_TEXT
    : `얼음심장 저격 ${snipeCount}회 달성! 이번 경기 순방(상위 50%) 달성 시 공식 훈장 인정`;

  return (
    <div ref={containerRef} className={`relative inline-flex items-center shrink-0 ${className}`}>
      <button
        type="button"
        onClick={() => {
          if (!isFadingOut) {
            setIsTooltipOpen((prev) => !prev);
          }
        }}
        aria-expanded={isTooltipOpen}
        aria-label={isArmedDisplay ? '얼음심장 저격 장전 안내' : '얼음심장 저격 완료 안내'}
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full backdrop-blur-md text-[10px] font-extrabold leading-tight whitespace-nowrap active:scale-95 focus:outline-none touch-manipulation transition-all duration-250 ${
          isArmedDisplay
            ? 'bg-gradient-to-r from-cyan-500/25 via-sky-400/25 to-teal-400/25 border border-cyan-300/75 text-cyan-100 shadow-sm shadow-cyan-950/60 hover:border-cyan-200/90'
            : 'bg-cyan-950/75 border border-cyan-400/55 text-cyan-200 shadow-sm shadow-cyan-950/50 hover:border-cyan-300/80'
        } ${
          isFadingOut ? 'opacity-0 scale-90 pointer-events-none' : 'opacity-100 scale-100'
        } ${isArmedDisplay && isPulsing ? 'animate-ice-armed-pulse' : ''}`}
      >
        <span aria-hidden="true">❄️</span>
        <span>{isArmedDisplay ? '저격 장전' : completedLabel}</span>
      </button>

      {isTooltipOpen && !isFadingOut && (
        <div
          role="tooltip"
          className="absolute bottom-[calc(100%+6px)] right-0 z-40 w-max max-w-[min(300px,calc(100vw-2rem))] rounded-xl bg-slate-950/95 backdrop-blur-md border border-cyan-400/55 px-2.5 py-1.5 text-[10px] font-semibold text-cyan-100 leading-snug shadow-xl shadow-black/75"
        >
          {tooltipText}
        </div>
      )}
    </div>
  );
}

interface IceHeartSuccessToastProps {
  visible: boolean;
  /** Incremented on each new snipe celebration so the arcade pop-in replays cleanly */
  triggerNonce?: number;
}

/**
 * Arcade-style top-center large celebration banner rendered via `document.body` Portal.
 * Completely isolated from hand transitions, `is_armed` resets, and result modals:
 * once triggered, stays visible for 4.5s and fades out smoothly without blocking clicks.
 */
export function IceHeartSuccessToast({
  visible,
  triggerNonce = 0,
}: IceHeartSuccessToastProps) {
  const [isRendered, setIsRendered] = useState(visible);
  const [isFadingOut, setIsFadingOut] = useState(false);
  const fadeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (fadeTimerRef.current !== null) {
      window.clearTimeout(fadeTimerRef.current);
      fadeTimerRef.current = null;
    }

    if (visible) {
      setIsRendered(true);
      setIsFadingOut(false);
      return;
    }

    setIsRendered((currentlyRendered) => {
      if (!currentlyRendered) return false;
      setIsFadingOut(true);
      fadeTimerRef.current = window.setTimeout(() => {
        setIsRendered(false);
        setIsFadingOut(false);
        fadeTimerRef.current = null;
      }, 400);
      return true;
    });
  }, [visible, triggerNonce]);

  useEffect(() => {
    return () => {
      if (fadeTimerRef.current !== null) {
        window.clearTimeout(fadeTimerRef.current);
        fadeTimerRef.current = null;
      }
    };
  }, []);

  if (!isRendered || typeof document === 'undefined') return null;

  return createPortal(
    <div
      role="status"
      aria-live="polite"
      className="fixed top-[28%] left-1/2 -translate-x-1/2 z-[9999] pointer-events-none w-[88vw] max-w-[360px]"
    >
      <div
        key={triggerNonce}
        className={`relative overflow-hidden rounded-2xl border-2 border-cyan-300/90 bg-gradient-to-b from-slate-900/95 via-[#071a33]/95 to-slate-950/95 backdrop-blur-md px-5 py-4 text-center shadow-[0_0_34px_rgba(34,211,238,0.48),0_14px_38px_rgba(0,0,0,0.88)] transition-all duration-400 ${
          isFadingOut
            ? 'opacity-0 -translate-y-2 scale-95'
            : 'animate-ice-toast-in opacity-100 translate-y-0 scale-100'
        }`}
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-4 top-0 h-[2px] rounded-full bg-gradient-to-r from-transparent via-cyan-200/90 to-transparent"
        />
        <p className="text-lg sm:text-xl font-extrabold tracking-tight text-white drop-shadow-[0_0_12px_rgba(103,232,249,0.75)] leading-snug">
          <span aria-hidden="true" className="mr-1.5">
            ❄️
          </span>
          얼음심장 저격 성공!
        </p>
        <p className="mt-1 text-xs sm:text-sm font-semibold text-cyan-100 leading-snug">
          이번 경기 순방(상위 50%) 달성 시 훈장 인정
        </p>
      </div>
    </div>,
    document.body,
  );
}
