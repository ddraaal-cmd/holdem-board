import { Info, Loader2, Shield, Timer, Users, X } from 'lucide-react';
import { MODE_LABELS } from '../constants/branding';
import type { RankedQueueViewState } from '../hooks/useHoldemRoom';

interface RankedQueueModalProps {
  queue: RankedQueueViewState;
  onCancel: () => Promise<void>;
}

function formatWaitTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return mins > 0 ? `${mins}분 ${secs.toString().padStart(2, '0')}초` : `${secs}초`;
}

export function RankedQueueModal({ queue, onCancel }: RankedQueueModalProps) {
  if (!queue.isOpen) return null;

  const filledSlots = Math.max(1, Math.min(6, queue.activeCount));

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
                공식 랭크 매칭 대기 중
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

        {/* Live Active Player Counter (N / 6명) */}
        <div className="rounded-2xl bg-slate-950/80 border border-emerald-700/45 p-4 text-center space-y-3">
          <div className="flex items-center justify-center gap-2 text-amber-300">
            <Users className="w-5 h-5" />
            <span className="text-3xl font-mono font-black tracking-tight">
              {filledSlots} <span className="text-slate-500 text-xl">/ 6명</span>
            </span>
          </div>

          {/* 6 Seat Progress Dots */}
          <div className="grid grid-cols-6 gap-1.5 max-w-[220px] mx-auto">
            {Array.from({ length: 6 }, (_, idx) => {
              const isFilled = idx < filledSlots;
              return (
                <div
                  key={`queue-slot-${idx}`}
                  className={`h-2.5 rounded-full transition-all duration-300 ${
                    isFilled
                      ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.6)]'
                      : 'bg-slate-800 border border-slate-700'
                  }`}
                />
              );
            })}
          </div>

          <div className="flex items-center justify-center gap-1.5 text-xs font-semibold text-emerald-300">
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            <span>6명이 모이면 즉시 테이블로 입장합니다</span>
          </div>
        </div>

        {/* Elapsed Time & Match Info */}
        <div className="flex items-center justify-between rounded-2xl bg-slate-950/60 border border-slate-800 px-3.5 py-2.5 text-xs">
          <span className="inline-flex items-center gap-1.5 text-slate-400">
            <Timer className="w-3.5 h-3.5 text-amber-300" />
            대기 경과 시간
          </span>
          <span className="font-mono font-bold text-slate-100">
            {formatWaitTime(queue.waitSeconds)}
          </span>
        </div>

        <div className="space-y-1.5 text-center">
          <div className="text-[11px] text-slate-400 leading-relaxed">
            전원 1,000칩 · 블라인드 5/10 시작 · 25초 턴 타이머 자동 적용
          </div>
          <div className="rounded-xl bg-slate-950/60 border border-slate-800/80 px-2.5 py-1.5 flex items-start gap-1.5 text-left text-[10px] text-slate-400 leading-snug">
            <Info className="w-3 h-3 text-slate-500 shrink-0 mt-0.5" />
            <span>
              20초 내 인원 미달 시 실력 구간에 맞는 아레나 AI가 합류하며, AI는 리더보드에 집계되지
              않습니다.
            </span>
          </div>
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
