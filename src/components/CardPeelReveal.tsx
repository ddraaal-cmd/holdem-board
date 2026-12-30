import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Eye, Hand, UserCheck } from 'lucide-react';
import {
  CARD_PEEL_REVEAL_THRESHOLD_PCT,
  type CardPeelBadgeKind,
  computeCardPeelProgressPct,
  type GodEyePeelTarget,
} from '../lib/godEyeService';
import type { DeckColorMode } from '../lib/uiPrefs';
import { playDealCommunity } from '../utils/soundEngine';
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

function buildPeelCoverClipPath(peelPct: number): string {
  const clamped = Math.max(0, Math.min(100, peelPct));
  if (clamped <= 0) {
    return 'polygon(0% 0%, 100% 0%, 100% 100%, 0% 100%)';
  }
  const cut = clamped * 1.45;
  if (cut <= 100) {
    return `polygon(${cut}% 0%, 100% 0%, 100% 100%, 0% 100%, 0% ${cut}%)`;
  }
  const tail = Math.min(100, cut - 100);
  return `polygon(100% ${tail}%, 100% 100%, ${tail}% 100%)`;
}

export function CardPeelReveal({
  target,
  isRevealed,
  badgeKind,
  deckColorMode,
  onReveal,
}: CardPeelRevealProps) {
  // Strictly transient drag gesture state — ZERO duplicate local reveal state!
  const [peelPct, setPeelPct] = useState(0);
  const [isDragging, setIsDragging] = useState(false);

  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{ x: number; y: number; maxMove: number; pointerId: number } | null>(
    null,
  );
  // Purely tracks whether reveal transitioned from false -> true during this mount for flip CSS
  const prevRevealedRef = useRef<boolean>(isRevealed);
  const justTransitionedToOpen = !prevRevealedRef.current && isRevealed && badgeKind === 'hidden_revealed';

  useEffect(() => {
    prevRevealedRef.current = isRevealed;
    if (!isRevealed) {
      dragStartRef.current = null;
      setIsDragging(false);
      setPeelPct(0);
    }
  }, [isRevealed]);

  const effectivelyRevealed = isRevealed;

  const commitReveal = () => {
    if (effectivelyRevealed) return;
    dragStartRef.current = null;
    setIsDragging(false);
    setPeelPct(100);
    playDealCommunity('river');
    onReveal();
  };

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (effectivelyRevealed) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore capture failure on unsupported browsers
    }
    dragStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      maxMove: 0,
      pointerId: e.pointerId,
    };
    setIsDragging(true);
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (effectivelyRevealed || !dragStartRef.current) return;
    if (dragStartRef.current.pointerId !== e.pointerId) return;

    const dx = e.clientX - dragStartRef.current.x;
    const dy = e.clientY - dragStartRef.current.y;
    const moveDist = Math.hypot(dx, dy);
    if (moveDist > dragStartRef.current.maxMove) {
      dragStartRef.current.maxMove = moveDist;
    }

    const rect = surfaceRef.current?.getBoundingClientRect();
    const span = rect ? Math.max(90, Math.min(150, Math.max(rect.width, rect.height) * 0.85)) : 120;
    const nextPct = computeCardPeelProgressPct(dx, dy, span);
    setPeelPct(nextPct);

    // Trigger instant crisp reveal once drag crosses 55% threshold
    if (nextPct >= CARD_PEEL_REVEAL_THRESHOLD_PCT) {
      dragStartRef.current = null;
      commitReveal();
    }
  };

  const handlePointerUpOrCancel = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragStartRef.current) return;
    const { maxMove, pointerId } = dragStartRef.current;
    dragStartRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(pointerId)) {
        e.currentTarget.releasePointerCapture(pointerId);
      }
    } catch {
      // Ignore release errors
    }

    if (effectivelyRevealed) return;

    // Gentle tap/click fallback (<10px movement) flips card cleanly for effortless UX
    if (e.type === 'pointerup' && maxMove < 10) {
      commitReveal();
      return;
    }

    if (peelPct >= CARD_PEEL_REVEAL_THRESHOLD_PCT) {
      commitReveal();
    } else {
      // Elastic snap-back when released before 55%
      setIsDragging(false);
      setPeelPct(0);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (effectivelyRevealed) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      commitReveal();
    }
  };

  return (
    <div
      className={`rounded-2xl border p-3 transition-all duration-300 ${
        effectivelyRevealed
          ? justTransitionedToOpen
            ? 'animate-peel-pop bg-gradient-to-br from-slate-900 via-indigo-950/55 to-slate-950 border-amber-400/60'
            : badgeKind === 'my_hand'
              ? 'bg-slate-900/95 border-emerald-500/40'
              : 'bg-slate-900/90 border-slate-700/80'
          : 'bg-gradient-to-br from-slate-950 via-indigo-950/45 to-slate-900 border-cyan-400/45 shadow-lg shadow-cyan-950/35'
      }`}
    >
      {/* Header: Player Nickname, Role & Unified Visibility Reason Badge */}
      <div className="flex items-center justify-between gap-2 mb-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-xs sm:text-sm font-black text-slate-50 truncate">
              {target.nickname}
            </span>
            <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-md bg-slate-800/90 border border-slate-700/80 text-slate-300 shrink-0">
              {target.role_label}
            </span>
          </div>
        </div>

        {badgeKind === 'my_hand' ? (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/50 text-[10px] font-extrabold text-emerald-200 shrink-0">
            <UserCheck className="w-3 h-3 text-emerald-300" />
            <span>내 패</span>
          </span>
        ) : badgeKind === 'showdown' ? (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-800 border border-slate-700 text-[10px] font-bold text-slate-300 shrink-0">
            <Eye className="w-3 h-3 text-slate-400" />
            <span>쇼다운 공개</span>
          </span>
        ) : badgeKind === 'hidden_revealed' ? (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-400/15 border border-amber-400/50 text-[10px] font-extrabold text-amber-200 shrink-0">
            <span>🔓 공개됨</span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-cyan-500/15 border border-cyan-400/50 text-[10px] font-extrabold text-cyan-200 shrink-0 animate-pulse">
            <span>🔒 비공개 패 · 쪼이기</span>
          </span>
        )}
      </div>

      {/* Card Surface: Face-Up OR Interactive Drag/Tap Card Peeling */}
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
              <span className="inline-block px-2.5 py-1 rounded-xl bg-emerald-500/15 border border-emerald-400/45 text-xs font-extrabold text-emerald-200">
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
          role="button"
          tabIndex={0}
          aria-label={`${target.nickname}의 숨겨진 패를 드래그하거나 탭해서 공개하기`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUpOrCancel}
          onPointerCancel={handlePointerUpOrCancel}
          onKeyDown={handleKeyDown}
          style={{ touchAction: 'none' }}
          className="relative rounded-2xl overflow-hidden select-none cursor-grab active:cursor-grabbing border border-cyan-400/40 bg-slate-950/90 p-2.5"
        >
          {/* Underlying Face-Up Real Cards (progressively uncovered as user drags!) */}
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

          {/* Interactive Peelable Back Cover Layer */}
          <div
            style={{
              clipPath: buildPeelCoverClipPath(peelPct),
              transition: isDragging
                ? 'none'
                : 'clip-path 240ms cubic-bezier(0.34, 1.56, 0.64, 1)',
            }}
            className="absolute inset-0 card-back-pattern flex flex-col items-center justify-center gap-1.5 px-3 border border-indigo-400/45 shadow-inner"
          >
            {/* Subtle corner curl highlight line while peeling */}
            {peelPct > 2 && (
              <div
                aria-hidden="true"
                style={{
                  background:
                    'linear-gradient(135deg, rgba(251,191,36,0.42) 0%, rgba(56,189,248,0.22) 35%, transparent 62%)',
                }}
                className="absolute inset-0 pointer-events-none"
              />
            )}

            <div className="relative z-10 flex items-center gap-2">
              <PlayingCard variant="hidden" size="sm" />
              <PlayingCard variant="hidden" size="sm" />
            </div>

            <div className="relative z-10 inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-slate-950/85 border border-cyan-400/50 text-[10.5px] font-extrabold text-cyan-200 shadow">
              <Hand className="w-3 h-3 text-amber-300 shrink-0" />
              <span>
                {peelPct > 5
                  ? `쪼이는 중... ${Math.min(100, Math.round((peelPct / CARD_PEEL_REVEAL_THRESHOLD_PCT) * 100))}%`
                  : '아래·옆으로 밀어 쪼이기 · 또는 탭'}
              </span>
            </div>

            {/* Tactile Progress Micro-Bar */}
            <div className="relative z-10 w-32 h-1 rounded-full bg-slate-800/90 overflow-hidden">
              <div
                style={{
                  width: `${Math.min(100, Math.round((peelPct / CARD_PEEL_REVEAL_THRESHOLD_PCT) * 100))}%`,
                }}
                className="h-full rounded-full bg-gradient-to-r from-cyan-400 via-amber-300 to-emerald-400 transition-[width] duration-75"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
