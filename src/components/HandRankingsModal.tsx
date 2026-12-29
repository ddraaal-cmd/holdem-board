import { useEffect } from 'react';
import { BookOpen, Info, Sparkles, X } from 'lucide-react';
import type { DeckColorMode } from '../lib/uiPrefs';
import { PlayingCard } from './PlayingCard';

interface HandRankingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  deckColorMode: DeckColorMode;
  /** Online mode only: highlights the player's current evaluated hand rank (0..9) */
  currentHandRank: number | null;
}

interface HandRankingEntry {
  order: number;
  rank: number; // matches HandRank 0..9 in src/lib/poker/types.ts
  name: string;
  description: string;
  cards: [string, string, string, string, string];
}

const HAND_RANKINGS: readonly HandRankingEntry[] = [
  {
    order: 1,
    rank: 9,
    name: '로얄 스트레이트 플러시',
    description: '같은 무늬로 10·J·Q·K·A가 모인 최강 족보',
    cards: ['As', 'Ks', 'Qs', 'Js', 'Ts'],
  },
  {
    order: 2,
    rank: 8,
    name: '스트레이트 플러시',
    description: '같은 무늬로 숫자 5장이 연속되는 조합',
    cards: ['9h', '8h', '7h', '6h', '5h'],
  },
  {
    order: 3,
    rank: 7,
    name: '포카드',
    description: '같은 숫자 카드 4장 + 나머지 1장',
    cards: ['Kd', 'Kh', 'Ks', 'Kc', '9d'],
  },
  {
    order: 4,
    rank: 6,
    name: '풀하우스',
    description: '같은 숫자 3장(트리플) + 같은 숫자 2장(원페어)',
    cards: ['As', 'Ah', 'Ad', 'Kc', 'Kd'],
  },
  {
    order: 5,
    rank: 5,
    name: '플러시',
    description: '숫자 상관없이 같은 무늬 카드 5장',
    cards: ['Ad', 'Jd', '8d', '5d', '2d'],
  },
  {
    order: 6,
    rank: 4,
    name: '스트레이트',
    description: '무늬 상관없이 숫자 5장이 연속되는 조합',
    cards: ['Ts', '9d', '8h', '7c', '6s'],
  },
  {
    order: 7,
    rank: 3,
    name: '트리플',
    description: '같은 숫자 카드 3장이 모인 조합',
    cards: ['Qh', 'Qs', 'Qd', '8c', '4h'],
  },
  {
    order: 8,
    rank: 2,
    name: '투페어',
    description: '같은 숫자 2장이 서로 다른 두 쌍',
    cards: ['Js', 'Jd', '7h', '7c', 'As'],
  },
  {
    order: 9,
    rank: 1,
    name: '원페어',
    description: '같은 숫자 카드 2장이 한 쌍',
    cards: ['Td', 'Th', 'Ac', '9s', '4d'],
  },
  {
    order: 10,
    rank: 0,
    name: '하이카드',
    description: '위 족보가 없을 때 가장 높은 숫자부터 비교',
    cards: ['As', 'Kd', '9h', '6c', '2s'],
  },
] as const;

export function HandRankingsModal({
  isOpen,
  onClose,
  deckColorMode,
  currentHandRank,
}: HandRankingsModalProps) {
  // Close on Escape key
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="hand-rankings-title"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-[2px] px-0 sm:px-4 pt-6 sm:py-6"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md max-h-[85dvh] flex flex-col overflow-hidden rounded-t-3xl sm:rounded-3xl bg-[#091622] border-t sm:border border-emerald-700/55 shadow-2xl shadow-black/80"
      >
        {/* Fixed Header */}
        <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-3 border-b border-emerald-900/60 bg-[#07111a]/95">
          <div className="flex items-center gap-2">
            <span className="w-7 h-7 rounded-xl bg-amber-400/15 border border-amber-400/35 flex items-center justify-center">
              <BookOpen className="w-4 h-4 text-amber-300" />
            </span>
            <div>
              <h2 id="hand-rankings-title" className="text-sm font-extrabold text-slate-100">
                텍사스 홀덤 족보집
              </h2>
              <p className="text-[10px] text-slate-400">강한 순 (1위 → 10위)</p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="족보집 닫기"
            className="min-h-[40px] min-w-[40px] rounded-xl bg-slate-900 border border-slate-700/80 text-slate-300 hover:text-white flex items-center justify-center active:scale-95 touch-manipulation transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body (pb-16 ensures bottom items clear Netlify badge & iPhone home bar) */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 pt-3 pb-16 space-y-2.5">
          {/* Beginner 3-Line Core Rules Summary */}
          <div className="rounded-2xl bg-emerald-950/55 border border-emerald-600/35 p-3 space-y-1.5 text-[11px] leading-relaxed text-slate-200">
            <div className="flex items-center gap-1.5 text-emerald-300 font-bold text-xs">
              <Info className="w-3.5 h-3.5 shrink-0" />
              <span>초보자 핵심 룰 3가지</span>
            </div>
            <ul className="space-y-1 text-slate-300">
              <li>
                <strong className="text-amber-300">• 스트레이트 주의:</strong>{' '}
                <code className="text-slate-100">A-2-3-4-5</code>와{' '}
                <code className="text-slate-100">10-J-Q-K-A</code>는 가능하지만,{' '}
                <strong className="text-rose-300">K-A-2-3-4처럼 한 바퀴 도는 연결은 불가</strong>
              </li>
              <li>
                <strong className="text-amber-300">• 베스트 5장:</strong> 내 패 2장 + 바닥 5장 =
                총 7장 중 <strong className="text-slate-100">가장 강한 5장</strong>만 사용
              </li>
              <li>
                <strong className="text-amber-300">• 무늬 서열 없음:</strong> ♠ ♥ ♦ ♣ 간 우열은
                없으며, 베스트 5장이 완전히 같으면 팟을 나눔(스플릿)
              </li>
            </ul>
          </div>

          {/* 10 Hand Rankings List */}
          <div className="space-y-2">
            {HAND_RANKINGS.map((entry) => {
              const isCurrent = currentHandRank !== null && currentHandRank === entry.rank;
              return (
                <div
                  key={entry.order}
                  className={`rounded-2xl border px-3 py-2.5 transition ${
                    isCurrent
                      ? 'bg-emerald-950/75 border-amber-400/80 shadow-md shadow-amber-950/40'
                      : 'bg-slate-900/80 border-slate-800/90'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`w-5 h-5 rounded-md text-[10px] font-mono font-extrabold flex items-center justify-center shrink-0 ${
                          entry.order <= 3
                            ? 'bg-amber-400/20 text-amber-300 border border-amber-400/40'
                            : 'bg-slate-800 text-slate-300 border border-slate-700'
                        }`}
                      >
                        {entry.order}
                      </span>
                      <span
                        className={`text-xs font-extrabold truncate ${
                          isCurrent ? 'text-amber-300' : 'text-slate-100'
                        }`}
                      >
                        {entry.name}
                      </span>
                    </div>

                    {isCurrent && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-400 text-slate-950 text-[10px] font-extrabold shrink-0">
                        <Sparkles className="w-2.5 h-2.5" />
                        현재 내 족보
                      </span>
                    )}
                  </div>

                  <div className="mt-1.5 flex items-center justify-between gap-2">
                    <p className="text-[11px] text-slate-400 leading-snug min-w-0">
                      {entry.description}
                    </p>
                    <div className="flex items-center gap-1 shrink-0">
                      {entry.cards.map((code, idx) => (
                        <PlayingCard
                          key={`${entry.order}-${idx}-${code}`}
                          code={code}
                          size="xs"
                          deckColorMode={deckColorMode}
                        />
                      ))}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
