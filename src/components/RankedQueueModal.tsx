import { Loader2, Shield, ShieldCheck, Timer, X } from 'lucide-react';
import { MODE_LABELS } from '../constants/branding';
import type { RankedQueueViewState } from '../hooks/useHoldemRoom';
import {
  getRankedQueueStageMessage,
  RANKED_BEGINNER_SHIELD_GAMES,
  RANKED_MATCHMAKING_MAX_WAIT_SECONDS,
} from '../lib/botEngine';

interface RankedQueueModalProps {
  queue: RankedQueueViewState;
  rankedGamesPlayed?: number;
  onCancel: () => Promise<void>;
}

function formatQueueClock(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function RankedQueueModal({
  queue,
  rankedGamesPlayed = 0,
  onCancel,
}: RankedQueueModalProps) {
  if (!queue.isOpen) return null;

  const elapsedSec = Math.max(0, Math.floor(queue.waitSeconds));
  const displayClockSec = Math.min(elapsedSec, RANKED_MATCHMAKING_MAX_WAIT_SECONDS);
  const progressPct = Math.min(
    100,
    Math.round((elapsedSec / RANKED_MATCHMAKING_MAX_WAIT_SECONDS) * 100),
  );
  const stageText = getRankedQueueStageMessage(elapsedSec);
  const shieldRemaining = Math.max(0, RANKED_BEGINNER_SHIELD_GAMES - rankedGamesPlayed);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 pb-[calc(4rem+env(safe-area-inset-bottom))]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ranked-queue-modal-title"
    >
      <div className="w-full max-w-sm rounded-3xl bg-gradient-to-b from-slate-900 via-slate-900 to-emerald-950/90 border border-amber-400/50 p-5 shadow-2xl shadow-black/80 space-y-4">
        {/* Header */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-2xl bg-amber-400/15 border border-amber-400/45 flex items-center justify-center shrink-0">
              <Shield className="w-5 h-5 text-amber-300 animate-pulse" />
            </div>
            <div>
              <span className="inline-block text-[10px] font-extrabold tracking-wider px-1.5 py-0.5 rounded bg-amber-400/20 text-amber-300 border border-amber-400/35">
                {MODE_LABELS.ranked} · 6-MAX
              </span>
              <h2
                id="ranked-queue-modal-title"
                className="text-base font-extrabold text-slate-50 mt-0.5"
              >
                공식 랭크 매칭 중
              </h2>
            </div>
          </div>

          <button
            type="button"
            disabled={queue.isSubmitting}
            onClick={() => void onCancel()}
            aria-label="매칭 취소"
            className="p-1.5 rounded-xl bg-slate-800/80 text-slate-400 hover:text-slate-200 disabled:opacity-40 touch-manipulation"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Elapsed Timer (0:00 ~ 0:20) & Expanding Matchmaking Stage Label */}
        <div className="rounded-2xl bg-slate-950/80 border border-emerald-700/45 p-4 text-center space-y-3">
          <div className="flex items-center justify-center gap-2 text-amber-300">
            <Timer className="w-5 h-5 shrink-0" />
            <span className="text-3xl font-mono font-black tracking-tight tabular-nums">
              {formatQueueClock(displayClockSec)}
            </span>
          </div>

          {/* Smooth 20-second expanding search progress bar */}
          <div className="max-w-[240px] mx-auto space-y-1">
            <div className="h-2 w-full rounded-full bg-slate-800 border border-slate-700/80 overflow-hidden">
              <div
                className="h-full rounded-full bg-gradient-to-r from-emerald-500 via-teal-400 to-amber-300 transition-[width] duration-500 ease-out"
                style={{ width: `${Math.max(5, progressPct)}%` }}
              />
            </div>
          </div>

          <div className="flex items-center justify-center gap-1.5 text-xs font-semibold text-emerald-200 min-h-[20px]">
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0 text-amber-300" />
            <span>{stageText}</span>
          </div>
        </div>

        {/* Beginner 3-Game Shield Active Indicator */}
        {shieldRemaining > 0 && (
          <div className="rounded-2xl bg-teal-500/15 border border-teal-400/45 px-3 py-2 flex items-center justify-center gap-1.5 text-[11px] font-extrabold text-teal-200">
            <ShieldCheck className="w-4 h-4 text-teal-300 shrink-0" />
            <span>
              초심자 보호막 적용 중 · 남은 판수 {shieldRemaining}/{RANKED_BEGINNER_SHIELD_GAMES}
            </span>
          </div>
        )}

        <div className="text-[11px] text-center text-slate-400 leading-relaxed">
          전원 1,000칩 · 블라인드 5/10 시작 · 25초 턴 타이머 자동 적용
        </div>

        {/* Cancel Button */}
        <button
          type="button"
          disabled={queue.isSubmitting}
          onClick={() => void onCancel()}
          className="w-full min-h-[48px] py-3 rounded-2xl bg-slate-800 hover:bg-slate-700 border border-slate-600/80 text-slate-100 font-bold text-sm active:scale-[0.98] disabled:opacity-50 touch-manipulation transition"
        >
          {queue.isSubmitting ? '취소 처리 중...' : '매칭 취소'}
        </button>
      </div>
    </div>
  );
}
