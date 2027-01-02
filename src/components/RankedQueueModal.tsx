import { Loader2, Shield, ShieldCheck, Timer, X } from 'lucide-react';
import { MODE_LABELS } from '../constants/branding';
import type { RankedQueueViewState } from '../hooks/useHoldemRoom';
import {
  getRankedQueueStageMessage,
  RANKED_BEGINNER_SHIELD_GAMES,
} from '../lib/botEngine';
import { ArenaStageRings } from './ArenaStageRings';

interface RankedQueueModalProps {
  queue: RankedQueueViewState;
  rankedGamesPlayed?: number;
  onCancel: () => Promise<void>;
}

function formatElapsedClock(seconds: number): string {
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
  const stageText = getRankedQueueStageMessage(elapsedSec, queue.isEntering);
  const shieldRemaining = Math.max(0, RANKED_BEGINNER_SHIELD_GAMES - rankedGamesPlayed);

  return (
    <div
      className="fixed inset-0 z-50 isolate flex items-center justify-center bg-[#061317]/92 backdrop-blur-md p-4 pb-[var(--safe-bottom-netlify)] overflow-hidden"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ranked-queue-modal-title"
    >
      {/* Dedicated Non-Interactive Concentric Arena Rings behind Matchmaking Stage */}
      <ArenaStageRings variant="modal" />

      <div className="relative z-10 w-full max-w-sm rounded-2xl arena-elevated shadow-[0_24px_64px_rgba(0,0,0,0.75)] overflow-hidden">
        {/* Subtle Deep Teal + Emerald Arena Spotlight Header Glow */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-28 bg-[radial-gradient(ellipse_80%_75%_at_50%_0%,rgba(16,185,129,0.22),transparent_75%)]"
        />

        <div className="relative p-5 space-y-4">
          {/* Header */}
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-3">
              <div className="relative w-10 h-10 flex items-center justify-center shrink-0">
                <span
                  aria-hidden="true"
                  className="arena-emerald-pulse absolute inset-0 rounded-xl border border-emerald-400/60 bg-emerald-500/15"
                />
                <span className="relative w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-400/45 flex items-center justify-center">
                  <Shield className="w-5 h-5 text-emerald-300" />
                </span>
              </div>
              <div>
                <span className="inline-block text-[10px] font-extrabold tracking-wider px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 border border-emerald-400/30">
                  {MODE_LABELS.ranked} · 6-MAX
                </span>
                <h2
                  id="ranked-queue-modal-title"
                  className="text-base font-extrabold text-slate-50 mt-1 leading-tight"
                >
                  {queue.isEntering ? '매칭 완료' : '랭크전 매칭 중'}
                </h2>
              </div>
            </div>

            <button
              type="button"
              disabled={queue.isSubmitting || queue.isEntering}
              onClick={() => void onCancel()}
              aria-label="매칭 취소"
              className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white flex items-center justify-center disabled:opacity-40 touch-manipulation transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Elapsed Clock + Emerald Pulse Radar Indicator */}
          <div className="rounded-xl arena-inset p-4 text-center space-y-3">
            <div className="flex items-center justify-center gap-2 text-emerald-300">
              <Timer className="w-5 h-5 shrink-0 text-[#D4B982]" />
              <span className="text-3xl font-mono font-black tracking-tight tabular-nums text-slate-50">
                {formatElapsedClock(elapsedSec)}
              </span>
            </div>

            {/* Indeterminate Emerald Pulse Bar */}
            <div className="max-w-[220px] mx-auto">
              <div className="h-1.5 w-full rounded-full bg-[#041014] border border-white/[0.06] overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-500 ${
                    queue.isEntering
                      ? 'w-full bg-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.65)]'
                      : 'w-2/3 mx-auto bg-gradient-to-r from-transparent via-emerald-400 to-transparent animate-pulse'
                  }`}
                />
              </div>
            </div>

            <div className="flex items-center justify-center gap-1.5 text-xs font-semibold text-emerald-200 min-h-[20px]">
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0 text-emerald-400" />
              <span>{stageText}</span>
            </div>
          </div>

          {/* Beginner 3-Game Shield Indicator */}
          {shieldRemaining > 0 && (
            <div className="rounded-xl bg-emerald-500/12 border border-emerald-400/30 px-3 py-2 flex items-center justify-center gap-1.5 text-[11px] font-bold text-emerald-200">
              <ShieldCheck className="w-4 h-4 text-emerald-300 shrink-0" />
              <span>
                초심자 보호막 적용 중 · 남은 판수 {shieldRemaining}/{RANKED_BEGINNER_SHIELD_GAMES}
              </span>
            </div>
          )}

          <div className="text-[11px] text-center text-slate-400">
            1,000칩 · 블라인드 5/10 시작 · 턴 25초
          </div>

          {/* Clean Cancel Button */}
          <button
            type="button"
            disabled={queue.isSubmitting || queue.isEntering}
            onClick={() => void onCancel()}
            className="w-full min-h-[46px] py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.11] border border-white/12 text-slate-100 font-bold text-sm active:scale-[0.98] disabled:opacity-50 touch-manipulation transition"
          >
            {queue.isEntering
              ? '테이블로 이동 중...'
              : queue.isSubmitting
                ? '취소 처리 중...'
                : '매칭 취소'}
          </button>
        </div>
      </div>
    </div>
  );
}
