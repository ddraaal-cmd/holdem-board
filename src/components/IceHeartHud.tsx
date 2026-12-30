import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface IceHeartArmedPillProps {
  /** Strictly true ONLY in Official Ranked playing rooms when server reports `is_armed === true` */
  isArmed: boolean;
  /** Incremented only on `false -> true` transition mid-match to play the gentle 1-shot pulse */
  pulseNonce: number;
  className?: string;
}

const TOOLTIP_TEXT = '3연속 프리플랍 폴드 완료 · 다음 참여 핸드 승리 시 얼음심장 저격 성공!';

export function IceHeartArmedPill({
  isArmed,
  pulseNonce,
  className = '',
}: IceHeartArmedPillProps) {
  const [isRendered, setIsRendered] = useState(isArmed);
  const [isFadingOut, setIsFadingOut] = useState(false);
  const [isPulsing, setIsPulsing] = useState(false);
  const [isTooltipOpen, setIsTooltipOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lastHandledPulseRef = useRef<number>(pulseNonce);

  // Smooth mount & fade-out transition when armed state toggles
  useEffect(() => {
    if (isArmed) {
      setIsRendered(true);
      setIsFadingOut(false);
      return;
    }

    setIsTooltipOpen(false);
    if (!isRendered) return;

    setIsFadingOut(true);
    const timer = window.setTimeout(() => {
      setIsRendered(false);
      setIsFadingOut(false);
    }, 260);
    return () => window.clearTimeout(timer);
  }, [isArmed, isRendered]);

  // Play gentle 1-shot pulse strictly on initial arming transition (never on BB Walk)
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

  if (!isRendered) return null;

  return (
    <div ref={containerRef} className={`relative inline-flex items-center shrink-0 ${className}`}>
      <button
        type="button"
        onClick={() => {
          if (isArmed) {
            setIsTooltipOpen((prev) => !prev);
          }
        }}
        aria-expanded={isTooltipOpen}
        aria-label="얼음심장 저격 장전 안내"
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-gradient-to-r from-cyan-500/20 via-sky-400/20 to-teal-400/20 backdrop-blur-md border border-cyan-300/65 text-[10px] font-extrabold text-cyan-100 leading-tight whitespace-nowrap shadow-sm shadow-cyan-950/60 hover:border-cyan-200/85 active:scale-95 focus:outline-none touch-manipulation transition-all duration-250 ${
          isFadingOut ? 'opacity-0 scale-90 pointer-events-none' : 'opacity-100 scale-100'
        } ${isPulsing ? 'animate-ice-armed-pulse' : ''}`}
      >
        <span aria-hidden="true">❄️</span>
        <span>저격 장전</span>
      </button>

      {isTooltipOpen && !isFadingOut && (
        <div
          role="tooltip"
          className="absolute bottom-[calc(100%+6px)] right-0 z-40 w-max max-w-[min(300px,calc(100vw-2rem))] rounded-xl bg-slate-950/95 backdrop-blur-md border border-cyan-400/55 px-2.5 py-1.5 text-[10px] font-semibold text-cyan-100 leading-snug shadow-xl shadow-black/75"
        >
          {TOOLTIP_TEXT}
        </div>
      )}
    </div>
  );
}

interface IceHeartSuccessToastProps {
  visible: boolean;
}

export function IceHeartSuccessToast({ visible }: IceHeartSuccessToastProps) {
  const [isRendered, setIsRendered] = useState(visible);
  const [isFadingOut, setIsFadingOut] = useState(false);

  useEffect(() => {
    if (visible) {
      setIsRendered(true);
      setIsFadingOut(false);
      return;
    }

    if (!isRendered) return;

    setIsFadingOut(true);
    const fadeTimer = window.setTimeout(() => {
      setIsRendered(false);
      setIsFadingOut(false);
    }, 300);
    return () => window.clearTimeout(fadeTimer);
  }, [visible, isRendered]);

  if (!isRendered || typeof document === 'undefined') return null;

  return createPortal(
    <div
      role="status"
      aria-live="polite"
      className="fixed top-16 left-1/2 -translate-x-1/2 z-[9999] pointer-events-none w-[calc(100%-1.5rem)] max-w-sm flex justify-center"
    >
      <div
        className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-gradient-to-r from-cyan-950/95 via-sky-950/95 to-teal-950/95 backdrop-blur-md border border-cyan-300/70 text-[11px] sm:text-xs font-extrabold text-cyan-100 shadow-2xl shadow-cyan-950/80 text-center transition-all duration-300 ${
          isFadingOut
            ? 'opacity-0 -translate-y-2 scale-95'
            : 'animate-ice-toast-in opacity-100 translate-y-0 scale-100'
        }`}
      >
        <span aria-hidden="true">❄️</span>
        <span>얼음심장 저격 성공! 순방 시 훈장 인정</span>
      </div>
    </div>,
    document.body,
  );
}
