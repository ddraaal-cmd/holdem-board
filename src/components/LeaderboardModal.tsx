import { useEffect, useState } from 'react';
import { Clock, Crown, HelpCircle, Loader2, RefreshCw, Trophy, X } from 'lucide-react';
import {
  formatRankedStandingLabel,
  getNextWeeklySettlementCountdown,
} from '../constants/badges';
import { fetchMyRankedStanding, fetchRankedLeaderboard } from '../lib/roomService';
import type { LeaderboardResponse, MyRankedStanding, PlayerProfile } from '../types/game';
import { BadgeMiniPill } from './BadgeMiniPill';
import { TierEmblem } from './TierEmblem';
import { TierGuideModal } from './TierGuideModal';

interface LeaderboardModalProps {
  isOpen: boolean;
  myProfile: PlayerProfile | null;
  initialMyStanding?: MyRankedStanding | null;
  serverClockOffsetMs: number;
  onClose: () => void;
}

export function LeaderboardModal({
  isOpen,
  myProfile,
  initialMyStanding = null,
  serverClockOffsetMs,
  onClose,
}: LeaderboardModalProps) {
  const [data, setData] = useState<LeaderboardResponse | null>(null);
  const [standing, setStanding] = useState<MyRankedStanding | null>(initialMyStanding);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [isTierGuideOpen, setIsTierGuideOpen] = useState(false);

  useEffect(() => {
    if (initialMyStanding) {
      setStanding(initialMyStanding);
    }
  }, [initialMyStanding]);

  const hasProfileNickname = Boolean(myProfile?.nickname?.trim());

  const loadLeaderboard = async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const [leaderboardRes, standingRes] = await Promise.all([
        fetchRankedLeaderboard(100),
        hasProfileNickname ? fetchMyRankedStanding().catch(() => null) : Promise.resolve(null),
      ]);
      setData(leaderboardRes);
      if (standingRes) {
        setStanding(standingRes);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '리더보드를 불러오지 못했습니다.');
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    void loadLeaderboard();
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || isTierGuideOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, isTierGuideOpen, onClose]);

  if (!isOpen) return null;

  const estimatedServerNowMs = nowMs + serverClockOffsetMs;
  const countdown = getNextWeeklySettlementCountdown(estimatedServerNowMs);
  const myEntry = data?.my_entry ?? null;
  const myGames =
    standing?.ranked_games_played ?? myEntry?.ranked_games_played ?? myProfile?.games_played ?? 0;
  const myLp = standing?.lp ?? myEntry?.lp ?? myProfile?.lp ?? 1000;
  const myTop100Rank = myEntry?.rank ?? null;
  const standingDisplay = formatRankedStandingLabel(
    standing,
    '첫 랭크전 완료 시 순위 집계 (Top 100은 10판부터)',
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/80 backdrop-blur-sm sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="leaderboard-modal-title"
    >
      <div
        className="w-full max-w-md h-[92dvh] sm:h-auto sm:max-h-[86dvh] rounded-t-3xl sm:rounded-3xl bg-[#091521] border-t sm:border border-amber-400/45 shadow-2xl shadow-black/90 flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Fixed Top Header */}
        <div className="shrink-0 px-4 pt-4 pb-3 border-b border-slate-800/90 bg-gradient-to-b from-emerald-950/70 to-[#091521] space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="w-9 h-9 rounded-2xl bg-amber-400/15 border border-amber-400/50 flex items-center justify-center shrink-0">
                <Trophy className="w-4.5 h-4.5 text-amber-300" />
              </span>
              <div>
                <h2
                  id="leaderboard-modal-title"
                  className="text-base font-black text-slate-50 leading-tight"
                >
                  공식 Top 100 리더보드
                </h2>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  공식 랭크전 실시간 순위 (실제 플레이어 전용)
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                disabled={isLoading}
                onClick={() => void loadLeaderboard()}
                aria-label="새로고침"
                className="p-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-300 hover:text-amber-300 active:scale-95 disabled:opacity-50 touch-manipulation"
              >
                <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={onClose}
                aria-label="닫기"
                className="p-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-400 hover:text-slate-200 touch-manipulation"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Weekly Settlement Countdown + Qualification Guide + [티어 기준] Button */}
          <div className="rounded-2xl bg-slate-950/85 border border-amber-400/35 px-3 py-2.5 space-y-1.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-extrabold text-amber-300">
                <Clock className="w-3.5 h-3.5 shrink-0" />
                <span>다음 주간 결산까지</span>
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                <span className="font-mono font-black text-amber-200">{countdown.label}</span>
                <button
                  type="button"
                  onClick={() => setIsTierGuideOpen(true)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-amber-400/45 text-[10px] font-extrabold text-amber-200 active:scale-95 touch-manipulation transition"
                >
                  <HelpCircle className="w-3 h-3 text-amber-300 shrink-0" />
                  <span>티어 기준</span>
                </button>
              </div>
            </div>
            <div className="flex items-center gap-1.5 text-[10.5px] text-slate-300 leading-snug">
              <Crown className="w-3 h-3 text-amber-400 shrink-0" />
              <span>
                매주 월 00:00(KST) · 누적 10판 이상 · 1,100 LP 이상 상위 100명에게 주간 전설 훈장
                지급
              </span>
            </div>
          </div>
        </div>

        {/* Scrollable Top 100 List */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3.5 py-3 space-y-2">
          {isLoading && !data ? (
            <div className="py-16 flex flex-col items-center justify-center gap-2 text-slate-400 text-xs">
              <Loader2 className="w-6 h-6 animate-spin text-amber-300" />
              <span>공식 랭킹 집계 불러오는 중...</span>
            </div>
          ) : errorMsg ? (
            <div className="rounded-2xl bg-rose-950/60 border border-rose-500/40 p-4 text-center text-xs text-rose-200 space-y-2">
              <p>{errorMsg}</p>
              <button
                type="button"
                onClick={() => void loadLeaderboard()}
                className="px-3 py-1.5 rounded-xl bg-rose-900/70 border border-rose-400/40 font-bold"
              >
                다시 시도
              </button>
            </div>
          ) : !data || data.entries.length === 0 ? (
            <div className="py-14 text-center space-y-2">
              <Trophy className="w-8 h-8 text-slate-600 mx-auto" />
              <p className="text-sm font-bold text-slate-300">아직 등재된 랭커가 없습니다</p>
              <p className="text-xs text-slate-400 leading-relaxed">
                공식 랭크전 10판을 완주하면 실시간 Top 100 리더보드에 이름을 올릴 수 있습니다!
              </p>
            </div>
          ) : (
            data.entries.map((entry) => {
              const rank = entry.rank ?? 0;
              const isMe = myProfile?.user_id === entry.user_id;
              const winRate =
                entry.ranked_games_played > 0
                  ? Math.round((entry.ranked_wins / entry.ranked_games_played) * 100)
                  : 0;

              const rankPillClass =
                rank === 1
                  ? 'bg-amber-400 text-slate-950 font-black'
                  : rank === 2
                    ? 'bg-slate-200 text-slate-950 font-black'
                    : rank === 3
                      ? 'bg-amber-700 text-amber-100 font-black'
                      : 'bg-slate-800/90 text-slate-300 font-bold';

              return (
                <div
                  key={entry.user_id}
                  className={`rounded-2xl border px-3 py-2.5 flex items-center justify-between gap-2 ${
                    isMe
                      ? 'bg-emerald-950/60 border-emerald-400/60'
                      : rank <= 3
                        ? 'bg-slate-900/95 border-amber-400/35'
                        : 'bg-slate-900/75 border-slate-800/90'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span
                      className={`w-7 h-7 rounded-xl text-xs font-mono flex items-center justify-center shrink-0 ${rankPillClass}`}
                    >
                      {rank}
                    </span>

                    <TierEmblem lp={entry.lp} size="sm" />

                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-xs sm:text-sm font-extrabold text-slate-100 truncate">
                          {entry.nickname}
                        </span>
                        {isMe && (
                          <span className="text-[9px] font-bold px-1 py-0.2 rounded bg-emerald-500/20 text-emerald-300 shrink-0">
                            나
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                        <BadgeMiniPill
                          badgeId={entry.equipped_badge_id}
                          metadata={entry.equipped_badge_metadata}
                          size="xs"
                          nowMs={estimatedServerNowMs}
                        />
                        <span className="text-[10px] text-slate-400 font-mono">
                          {entry.ranked_wins}승/{entry.ranked_games_played}전 ({winRate}%)
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="text-right shrink-0">
                    <div className="text-xs sm:text-sm font-mono font-black text-amber-300">
                      {entry.lp.toLocaleString()}
                    </div>
                    <div className="text-[9px] font-bold text-slate-500 uppercase">LP</div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Sticky Footer: My Current Rank or Qualification Progress (Safe-Zone Aware) */}
        <div className="shrink-0 border-t border-emerald-800/60 bg-slate-950/95 px-4 pt-3 pb-[calc(3.75rem+env(safe-area-inset-bottom))] sm:pb-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <TierEmblem lp={myLp} size="sm" />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-xs font-extrabold text-slate-100 truncate">
                    {myProfile?.nickname ?? '내 프로필'}
                  </span>
                  {myTop100Rank !== null && (
                    <span className="px-1.5 py-[1px] rounded-md bg-amber-400/20 border border-amber-400/50 text-[9px] font-black text-amber-200 shrink-0">
                      Top 100 #{myTop100Rank}
                    </span>
                  )}
                </div>

                {myGames === 0 || !standingDisplay.isRanked ? (
                  <div className="text-[10.5px] font-semibold text-amber-200/90 mt-0.5 leading-snug">
                    {standingDisplay.text}
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                    <span className="text-[11px] font-extrabold text-emerald-300">
                      {standingDisplay.text}
                    </span>
                    {myGames < 10 ? (
                      <span className="px-1.5 py-[1px] rounded-md bg-amber-400/15 border border-amber-400/40 text-[9.5px] font-bold text-amber-200 whitespace-nowrap">
                        Top 100 등재까지 {myGames}/10판
                      </span>
                    ) : myLp < 1100 ? (
                      <span className="text-[10px] text-slate-400 whitespace-nowrap">
                        · 주간 훈장까지 {1100 - myLp} LP
                      </span>
                    ) : null}
                  </div>
                )}
              </div>
            </div>

            <div className="text-right shrink-0">
              <span className="inline-flex items-center px-2.5 py-1 rounded-xl bg-amber-400/15 border border-amber-400/45 text-xs font-mono font-black text-amber-300">
                {myLp.toLocaleString()} LP
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Trump Card Tier LP Reference Modal */}
      <TierGuideModal
        isOpen={isTierGuideOpen}
        currentLp={myLp}
        onClose={() => setIsTierGuideOpen(false)}
      />
    </div>
  );
}
