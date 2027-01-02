import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { Eye, Hand, Move, UserCheck } from 'lucide-react';
import {
  buildPeelVisualGeometry,
  CARD_PEEL_AUTO_COMPLETE_PCT,
  CARD_PEEL_DIRECTION_LOCK_PX,
  CARD_PEEL_TAP_MAX_PX,
  CARD_PEEL_THRESHOLD_PCT,
  type CardPeelDirection,
  computeWeightedPeelPct,
  resolveCardPeelDirection,
  resolveCornerHintDirection,
} from '../lib/cardPeelPhysics';
import type { CardPeelBadgeKind, GodEyePeelTarget } from '../lib/godEyeService';
import type { DeckColorMode } from '../lib/uiPrefs';
import {
  playCardCarouselTick,
  playCardFlip,
  primeAudioOnGesture,
} from '../utils/soundEngine';
import { PlayingCard } from './PlayingCard';

interface CardPeelRevealProps {
  target: GodEyePeelTarget;
  /** Controlled solely by parent `GodEyeReportModal` (`revealedCardKeys`). */
  isRevealed: boolean;
  /** Visual classification badge clarifying why cards start open vs peelable. */
  badgeKind: CardPeelBadgeKind;
  deckColorMode: DeckColorMode;
  onReveal: () => void;
}

interface ActiveDragState {
  pointerId: number;
  startX: number;
  startY: number;
  nx: number;
  ny: number;
  maxMove: number;
  lastMoveStamp: number;
  lockedDirection: CardPeelDirection | null;
  hasPlayedStartTick: boolean;
  hasPlayedThresholdTick: boolean;
}

export function CardPeelReveal({
  target,
  isRevealed,
  badgeKind,
  deckColorMode,
  onReveal,
}: CardPeelRevealProps) {
  // Strictly transient drag/animation state — ZERO duplicate local reveal state!
  const [peelPct, setPeelPct] = useState(0);
  const [peelDirection, setPeelDirection] = useState<CardPeelDirection>('bottom-right');
  const [isDragging, setIsDragging] = useState(false);
  const [showTapHint, setShowTapHint] = useState(false);

  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const peelPctRef = useRef<number>(0);
  const dragStateRef = useRef<ActiveDragState | null>(null);
  const windowListenersCleanupRef = useRef<(() => void) | null>(null);
  const animRafRef = useRef<number | null>(null);
  const hintTimerRef = useRef<number | null>(null);
  const isRevealedRef = useRef<boolean>(isRevealed);

  // Purely tracks whether reveal transitioned from false -> true during this mount for flip CSS
  const prevRevealedRef = useRef<boolean>(isRevealed);
  const justTransitionedToOpen =
    !prevRevealedRef.current && isRevealed && badgeKind === 'hidden_revealed';

  const stopPeelAnim = useCallback(() => {
    if (animRafRef.current !== null) {
      window.cancelAnimationFrame(animRafRef.current);
      animRafRef.current = null;
    }
  }, []);

  const detachWindowListeners = useCallback(() => {
    if (windowListenersCleanupRef.current) {
      windowListenersCleanupRef.current();
      windowListenersCleanupRef.current = null;
    }
  }, []);

  const updatePeelPct = useCallback((nextPct: number) => {
    const clamped = Math.max(0, Math.min(100, nextPct));
    peelPctRef.current = clamped;
    setPeelPct(clamped);
  }, []);

  useEffect(() => {
    isRevealedRef.current = isRevealed;
    prevRevealedRef.current = isRevealed;
    if (!isRevealed) {
      detachWindowListeners();
      stopPeelAnim();
      dragStateRef.current = null;
      setIsDragging(false);
      updatePeelPct(0);
    } else {
      detachWindowListeners();
      stopPeelAnim();
      dragStateRef.current = null;
      setIsDragging(false);
      setShowTapHint(false);
    }
  }, [detachWindowListeners, isRevealed, stopPeelAnim, updatePeelPct]);

  useEffect(() => {
    return () => {
      detachWindowListeners();
      stopPeelAnim();
      if (hintTimerRef.current !== null) {
        window.clearTimeout(hintTimerRef.current);
        hintTimerRef.current = null;
      }
    };
  }, [detachWindowListeners, stopPeelAnim]);

  /** Smooth damped spring snap-back (`currentPct -> 0%`) when released below 70%. */
  const animateElasticSnapBack = useCallback(
    (fromPct: number) => {
      stopPeelAnim();
      if (fromPct <= 0.2) {
        updatePeelPct(0);
        return;
      }

      const startTime = performance.now();
      // Slightly faster for small peels, snappy ~290ms for deeper peels
      const durationMs = Math.max(190, Math.min(310, 175 + fromPct * 1.9));

      const step = (now: number) => {
        const t = Math.min(1, (now - startTime) / durationMs);
        // Underdamped elastic decay: pulls shut quickly with a subtle crisp settle at 0%
        const decay = Math.pow(1 - t, 2.35);
        const bounce = Math.cos(t * Math.PI * 1.5) * 0.08 * (1 - t);
        const nextVal = Math.max(0, fromPct * (decay + bounce));

        if (t >= 1 || nextVal <= 0.25) {
          updatePeelPct(0);
          animRafRef.current = null;
          return;
        }

        updatePeelPct(nextVal);
        animRafRef.current = window.requestAnimationFrame(step);
      };

      animRafRef.current = window.requestAnimationFrame(step);
    },
    [stopPeelAnim, updatePeelPct],
  );

  /** Brief corner-lift nudge (`0% -> 15% -> 0%`) + "밀어서 쪼이기" mini hint on single tap (<8px). */
  const triggerTapNudge = useCallback(
    (nx: number, ny: number) => {
      if (isRevealedRef.current) return;
      primeAudioOnGesture();
      stopPeelAnim();

      const cornerDir = resolveCornerHintDirection(nx, ny);
      setPeelDirection(cornerDir);
      playCardCarouselTick(0.42);

      setShowTapHint(true);
      if (hintTimerRef.current !== null) {
        window.clearTimeout(hintTimerRef.current);
      }
      hintTimerRef.current = window.setTimeout(() => {
        setShowTapHint(false);
        hintTimerRef.current = null;
      }, 1650);

      const startTime = performance.now();
      const liftMs = 125;
      const returnMs = 230;
      const peakPct = 15;

      const step = (now: number) => {
        const elapsed = now - startTime;
        if (elapsed < liftMs) {
          const t = elapsed / liftMs;
          // Smooth ease-out lift
          const eased = 1 - Math.pow(1 - t, 2.2);
          updatePeelPct(peakPct * eased);
          animRafRef.current = window.requestAnimationFrame(step);
          return;
        }

        const backT = Math.min(1, (elapsed - liftMs) / returnMs);
        const easedBack = Math.pow(1 - backT, 2.2);
        const nextVal = peakPct * easedBack;
        if (backT >= 1 || nextVal <= 0.2) {
          updatePeelPct(0);
          animRafRef.current = null;
          return;
        }

        updatePeelPct(nextVal);
        animRafRef.current = window.requestAnimationFrame(step);
      };

      animRafRef.current = window.requestAnimationFrame(step);
    },
    [stopPeelAnim, updatePeelPct],
  );

  const commitReveal = useCallback(() => {
    if (isRevealedRef.current) return;
    isRevealedRef.current = true;
    detachWindowListeners();
    stopPeelAnim();
    dragStateRef.current = null;
    setIsDragging(false);
    setShowTapHint(false);
    updatePeelPct(100);
    primeAudioOnGesture();
    playCardFlip();
    onReveal();
  }, [detachWindowListeners, onReveal, stopPeelAnim, updatePeelPct]);

  const applyPointerMove = useCallback(
    (clientX: number, clientY: number, eventStamp?: number) => {
      const ds = dragStateRef.current;
      if (isRevealedRef.current || !ds) return;
      if (eventStamp !== undefined && eventStamp === ds.lastMoveStamp) return;
      if (eventStamp !== undefined) {
        ds.lastMoveStamp = eventStamp;
      }

      const dx = clientX - ds.startX;
      const dy = clientY - ds.startY;
      const moveDist = Math.hypot(dx, dy);
      if (moveDist > ds.maxMove) {
        ds.maxMove = moveDist;
      }

      if (moveDist < 3) return;

      const resolvedDir =
        ds.lockedDirection ?? resolveCardPeelDirection(ds.nx, ds.ny, dx, dy);
      if (!ds.lockedDirection && moveDist >= CARD_PEEL_DIRECTION_LOCK_PX) {
        ds.lockedDirection = resolvedDir;
      }
      setPeelDirection(resolvedDir);

      const rect = surfaceRef.current?.getBoundingClientRect();
      // Full-peel distance tuned to ~155..174px (0.55~0.65x weighty squeeze feel)
      const fullTravelPx = rect
        ? Math.max(152, Math.min(174, Math.round(Math.max(rect.width * 0.52, rect.height * 1.45))))
        : 162;

      const nextPct = computeWeightedPeelPct(dx, dy, resolvedDir, fullTravelPx);
      updatePeelPct(nextPct);

      if (nextPct >= 8 && !ds.hasPlayedStartTick) {
        ds.hasPlayedStartTick = true;
        playCardCarouselTick(0.45);
      }

      if (nextPct >= CARD_PEEL_THRESHOLD_PCT && !ds.hasPlayedThresholdTick) {
        ds.hasPlayedThresholdTick = true;
        playCardCarouselTick(1.15);
      } else if (nextPct < CARD_PEEL_THRESHOLD_PCT - 8 && ds.hasPlayedThresholdTick) {
        ds.hasPlayedThresholdTick = false;
      }

      // Only auto-complete when dragged essentially all the way to the end (>= 96%)
      if (nextPct >= CARD_PEEL_AUTO_COMPLETE_PCT) {
        commitReveal();
      }
    },
    [commitReveal, updatePeelPct],
  );

  const finalizeGesture = useCallback(
    (cancelled: boolean) => {
      const ds = dragStateRef.current;
      if (!ds) return;
      const { maxMove, pointerId, nx, ny } = ds;
      dragStateRef.current = null;
      detachWindowListeners();

      const surfaceEl = surfaceRef.current;
      if (surfaceEl) {
        try {
          if (surfaceEl.hasPointerCapture?.(pointerId)) {
            surfaceEl.releasePointerCapture(pointerId);
          }
        } catch {
          // Ignore release errors on lost/synthetic capture
        }
      }

      setIsDragging(false);

      if (isRevealedRef.current) return;

      // Single tap (< 8px): NEVER reveal — show tactile corner nudge + "밀어서 쪼이기" mini hint
      if (!cancelled && maxMove < CARD_PEEL_TAP_MAX_PX) {
        triggerTapNudge(nx, ny);
        return;
      }

      // Release >= 70% commits full reveal; below 70% (or cancelled) snaps back elastically
      const currentPct = peelPctRef.current;
      if (!cancelled && currentPct >= CARD_PEEL_THRESHOLD_PCT) {
        commitReveal();
      } else {
        if (currentPct >= 14) {
          playCardCarouselTick(0.62);
        }
        animateElasticSnapBack(currentPct);
      }
    },
    [animateElasticSnapBack, commitReveal, detachWindowListeners, triggerTapNudge],
  );

  const handleTouchStart = () => {
    primeAudioOnGesture();
  };

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (isRevealedRef.current) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    primeAudioOnGesture();
    stopPeelAnim();

    if (dragStateRef.current) {
      finalizeGesture(true);
    }

    const rect = surfaceRef.current?.getBoundingClientRect();
    const nx = rect && rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
    const ny = rect && rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
    const pointerId = e.pointerId;

    dragStateRef.current = {
      pointerId,
      startX: e.clientX,
      startY: e.clientY,
      nx: Math.max(0, Math.min(1, nx)),
      ny: Math.max(0, Math.min(1, ny)),
      maxMove: 0,
      lastMoveStamp: -1,
      lockedDirection: null,
      hasPlayedStartTick: false,
      hasPlayedThresholdTick: false,
    };
    setShowTapHint(false);
    setIsDragging(true);
    updatePeelPct(0);

    try {
      e.currentTarget.setPointerCapture(pointerId);
    } catch {
      // Ignore capture failure on unsupported/synthetic events
    }

    const onWinMove = (ev: globalThis.PointerEvent) => {
      if (dragStateRef.current?.pointerId !== ev.pointerId) return;
      applyPointerMove(ev.clientX, ev.clientY, ev.timeStamp);
    };
    const onWinUp = (ev: globalThis.PointerEvent) => {
      if (dragStateRef.current?.pointerId !== ev.pointerId) return;
      finalizeGesture(false);
    };
    const onWinCancel = (ev: globalThis.PointerEvent) => {
      if (dragStateRef.current?.pointerId !== ev.pointerId) return;
      finalizeGesture(true);
    };
    const onWinBlur = () => {
      if (!dragStateRef.current) return;
      finalizeGesture(true);
    };

    window.addEventListener('pointermove', onWinMove, { passive: true });
    window.addEventListener('pointerup', onWinUp);
    window.addEventListener('pointercancel', onWinCancel);
    window.addEventListener('blur', onWinBlur);
    windowListenersCleanupRef.current = () => {
      window.removeEventListener('pointermove', onWinMove);
      window.removeEventListener('pointerup', onWinUp);
      window.removeEventListener('pointercancel', onWinCancel);
      window.removeEventListener('blur', onWinBlur);
    };
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current?.pointerId !== e.pointerId) return;
    applyPointerMove(e.clientX, e.clientY, e.timeStamp);
  };

  const handleLostPointerCapture = (e: PointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current?.pointerId !== e.pointerId) return;
    finalizeGesture(true);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (isRevealedRef.current) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      triggerTapNudge(0.85, 0.85);
    }
  };

  const effectivelyRevealed = isRevealed;
  const peelGeometry = useMemo(
    () => buildPeelVisualGeometry(peelPct, peelDirection),
    [peelPct, peelDirection],
  );
  const thresholdProgressPct = Math.min(
    100,
    Math.round((peelPct / CARD_PEEL_THRESHOLD_PCT) * 100),
  );
  const isReadyToCommit = peelPct >= CARD_PEEL_THRESHOLD_PCT;

  return (
    <div
      className={`rounded-xl border p-3 transition-all duration-300 ${
        effectivelyRevealed
          ? justTransitionedToOpen
            ? 'animate-peel-pop bg-[#11272c]/95 border-[#D4B982]/55'
            : badgeKind === 'my_hand'
              ? 'bg-[#0c2329]/90 border-emerald-400/35'
              : 'bg-[#081a20]/85 border-white/10'
          : isReadyToCommit
            ? 'bg-[#0a2328]/95 border-[#D4B982]/65 shadow-[0_8px_26px_rgba(212,185,130,0.2)]'
            : 'bg-[#081c22]/95 border-emerald-400/35 shadow-[0_8px_22px_rgba(0,0,0,0.4)]'
      }`}
    >
      {/* Header: Player Nickname, Role & Unified Visibility Reason Badge */}
      <div className="flex items-center justify-between gap-2 mb-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-xs sm:text-sm font-extrabold text-slate-50 truncate">
              {target.nickname}
            </span>
            <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-md bg-white/[0.05] border border-white/10 text-slate-300 shrink-0">
              {target.role_label}
            </span>
          </div>
        </div>

        {badgeKind === 'my_hand' ? (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/14 border border-emerald-400/35 text-[10px] font-extrabold text-emerald-200 shrink-0">
            <UserCheck className="w-3 h-3 text-emerald-300" />
            <span>내 패</span>
          </span>
        ) : badgeKind === 'showdown' ? (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/[0.05] border border-white/10 text-[10px] font-bold text-slate-300 shrink-0">
            <Eye className="w-3 h-3 text-slate-400" />
            <span>쇼다운 공개</span>
          </span>
        ) : badgeKind === 'hidden_revealed' ? (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#D4B982]/14 border border-[#D4B982]/40 text-[10px] font-extrabold text-[#f3e5c5] shrink-0">
            <span>🔓 공개됨</span>
          </span>
        ) : isReadyToCommit ? (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#D4B982]/20 border border-[#D4B982]/60 text-[10px] font-extrabold text-[#f3e5c5] shrink-0">
            <span>✨ 놓으면 공개!</span>
          </span>
        ) : isDragging && peelPct >= 4 ? (
          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-emerald-500/18 border border-emerald-400/45 text-[10px] font-extrabold text-emerald-100 shrink-0 tabular-nums">
            <span>쪼이는 중 {thresholdProgressPct}%</span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/16 border border-emerald-400/40 text-[10px] font-extrabold text-emerald-200 shrink-0 animate-pulse">
            <span>🔒 비공개 패 · 쪼이기</span>
          </span>
        )}
      </div>

      {/* Card Surface: Face-Up OR Interactive 8-Direction Weighted Squeeze / Peel */}
      {effectivelyRevealed ? (
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {target.hole_cards.map((code, idx) => (
              <PlayingCard
                key={`${target.seat}-${idx}-${code}`}
                code={code}
                size="md"
                deckColorMode={deckColorMode}
                animate={justTransitionedToOpen ? 'flip' : 'none'}
                animationDelayMs={justTransitionedToOpen ? idx * 90 : 0}
                highlight={justTransitionedToOpen ? 'winner' : 'none'}
              />
            ))}
          </div>

          <div className="flex-1 min-w-0 text-right">
            {target.final_hand_name ? (
              <span className="inline-block px-2.5 py-1 rounded-lg bg-emerald-500/14 border border-emerald-400/35 text-xs font-extrabold text-emerald-200">
                {target.final_hand_name}
              </span>
            ) : (
              <span className="text-[11px] font-semibold text-slate-400">프리플랍 승부</span>
            )}
          </div>
        </div>
      ) : (
        <div
          ref={surfaceRef}
          role="region"
          tabIndex={0}
          data-testid="card-peel-surface"
          data-peel-direction={peelDirection}
          data-peel-pct={Math.round(peelPct)}
          aria-label={`${target.nickname}의 숨겨진 패를 원하는 방향으로 밀어 쪼이기`}
          onTouchStart={handleTouchStart}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={() => finalizeGesture(false)}
          onPointerCancel={() => finalizeGesture(true)}
          onLostPointerCapture={handleLostPointerCapture}
          onDragStart={(e) => e.preventDefault()}
          onKeyDown={handleKeyDown}
          style={{ touchAction: 'none' }}
          className={`relative rounded-xl overflow-hidden select-none cursor-grab active:cursor-grabbing border bg-[#051216] p-2.5 transition-colors duration-150 ${
            isReadyToCommit ? 'border-[#D4B982]/75' : 'border-emerald-400/35'
          }`}
        >
          {/* Layer 1: Underlying Face-Up Real Cards (progressively revealed along peel axis) */}
          <div className="flex items-center justify-center gap-2.5 py-1">
            {target.hole_cards.map((code, idx) => (
              <PlayingCard
                key={`under-${target.seat}-${idx}-${code}`}
                code={code}
                size="md"
                deckColorMode={deckColorMode}
              />
            ))}
          </div>

          {/* Layer 1.5: Directional Crease Cast Shadow onto Uncovered Card Face */}
          {peelGeometry.shadowClipPath && (
            <div
              aria-hidden="true"
              data-testid="card-peel-shadow"
              style={{
                clipPath: peelGeometry.shadowClipPath,
                background: peelGeometry.shadowGradient,
              }}
              className="pointer-events-none absolute inset-0 z-[5]"
            />
          )}

          {/* Layer 2: Unpeeled v4 Card Back Cover (clipped dynamically along active 8-way fold line) */}
          <div
            data-testid="card-peel-cover"
            style={{
              clipPath: peelGeometry.coverClipPath,
            }}
            className="absolute inset-0 z-10 card-back-pattern flex flex-col items-center justify-center gap-1.5 px-3 border border-[#D4B982]/40 shadow-inner"
          >
            <div className="relative z-10 flex items-center gap-2 pointer-events-none">
              <PlayingCard variant="hidden" size="sm" />
              <PlayingCard variant="hidden" size="sm" />
            </div>

            <div
              className={`relative z-10 inline-flex items-center gap-1 px-2.5 py-0.5 rounded-lg border bg-[#061317]/90 border-emerald-400/40 text-[10.5px] font-bold text-emerald-100 shadow pointer-events-none transition-opacity duration-150 ${
                showTapHint || (isDragging && peelPct >= 4) ? 'opacity-0' : 'opacity-100'
              }`}
            >
              <Hand className="w-3 h-3 text-[#D4B982] shrink-0" />
              <span>원하는 방향으로 밀어 쪼이기</span>
            </div>

            {/* Tactile Progress Micro-Bar */}
            <div
              className={`relative z-10 w-32 h-1 rounded-full bg-[#041014] overflow-hidden pointer-events-none transition-opacity duration-150 ${
                showTapHint ? 'opacity-0' : 'opacity-100'
              }`}
            >
              <div
                style={{ width: `${thresholdProgressPct}%` }}
                className={`h-full rounded-full transition-[width] duration-75 ${
                  isReadyToCommit
                    ? 'bg-gradient-to-r from-[#D4B982] to-[#f3e5c5]'
                    : 'bg-gradient-to-r from-[#0B9668] via-[#10B981] to-[#D4B982]'
                }`}
              />
            </div>
          </div>

          {/* Layer 3: Curled-Over Back Flap (3D underside highlight & matte back pattern) */}
          {peelGeometry.flapClipPath && (
            <div
              aria-hidden="true"
              data-testid="card-peel-flap"
              style={{
                clipPath: peelGeometry.flapClipPath,
                backgroundImage: peelGeometry.flapGradient,
                boxShadow: 'inset 0 0 10px rgba(0, 0, 0, 0.55)',
              }}
              className="pointer-events-none absolute inset-0 z-20"
            />
          )}

          {/* Transient Single-Tap Mini Hint Pill ("밀어서 쪼이기") */}
          {showTapHint && (
            <div
              role="status"
              data-testid="card-peel-tap-hint"
              className="pointer-events-none absolute inset-x-0 bottom-2 z-30 flex justify-center animate-chat-bubble-in"
            >
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-[#061317]/95 border border-[#D4B982]/60 text-[10.5px] font-extrabold text-[#f3e5c5] shadow-[0_6px_18px_rgba(0,0,0,0.65)]">
                <Move className="w-3 h-3 text-[#D4B982] shrink-0" />
                <span>밀어서 쪼이기</span>
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
