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
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#020a0d]/82 backdrop-blur-sm sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="leaderboard-modal-title"
    >
      <div
        className="w-full max-w-md h-[92dvh] sm:h-auto sm:max-h-[86dvh] rounded-t-2xl sm:rounded-2xl arena-elevated shadow-[0_24px_64px_rgba(0,0,0,0.75)] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Fixed Top Header */}
        <div className="shrink-0 px-4 pt-4 pb-3 border-b border-white/10 bg-[#061317]/65 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="w-8 h-8 rounded-lg bg-[#D4B982]/14 border border-[#D4B982]/35 flex items-center justify-center shrink-0">
                <Trophy className="w-4 h-4 text-[#D4B982]" />
              </span>
              <div className="min-w-0">
                <h2
                  id="leaderboard-modal-title"
                  className="text-sm sm:text-base font-extrabold text-slate-50 leading-tight truncate"
                >
                  공식 Top 100 리더보드
                </h2>
                <p className="text-[11px] text-slate-400 mt-0.5">실제 플레이어 전용</p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                disabled={isLoading}
                onClick={() => void loadLeaderboard()}
                aria-label="새로고침"
                className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-emerald-200 flex items-center justify-center active:scale-95 disabled:opacity-50 touch-manipulation transition"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={onClose}
                aria-label="닫기"
                className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white flex items-center justify-center active:scale-95 touch-manipulation transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Weekly Settlement Countdown + Qualification Guide + [티어 기준] Button */}
          <div className="rounded-xl arena-inset px-3 py-2.5 space-y-1.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-bold text-emerald-300">
                <Clock className="w-3.5 h-3.5 shrink-0" />
                <span>다음 주간 결산까지</span>
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                <span className="font-mono font-extrabold text-[#D4B982]">{countdown.label}</span>
                <button
                  type="button"
                  onClick={() => setIsTierGuideOpen(true)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.11] border border-white/10 text-[10px] font-bold text-slate-200 active:scale-95 touch-manipulation transition"
                >
                  <HelpCircle className="w-3 h-3 text-[#D4B982] shrink-0" />
                  <span>티어 기준</span>
                </button>
              </div>
            </div>
            <div className="flex items-center gap-1.5 text-[10.5px] text-slate-400 leading-snug">
              <Crown className="w-3 h-3 text-[#D4B982] shrink-0" />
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
              <Loader2 className="w-6 h-6 animate-spin text-emerald-400" />
              <span>공식 랭킹 집계 불러오는 중...</span>
            </div>
          ) : errorMsg ? (
            <div className="rounded-xl bg-rose-950/60 border border-rose-500/35 p-4 text-center text-xs text-rose-200 space-y-2">
              <p>{errorMsg}</p>
              <button
                type="button"
                onClick={() => void loadLeaderboard()}
                className="px-3 py-1.5 rounded-lg bg-white/[0.08] border border-white/15 font-bold text-slate-100"
              >
                다시 시도
              </button>
            </div>
          ) : !data || data.entries.length === 0 ? (
            <div className="py-14 text-center space-y-2">
              <Trophy className="w-8 h-8 text-slate-600 mx-auto" />
              <p className="text-sm font-bold text-slate-200">아직 등재된 랭커가 없습니다</p>
              <p className="text-xs text-slate-400 leading-relaxed">
                랭크전 10판을 완주하면 실시간 Top 100 리더보드에 이름을 올릴 수 있습니다!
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

              const rankBadgeClass =
                rank === 1
                  ? 'bg-[#D4B982] text-[#061317] font-black'
                  : rank === 2
                    ? 'bg-slate-200 text-[#061317] font-black'
                    : rank === 3
                      ? 'bg-[#D4B982]/22 border border-[#D4B982]/45 text-[#D4B982] font-black'
                      : 'bg-white/[0.05] border border-white/[0.08] text-slate-300 font-bold';

              return (
                <div
                  key={entry.user_id}
                  className={`rounded-xl border px-3 py-2.5 flex items-center justify-between gap-2 transition ${
                    isMe
                      ? 'bg-emerald-500/14 border-emerald-400/45'
                      : rank === 1
                        ? 'bg-[#D4B982]/[0.08] border-[#D4B982]/35'
                        : rank <= 3
                          ? 'bg-white/[0.04] border-white/12'
                          : 'bg-[#061317]/65 border-white/[0.07]'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span
                      className={`w-7 h-7 rounded-lg text-xs font-mono flex items-center justify-center shrink-0 ${rankBadgeClass}`}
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
                          <span className="text-[9.5px] font-bold px-1.5 py-[1px] rounded-md bg-emerald-500/20 border border-emerald-400/35 text-emerald-200 shrink-0">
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
                    <div
                      className={`text-xs sm:text-sm font-mono font-black ${
                        rank === 1 ? 'text-[#D4B982]' : 'text-slate-100'
                      }`}
                    >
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
        <div className="shrink-0 border-t border-white/10 bg-[#061317]/90 px-4 pt-3 pb-[var(--safe-bottom-netlify)] sm:pb-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <TierEmblem lp={myLp} size="sm" />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-xs font-extrabold text-slate-100 truncate">
                    {myProfile?.nickname ?? '내 프로필'}
                  </span>
                  {myTop100Rank !== null && (
                    <span className="px-1.5 py-[1px] rounded-md bg-[#D4B982]/16 border border-[#D4B982]/40 text-[9.5px] font-extrabold text-[#D4B982] shrink-0">
                      Top 100 #{myTop100Rank}
                    </span>
                  )}
                </div>

                {myGames === 0 || !standingDisplay.isRanked ? (
                  <div className="text-[10.5px] font-medium text-slate-300 mt-0.5 leading-snug">
                    {standingDisplay.text}
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                    <span className="text-[11px] font-bold text-emerald-300">
                      {standingDisplay.text}
                    </span>
                    {myGames < 10 ? (
                      <span className="px-1.5 py-[1px] rounded-md bg-white/[0.06] border border-white/10 text-[9.5px] font-bold text-[#D4B982] whitespace-nowrap">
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
              <span className="inline-flex items-center px-2.5 py-1 rounded-lg bg-[#D4B982]/14 border border-[#D4B982]/35 text-xs font-mono font-extrabold text-[#D4B982]">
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
