import { useEffect } from 'react';
import { Crown, Sparkles, X } from 'lucide-react';
import { getTierProgress, TIER_BANDS } from '../constants/badges';
import { TierEmblem } from './TierEmblem';

interface TierProgressBarProps {
  lp: number;
  className?: string;
}

/**
 * Compact next-tier LP promotion progress bar for Badge Collection & Tier Guide modals.
 * Unified under Deep Teal + Emerald / Champagne Gold Mind Sports palette.
 */
export function TierProgressBar({ lp, className = '' }: TierProgressBarProps) {
  const info = getTierProgress(lp);

  return (
    <div className={`space-y-1 ${className}`}>
      <div className="flex items-center justify-between gap-2 text-[10.5px]">
        <span
          className={`font-bold truncate ${
            info.isMaxTier ? 'text-[#D4B982] inline-flex items-center gap-1' : 'text-slate-300'
          }`}
        >
          {info.isMaxTier && <Crown className="w-3 h-3 text-[#D4B982] shrink-0" />}
          <span className="truncate">{info.label}</span>
        </span>
        <span
          className={`font-mono font-extrabold text-[10px] shrink-0 ${
            info.isMaxTier ? 'text-[#D4B982]' : 'text-emerald-300'
          }`}
        >
          {info.isMaxTier ? 'MAX' : `${info.progressPercent}%`}
        </span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-[#041014] border border-white/[0.07] overflow-hidden">
        <div
          className={`h-full rounded-full transition-all duration-300 ${
            info.isMaxTier
              ? 'bg-gradient-to-r from-[#9E7F40] to-[#D4B982]'
              : 'bg-gradient-to-r from-[#0B9668] via-[#10B981] to-[#34D399]'
          }`}
          style={{ width: `${info.progressPercent}%` }}
        />
      </div>
    </div>
  );
}

interface TierGuideModalProps {
  isOpen: boolean;
  currentLp: number;
  onClose: () => void;
}

const DESCENDING_TIERS = [...TIER_BANDS].reverse();

/**
 * Compact single-screen Mind Sports modal displaying all 6 Trump Card Tiers & exact LP ranges.
 * Layers cleanly at z-[60] so it can open seamlessly from Leaderboard, Badge Collection, or Lobby.
 */
export function TierGuideModal({ isOpen, currentLp, onClose }: TierGuideModalProps) {
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const progress = getTierProgress(currentLp);

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[#020a0d]/84 backdrop-blur-sm px-3.5 py-4 pb-[var(--safe-bottom-netlify)] sm:pb-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="tier-guide-modal-title"
    >
      <div
        className="w-full max-w-sm rounded-2xl arena-elevated shadow-[0_24px_64px_rgba(0,0,0,0.78)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Compact Header */}
        <div className="px-4 pt-3.5 pb-2.5 border-b border-white/10 bg-[#061317]/65 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-8 h-8 rounded-lg bg-[#D4B982]/14 border border-[#D4B982]/35 flex items-center justify-center shrink-0">
              <Sparkles className="w-4 h-4 text-[#D4B982]" />
            </span>
            <div className="min-w-0">
              <h2
                id="tier-guide-modal-title"
                className="text-sm sm:text-base font-extrabold text-slate-50 leading-tight"
              >
                트럼프 티어 LP 기준표
              </h2>
              <p className="text-[10.5px] text-slate-400 mt-0.5 truncate">
                내 현재 LP:{' '}
                <strong className="font-mono text-[#D4B982]">
                  {progress.safeLp.toLocaleString()} LP
                </strong>{' '}
                ({progress.currentTier.title})
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="닫기"
            className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white flex items-center justify-center active:scale-95 touch-manipulation transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* All 6 Tiers (Highest Royal -> 10) */}
        <div className="px-3.5 py-3 space-y-1.5">
          {DESCENDING_TIERS.map((tier) => {
            const isCurrent = tier.key === progress.currentTier.key;
            const isRoyal = tier.key === 'royal';
            const isQueenCutoff = tier.key === 'queen';

            return (
              <div
                key={tier.key}
                className={`rounded-xl border px-2.5 py-2 flex items-center justify-between gap-2 transition ${
                  isCurrent
                    ? 'bg-emerald-500/14 border-emerald-400/45'
                    : isRoyal
                      ? 'bg-[#D4B982]/[0.06] border-[#D4B982]/25'
                      : 'bg-[#061317]/65 border-white/[0.08]'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <TierEmblem lp={tier.minLp} size="sm" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span
                        className={`text-xs sm:text-[13px] font-extrabold leading-tight ${
                          isCurrent
                            ? 'text-emerald-200'
                            : isRoyal
                              ? 'text-[#D4B982]'
                              : 'text-slate-100'
                        }`}
                      >
                        {isRoyal ? '♛ Royal' : tier.title}
                      </span>
                      {isCurrent && (
                        <span className="px-1.5 py-[1px] rounded-md bg-emerald-500/20 border border-emerald-400/40 text-[9px] font-extrabold text-emerald-200 shrink-0">
                          현재 티어
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1 mt-0.5 flex-wrap">
                      <span className="text-[10px] text-slate-400">{tier.subtitle}</span>
                      {tier.note && (
                        <span
                          className={`text-[9px] font-bold px-1.5 py-[1px] rounded-md border ${
                            isQueenCutoff
                              ? 'bg-[#D4B982]/14 border-[#D4B982]/35 text-[#D4B982]'
                              : 'bg-white/[0.05] border-white/10 text-slate-300'
                          }`}
                        >
                          {tier.note}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <span
                  className={`text-[11px] font-mono font-extrabold whitespace-nowrap shrink-0 ${
                    isCurrent || isRoyal ? 'text-[#D4B982]' : 'text-slate-200'
                  }`}
                >
                  {tier.rangeLabel}
                </span>
              </div>
            );
          })}

          {/* Inline Promotion Gauge at Bottom of Guide */}
          <div className="pt-1.5">
            <div className="rounded-xl arena-inset px-3 py-2">
              <TierProgressBar lp={progress.safeLp} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
