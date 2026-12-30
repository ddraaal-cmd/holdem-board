import { useEffect } from 'react';
import { Crown, Sparkles, X } from 'lucide-react';
import { getTierProgress, TIER_BANDS } from '../constants/badges';
import { TierEmblem } from './TierEmblem';

interface TierProgressBarProps {
  lp: number;
  className?: string;
}

/**
 * Compact next-tier LP promotion progress bar for Profile Bar & Badge Collection Header.
 * Never used on in-game table seats (which intentionally hide exact LP).
 */
export function TierProgressBar({ lp, className = '' }: TierProgressBarProps) {
  const info = getTierProgress(lp);

  return (
    <div className={`space-y-1 ${className}`}>
      <div className="flex items-center justify-between gap-2 text-[10.5px]">
        <span
          className={`font-bold truncate ${
            info.isMaxTier ? 'text-amber-300 inline-flex items-center gap-1' : 'text-slate-300'
          }`}
        >
          {info.isMaxTier && <Crown className="w-3 h-3 text-amber-300 shrink-0" />}
          <span className="truncate">{info.label}</span>
        </span>
        <span className="font-mono font-extrabold text-[10px] text-amber-300/90 shrink-0">
          {info.isMaxTier ? 'MAX' : `${info.progressPercent}%`}
        </span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-slate-950/90 border border-slate-800/80 overflow-hidden">
        <div
          className={`h-full rounded-full transition-all duration-300 ${info.currentTier.barFillClass}`}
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
 * Compact single-screen dark poker modal displaying all 6 Trump Card Tiers & exact LP ranges.
 * Layers cleanly at z-[60] so it can open seamlessly from Leaderboard or Badge Collection modals.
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
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 backdrop-blur-sm px-3.5 py-4 pb-[calc(3.75rem+env(safe-area-inset-bottom))] sm:pb-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="tier-guide-modal-title"
    >
      <div
        className="w-full max-w-sm rounded-3xl bg-[#091521] border border-amber-400/50 shadow-2xl shadow-black/90 overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Compact Header */}
        <div className="px-4 pt-3.5 pb-2.5 border-b border-slate-800/90 bg-gradient-to-b from-emerald-950/70 to-[#091521] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-8 h-8 rounded-xl bg-amber-400/15 border border-amber-400/45 flex items-center justify-center shrink-0">
              <Sparkles className="w-4 h-4 text-amber-300" />
            </span>
            <div className="min-w-0">
              <h2
                id="tier-guide-modal-title"
                className="text-sm sm:text-base font-black text-slate-50 leading-tight"
              >
                트럼프 티어 LP 기준표
              </h2>
              <p className="text-[10.5px] text-slate-400 mt-0.5 truncate">
                내 현재 LP:{' '}
                <strong className="font-mono text-amber-300">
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
            className="p-1.5 rounded-xl bg-slate-900 border border-slate-700 text-slate-400 hover:text-slate-200 touch-manipulation shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* All 6 Tiers (Compact single-view list, highest Royal -> 10) */}
        <div className="px-3.5 py-3 space-y-1.5">
          {DESCENDING_TIERS.map((tier) => {
            const isCurrent = tier.key === progress.currentTier.key;
            const isQueenCutoff = tier.key === 'queen';

            return (
              <div
                key={tier.key}
                className={`rounded-2xl border px-2.5 py-2 flex items-center justify-between gap-2 transition ${
                  isCurrent
                    ? 'bg-gradient-to-r from-emerald-950/90 via-slate-900 to-amber-950/45 border-amber-400/80 shadow-md shadow-amber-950/40'
                    : 'bg-slate-950/75 border-slate-800/90'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <TierEmblem lp={tier.minLp} size="sm" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span
                        className={`text-xs sm:text-[13px] font-black leading-tight ${
                          isCurrent ? 'text-amber-200' : 'text-slate-100'
                        }`}
                      >
                        {tier.key === 'royal' ? '♛ Royal' : tier.title}
                      </span>
                      {isCurrent && (
                        <span className="px-1.5 py-[1px] rounded-full bg-emerald-500/25 border border-emerald-400/65 text-[9px] font-extrabold text-emerald-200 shrink-0">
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
                              ? 'bg-amber-400/15 border-amber-400/45 text-amber-200'
                              : 'bg-slate-800/90 border-slate-700 text-slate-300'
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
                    isCurrent ? 'text-amber-300' : 'text-slate-200'
                  }`}
                >
                  {tier.rangeLabel}
                </span>
              </div>
            );
          })}

          {/* Inline Promotion Gauge at Bottom of Guide */}
          <div className="pt-1.5">
            <div className="rounded-2xl bg-slate-950/80 border border-slate-800/90 px-3 py-2">
              <TierProgressBar lp={progress.safeLp} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
