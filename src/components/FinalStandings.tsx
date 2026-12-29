import { useEffect, useState } from 'react';
import {
  Crown,
  LogOut,
  RotateCcw,
  Shield,
  ShieldCheck,
  TrendingDown,
  TrendingUp,
  Trophy,
} from 'lucide-react';
import { getRoomBadgeKind, MODE_LABELS } from '../constants/branding';
import type { HandSettlementRecord, Player, Room } from '../types/game';
import { isLpFloorProtectedSnapshot } from '../lib/rankedLp';
import { loadDeckColorMode } from '../lib/uiPrefs';
import { PlayingCard } from './PlayingCard';

interface FinalStandingsProps {
  room: Room;
  players: Player[];
  lastSettlement: HandSettlementRecord | null;
  me: Player | null;
  isHost: boolean;
  isBusy: boolean;
  onRestartGame: () => Promise<void>;
  onLeaveRoom: () => Promise<void>;
}

const LP_ANIMATION_DURATION_MS = 900;

function formatLpDelta(delta: number): string {
  if (delta > 0) return `+${delta} LP`;
  if (delta < 0) return `${delta} LP`;
  return '±0 LP';
}

export function FinalStandings({
  room,
  players,
  lastSettlement,
  me,
  isHost,
  isBusy,
  onRestartGame,
  onLeaveRoom,
}: FinalStandingsProps) {
  const ranked = [...players].sort((a, b) => {
    const rankA = a.finish_rank ?? 999;
    const rankB = b.finish_rank ?? 999;
    if (rankA !== rankB) return rankA - rankB;
    if (b.chips !== a.chips) return b.chips - a.chips;
    return a.seat_index - b.seat_index;
  });

  const champion = ranked[0];
  const isOnlineMode = room.game_mode === 'online';
  const isOfficialRanked = isOnlineMode && room.is_ranked;

  const myLpBefore = isOfficialRanked ? (me?.lp_before ?? null) : null;
  const myLpAfter = isOfficialRanked ? (me?.lp_after ?? null) : null;
  const myLpDelta = isOfficialRanked ? (me?.lp_delta ?? null) : null;
  const hasMyLpSnapshot =
    isOfficialRanked && myLpBefore !== null && myLpAfter !== null && myLpDelta !== null;

  const [displayedLp, setDisplayedLp] = useState<number>(() => myLpBefore ?? myLpAfter ?? 1000);

  // Smooth ~0.9s ease-out count-up / count-down animation for official ranked LP changes
  useEffect(() => {
    if (!hasMyLpSnapshot || myLpBefore === null || myLpAfter === null) return;

    if (myLpBefore === myLpAfter) {
      setDisplayedLp(myLpAfter);
      return;
    }

    let rafId = 0;
    let startTs: number | null = null;
    setDisplayedLp(myLpBefore);

    const step = (ts: number) => {
      if (startTs === null) startTs = ts;
      const elapsed = ts - startTs;
      const progress = Math.min(1, elapsed / LP_ANIMATION_DURATION_MS);
      const eased = 1 - Math.pow(1 - progress, 3); // cubic ease-out
      const currentValue = Math.round(myLpBefore + (myLpAfter - myLpBefore) * eased);
      setDisplayedLp(currentValue);

      if (progress < 1) {
        rafId = window.requestAnimationFrame(step);
      }
    };

    rafId = window.requestAnimationFrame(step);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [hasMyLpSnapshot, myLpBefore, myLpAfter]);

  const myRank = me?.finish_rank ?? null;
  const isMyLpGain = hasMyLpSnapshot && (myLpDelta ?? 0) > 0;
  const isMyFloorProtected =
    hasMyLpSnapshot && isLpFloorProtectedSnapshot(myRank, myLpBefore, myLpAfter);

  const forfeitBadge =
    isOnlineMode && room.finish_reason === 'forfeit_leave'
      ? {
          label: '기권승 (상대 이탈)',
          className:
            'bg-amber-500/20 border-amber-400/60 text-amber-200 shadow-sm shadow-amber-950/50',
        }
      : isOnlineMode && room.finish_reason === 'forfeit_afk'
        ? {
            label: '기권승 (상대 자리비움)',
            className:
              'bg-amber-500/20 border-amber-400/60 text-amber-200 shadow-sm shadow-amber-950/50',
          }
        : isOnlineMode && room.finish_reason === 'humans_eliminated'
          ? {
              label: '모든 플레이어 탈락으로 연습 게임이 종료되었습니다.',
              className: 'bg-sky-950/80 border-sky-400/55 text-sky-200',
            }
          : isOnlineMode && room.finish_reason === 'humans_left'
            ? {
                label: '모든 플레이어 퇴장으로 연습 게임이 종료되었습니다.',
                className: 'bg-slate-800/90 border-slate-600/70 text-slate-200',
              }
            : isOnlineMode && room.finish_reason === 'all_inactive'
              ? {
                  label: '전원 자리비움 종료 (보유 칩 순위)',
                  className: 'bg-slate-800/90 border-slate-600/70 text-slate-200',
                }
              : null;

  // Check if any rank is shared (relevant for friendly / offline simultaneous bust-outs)
  const rankCounts = new Map<number, number>();
  for (const p of ranked) {
    if (p.finish_rank !== null) {
      rankCounts.set(p.finish_rank, (rankCounts.get(p.finish_rank) ?? 0) + 1);
    }
  }

  return (
    <div className="h-screen-dynamic overflow-hidden flex flex-col max-w-md md:max-w-xl mx-auto px-3.5 pt-4 pb-[calc(3.75rem+env(safe-area-inset-bottom))] md:pb-6">
      {/* Compact Champion Header (shrink-0) */}
      <div className="shrink-0 text-center pb-3">
        <div className="inline-flex items-center justify-center w-12 h-12 rounded-full bg-amber-500/20 border-2 border-amber-400 shadow-lg shadow-amber-950/60 mb-2">
          <Trophy className="w-6 h-6 text-amber-300" />
        </div>

        <div className="flex items-center justify-center flex-wrap gap-1.5 text-[11px] font-bold tracking-wider text-emerald-400">
          {(() => {
            const badgeKind = getRoomBadgeKind(room.game_mode, room.is_ranked);
            const badgeClass =
              badgeKind === 'ranked'
                ? 'px-2 py-0.5 rounded-full bg-gradient-to-r from-amber-400/25 to-emerald-500/20 border border-amber-400/55 text-amber-200 text-[10px] font-extrabold'
                : badgeKind === 'friendly'
                  ? 'px-2 py-0.5 rounded-full bg-slate-800/95 border border-slate-700 text-slate-300 text-[10px] font-semibold tracking-normal'
                  : 'px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-semibold tracking-normal';
            return <span className={badgeClass}>{MODE_LABELS[badgeKind]}</span>;
          })()}
          <span>총 {room.hand_number}핸드</span>
        </div>

        <h1 className="text-xl sm:text-2xl font-extrabold text-amber-300 mt-1 leading-tight">
          {champion ? `${champion.nickname} 최종 우승!` : '게임 종료'}
        </h1>

        {forfeitBadge && (
          <div className="mt-1.5 flex justify-center">
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[11px] font-extrabold ${forfeitBadge.className}`}
            >
              <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
              <span>{forfeitBadge.label}</span>
            </span>
          </div>
        )}
      </div>

      {/* Scrollable Center Body (never collides with Safe-Zone on 375x667) */}
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain space-y-3 pr-0.5 pb-1">
        {/* Official Ranked ONLY: Animated My LP Change Card */}
        {isOfficialRanked && hasMyLpSnapshot && (
          <div
            className={`rounded-3xl border p-4 shadow-xl transition-all ${
              isMyLpGain
                ? 'bg-gradient-to-br from-emerald-950/85 via-slate-900 to-amber-950/55 border-amber-400/60 shadow-amber-950/40'
                : 'bg-gradient-to-br from-rose-950/45 via-slate-900 to-slate-950 border-rose-500/40 shadow-black/50'
            }`}
          >
            <div className="flex items-center justify-between gap-2 mb-2">
              <div className="flex items-center gap-1.5 text-xs font-extrabold text-slate-200">
                <Shield
                  className={`w-4 h-4 shrink-0 ${
                    isMyLpGain ? 'text-amber-300' : 'text-rose-400'
                  }`}
                />
                <span>내 랭크 LP 변동</span>
                {myRank !== null && (
                  <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-lg bg-slate-950/75 border border-slate-700 text-slate-300">
                    최종 {myRank}위
                  </span>
                )}
              </div>

              <span
                className={`animate-lp-pop inline-flex items-center gap-1 px-2.5 py-1 rounded-xl text-xs font-mono font-black border ${
                  isMyLpGain
                    ? 'bg-emerald-500/20 border-emerald-400/60 text-emerald-200'
                    : 'bg-rose-500/15 border-rose-400/45 text-rose-300'
                }`}
              >
                {isMyLpGain ? (
                  <TrendingUp className="w-3.5 h-3.5" />
                ) : (
                  <TrendingDown className="w-3.5 h-3.5" />
                )}
                <span>{formatLpDelta(myLpDelta)}</span>
              </span>
            </div>

            <div className="flex items-baseline justify-between gap-2">
              <div className="flex items-baseline gap-1.5">
                <span
                  className={`text-3xl font-mono font-black tracking-tight tabular-nums ${
                    isMyLpGain ? 'text-amber-300' : 'text-slate-100'
                  }`}
                >
                  {displayedLp.toLocaleString()}
                </span>
                <span className="text-xs font-bold text-slate-400">LP</span>
              </div>

              <div className="text-right">
                <div className="text-[11px] font-mono text-slate-400">
                  {myLpBefore.toLocaleString()} →{' '}
                  <strong className={isMyLpGain ? 'text-emerald-300' : 'text-slate-200'}>
                    {myLpAfter.toLocaleString()}
                  </strong>
                </div>
                {isMyFloorProtected && (
                  <div className="inline-block mt-1 px-1.5 py-0.5 rounded bg-slate-800/90 border border-slate-700 text-[10px] font-semibold text-sky-300">
                    0 LP 하한 보호
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Final Hand Summary (Online Mode) */}
        {isOnlineMode && lastSettlement && (
          <div className="rounded-2xl bg-slate-900/90 border border-sky-500/35 p-3 space-y-1.5 text-xs">
            <div className="font-bold text-sky-300">
              마지막 핸드 (#{lastSettlement.hand_number}) 결과
            </div>
            <div className="text-slate-200 text-[11px]">{lastSettlement.result_json.summaryText}</div>
            {lastSettlement.result_json.contenders.length > 0 && (
              <div className="space-y-1 pt-1 border-t border-slate-800">
                {lastSettlement.result_json.contenders.map((c) => {
                  const deckMode = loadDeckColorMode();
                  const cKey = c.playerId ?? c.userId;
                  return (
                    <div key={cKey} className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <div className="flex items-center gap-1 shrink-0">
                          {c.cards.map((code, idx) => (
                            <PlayingCard
                              key={`${cKey}-${idx}-${code}`}
                              code={code}
                              size="xs"
                              deckColorMode={deckMode}
                            />
                          ))}
                        </div>
                        <span className="font-semibold text-slate-200 truncate">{c.nickname}</span>
                      </div>
                      <span className="text-emerald-300 font-semibold shrink-0">{c.handName}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Full Standings List (1~6 Rank Order + Per-Player LP Delta for Ranked Games) */}
        <div className="rounded-3xl bg-slate-900/85 border border-emerald-800/50 p-3.5 space-y-2">
          <div className="flex items-center justify-between px-1">
            <span className="text-xs font-semibold text-slate-400">
              {isOfficialRanked ? '최종 순위 및 LP 정산' : '최종 순위표'}
            </span>
            {isOfficialRanked && (
              <span className="text-[10px] font-mono text-slate-500">
                +30 / +15 / +5 / -5 / -15 / -30
              </span>
            )}
          </div>

          {ranked.map((p) => {
            const rank = p.finish_rank ?? ranked.length;
            const isShared = !isOfficialRanked && (rankCounts.get(rank) ?? 0) > 1;
            const isMe = me?.id === p.id;
            const isFirst = rank === 1;
            const hasPlayerDelta = isOfficialRanked && p.lp_delta !== null;
            const isPositiveDelta = (p.lp_delta ?? 0) > 0;

            return (
              <div
                key={p.id}
                className={`flex items-center justify-between gap-2 px-3 py-2.5 rounded-2xl border ${
                  isFirst
                    ? 'bg-gradient-to-r from-amber-500/20 to-emerald-950/60 border-amber-400/60'
                    : isMe
                      ? 'bg-emerald-950/45 border-emerald-700/50'
                      : 'bg-slate-950/70 border-slate-800/80'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span
                    className={`min-w-[2.9rem] text-center px-1.5 py-1 rounded-xl text-[11px] font-extrabold shrink-0 ${
                      isFirst
                        ? 'bg-amber-400 text-slate-950'
                        : rank === 2
                          ? 'bg-slate-300 text-slate-950'
                          : rank === 3
                            ? 'bg-amber-700/80 text-amber-100'
                            : 'bg-slate-800 text-slate-300'
                    }`}
                  >
                    {isShared ? `공동 ${rank}위` : `${rank}위`}
                  </span>

                  <div className="min-w-0">
                    <div className="flex items-center gap-1">
                      <span className="font-bold text-xs sm:text-sm text-slate-100 truncate">
                        {p.nickname}
                      </span>
                      {p.is_bot && (
                        <span className="text-[9px] font-extrabold px-1 py-0.5 rounded bg-sky-500/20 border border-sky-400/45 text-sky-200 shrink-0">
                          AI
                        </span>
                      )}
                      {isFirst && <Crown className="w-3.5 h-3.5 text-amber-300 shrink-0" />}
                      {isMe && (
                        <span className="text-[9px] font-bold px-1 py-0.5 rounded bg-emerald-500/20 text-emerald-300 shrink-0">
                          나
                        </span>
                      )}
                    </div>
                    {!isFirst && (
                      <div className="text-[10px] text-slate-400 truncate">
                        {isOnlineMode && p.chips > 0 && p.has_left
                          ? '상대 이탈 기권'
                          : isOnlineMode && p.chips > 0 && p.is_sitting_out
                            ? '자리비움 기권'
                            : `탈락 직전 칩 ${p.hand_start_chips.toLocaleString()}`}
                      </div>
                    )}
                  </div>
                </div>

                {/* Right Column: Official Ranked LP Delta Badge OR Friendly Chip Count */}
                {hasPlayerDelta ? (
                  <div className="text-right shrink-0">
                    <span
                      className={`inline-block px-2 py-0.5 rounded-lg text-[11px] font-mono font-extrabold border ${
                        isPositiveDelta
                          ? 'bg-emerald-500/15 border-emerald-400/50 text-emerald-300'
                          : 'bg-rose-500/10 border-rose-500/35 text-rose-300'
                      }`}
                    >
                      {formatLpDelta(p.lp_delta!)}
                    </span>
                    {p.lp_after !== null && (
                      <div className="text-[10px] font-mono text-slate-400 mt-0.5">
                        {p.lp_after.toLocaleString()} LP
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="text-right font-mono text-xs sm:text-sm font-bold text-amber-300 shrink-0">
                    {p.chips.toLocaleString()} 칩
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Pinned Bottom Action Buttons (Always above Safe-Zone pb-16) */}
      <div className="shrink-0 pt-2.5 space-y-2">
        {isHost && !room.is_ranked && (
          <button
            type="button"
            disabled={isBusy}
            onClick={onRestartGame}
            className="w-full min-h-[48px] py-3 rounded-2xl font-extrabold text-sm flex items-center justify-center gap-2 bg-gradient-to-r from-emerald-600 to-emerald-500 text-white shadow-lg shadow-emerald-950/60 active:scale-[0.99] disabled:opacity-50 touch-manipulation transition"
          >
            <RotateCcw className="w-4 h-4" />
            {isBusy ? '새 게임 준비 중...' : '같은 멤버로 새 게임 시작'}
          </button>
        )}

        <button
          type="button"
          onClick={onLeaveRoom}
          className="w-full min-h-[48px] py-3 rounded-2xl font-bold text-sm flex items-center justify-center gap-2 bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 active:scale-[0.99] touch-manipulation transition"
        >
          <LogOut className="w-4 h-4" />
          로비로 돌아가기
        </button>
      </div>
    </div>
  );
}
