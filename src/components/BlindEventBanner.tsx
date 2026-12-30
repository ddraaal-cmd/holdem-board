import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Room } from '../types/game';
import { getBlindLevelByNumber } from '../lib/pokerEngine';

export type BlindBannerKind = 'elimination' | 'final_turbo';

export interface BlindBannerEvent {
  kind: BlindBannerKind;
  prevLabel: string | null;
  nextLabel: string;
  nonce: number;
}

export interface BlindTransitionSnapshot {
  roomId: string;
  blindLevel: number;
  previousBlindLevel: number | null;
  blindUpReason: Room['blind_up_reason'];
  blindUpHandNumber: number | null;
  finalTurboTriggeredAt: string | null;
}

export function extractBlindTransitionSnapshot(room: Room): BlindTransitionSnapshot {
  return {
    roomId: room.id,
    blindLevel: room.blind_level,
    previousBlindLevel: room.previous_blind_level,
    blindUpReason: room.blind_up_reason,
    blindUpHandNumber: room.blind_up_hand_number,
    finalTurboTriggeredAt: room.final_turbo_triggered_at,
  };
}

/**
 * Pure transition detector enforcing strict banner deduplication:
 *   1) Final Turbo (`3+ -> 2` survivors, `final_turbo_triggered_at` transitions null -> timestamp)
 *      ALWAYS takes priority and suppresses the elimination banner on that hand (ZERO overlap!).
 *   2) Elimination blind-up (`3+` survivors remain) triggers ONLY on a fresh elimination level-up.
 *   3) 2-player rooms starting at Hand 1 keep `final_turbo_triggered_at === null` -> NO banner.
 *   4) Room switch / initial mount / reload NEVER replays stale historical banners.
 */
export function detectBlindBannerTransition(
  prev: BlindTransitionSnapshot | null,
  curr: BlindTransitionSnapshot,
): Omit<BlindBannerEvent, 'nonce'> | null {
  if (!prev || prev.roomId !== curr.roomId) {
    return null;
  }

  const currBlind = getBlindLevelByNumber(curr.blindLevel);
  const nextLabel = `${currBlind.sb}/${currBlind.bb}`;
  const prevBlindObj =
    curr.previousBlindLevel !== null && curr.previousBlindLevel < curr.blindLevel
      ? getBlindLevelByNumber(curr.previousBlindLevel)
      : prev.blindLevel < curr.blindLevel
        ? getBlindLevelByNumber(prev.blindLevel)
        : null;
  const prevLabel = prevBlindObj ? `${prevBlindObj.sb}/${prevBlindObj.bb}` : null;

  // Priority 1: Final Turbo entry (3+ -> 2 survivors, fires ONCE; suppresses elimination banner!)
  if (
    curr.finalTurboTriggeredAt &&
    curr.finalTurboTriggeredAt !== prev.finalTurboTriggeredAt
  ) {
    return {
      kind: 'final_turbo',
      prevLabel,
      nextLabel,
    };
  }

  // Priority 2: Elimination instant blind-up (3+ survivors remain)
  const isFreshEliminationUp =
    curr.blindUpReason === 'elimination' &&
    prevLabel !== null &&
    (curr.blindUpHandNumber !== prev.blindUpHandNumber || curr.blindLevel !== prev.blindLevel);

  if (isFreshEliminationUp) {
    return {
      kind: 'elimination',
      prevLabel,
      nextLabel,
    };
  }

  return null;
}

interface BlindEventBannerProps {
  event: BlindBannerEvent | null;
}

// Total stay = 3.1s: 0.3s pop-in + 2.4s hold (2700ms) + 0.4s fade-out (400ms)
const BANNER_HOLD_UNTIL_FADE_MS = 2700;
const BANNER_FADE_OUT_MS = 400;

/**
 * Large arcade-style center banner (matching `IceHeartSuccessToast` visual weight)
 * rendered via `document.body` Portal with `pointer-events-none`.
 * Completely isolated from hand-number transitions and Realtime re-renders via
 * independent timer refs so it stays readable for a full 3.1 seconds without blocking clicks.
 */
export function BlindEventBanner({ event }: BlindEventBannerProps) {
  const [displayed, setDisplayed] = useState<BlindBannerEvent | null>(null);
  const [isFadingOut, setIsFadingOut] = useState(false);

  const holdTimerRef = useRef<number | null>(null);
  const fadeTimerRef = useRef<number | null>(null);
  const lastNonceRef = useRef<number>(0);

  const clearTimers = () => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    if (fadeTimerRef.current !== null) {
      window.clearTimeout(fadeTimerRef.current);
      fadeTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (!event || event.nonce === lastNonceRef.current) return;
    lastNonceRef.current = event.nonce;

    clearTimers();
    setDisplayed(event);
    setIsFadingOut(false);

    holdTimerRef.current = window.setTimeout(() => {
      setIsFadingOut(true);
      holdTimerRef.current = null;
      fadeTimerRef.current = window.setTimeout(() => {
        setDisplayed(null);
        setIsFadingOut(false);
        fadeTimerRef.current = null;
      }, BANNER_FADE_OUT_MS);
    }, BANNER_HOLD_UNTIL_FADE_MS);
  }, [event]);

  useEffect(() => {
    return () => {
      clearTimers();
    };
  }, []);

  if (!displayed || typeof document === 'undefined') return null;

  const isFinalTurbo = displayed.kind === 'final_turbo';

  return createPortal(
    <div
      role="status"
      aria-live="polite"
      className="fixed top-[28%] left-1/2 -translate-x-1/2 z-[9998] pointer-events-none w-[90vw] max-w-[380px]"
    >
      <div
        key={displayed.nonce}
        className={`relative overflow-hidden rounded-2xl border-2 backdrop-blur-md px-4 sm:px-5 py-3.5 sm:py-4 text-center transition-all duration-400 break-keep ${
          isFinalTurbo
            ? 'border-amber-400/95 bg-gradient-to-b from-[#361a04]/95 via-[#240e06]/95 to-slate-950/95 shadow-[0_0_42px_rgba(251,146,60,0.58),0_16px_42px_rgba(0,0,0,0.92)]'
            : 'border-rose-500/95 bg-gradient-to-b from-[#2e0914]/95 via-[#180811]/95 to-slate-950/95 shadow-[0_0_38px_rgba(244,63,94,0.52),0_16px_42px_rgba(0,0,0,0.92)]'
        } ${
          isFadingOut
            ? 'opacity-0 -translate-y-2 scale-95'
            : 'animate-blind-banner-in opacity-100 translate-y-0 scale-100'
        }`}
      >
        {/* Top metallic sheen edge */}
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-x-4 top-0 h-[2px] rounded-full bg-gradient-to-r from-transparent to-transparent ${
            isFinalTurbo ? 'via-amber-300/95' : 'via-rose-400/95'
          }`}
        />

        {isFinalTurbo ? (
          <>
            <p className="text-base sm:text-xl font-black tracking-tight text-amber-200 drop-shadow-[0_0_14px_rgba(251,146,60,0.8)] leading-snug">
              <span aria-hidden="true" className="mr-1.5">
                🔥
              </span>
              FINAL TURBO · 결승전 돌입!
            </p>
            <p className="mt-1 text-xs sm:text-sm font-bold text-orange-100 leading-snug">
              이제 5핸드마다 블라인드가 오릅니다
            </p>
            <p className="mt-1.5 inline-flex items-center justify-center px-2.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/55 text-[11px] sm:text-xs font-mono font-extrabold text-amber-200">
              {displayed.prevLabel
                ? `${displayed.prevLabel} → ${displayed.nextLabel} · 5핸드마다 블라인드 업`
                : `최고 블라인드 ${displayed.nextLabel} 유지 · 결승 헤즈업`}
            </p>
          </>
        ) : (
          <>
            <p className="text-base sm:text-xl font-black tracking-tight text-rose-100 drop-shadow-[0_0_14px_rgba(244,63,94,0.8)] leading-snug">
              <span aria-hidden="true" className="mr-1.5">
                💀
              </span>
              탈락 발생! 블라인드 업
            </p>
            <p className="mt-1.5 inline-flex items-center justify-center px-2.5 py-0.5 rounded-full bg-rose-500/20 border border-rose-400/55 text-xs sm:text-sm font-mono font-extrabold text-rose-200">
              {displayed.prevLabel
                ? `${displayed.prevLabel} → ${displayed.nextLabel} · 카운트 리셋`
                : `${displayed.nextLabel} · 카운트 리셋`}
            </p>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
