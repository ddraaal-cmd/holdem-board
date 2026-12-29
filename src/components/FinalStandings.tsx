import { Crown, LogOut, RotateCcw, ShieldCheck, Trophy } from 'lucide-react';
import type { HandSettlementRecord, Player, Room } from '../types/game';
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
    return b.chips - a.chips;
  });

  const champion = ranked[0];
  const isOnlineMode = room.game_mode === 'online';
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
        : isOnlineMode && room.finish_reason === 'all_inactive'
          ? {
              label: '전원 자리비움 종료 (보유 칩 순위)',
              className: 'bg-slate-800/90 border-slate-600/70 text-slate-200',
            }
          : null;

  // Check if any rank is shared to display "공동 N위"
  const rankCounts = new Map<number, number>();
  for (const p of ranked) {
    if (p.finish_rank !== null) {
      rankCounts.set(p.finish_rank, (rankCounts.get(p.finish_rank) ?? 0) + 1);
    }
  }

  return (
    <div className="min-h-dvh flex flex-col max-w-md md:max-w-xl mx-auto px-4 pt-8 pb-[calc(3.75rem+env(safe-area-inset-bottom))] md:pb-8">
      {/* Champion Banner */}
      <div className="text-center mb-6">
        <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-amber-500/20 border-2 border-amber-400 shadow-lg shadow-amber-950/60 mb-3">
          <Trophy className="w-8 h-8 text-amber-300" />
        </div>
        <div className="flex items-center justify-center gap-1.5 text-xs font-bold uppercase tracking-widest text-emerald-400">
          {room.is_ranked && (
            <span className="px-1.5 py-0.5 rounded bg-amber-400/20 border border-amber-400/50 text-amber-300 text-[10px]">
              RANKED
            </span>
          )}
          <span>GAME FINISHED · 총 {room.hand_number}핸드</span>
        </div>
        <h1 className="text-2xl font-extrabold text-amber-300 mt-1">
          {champion ? `${champion.nickname} 최종 우승!` : '게임 종료'}
        </h1>
        {forfeitBadge && (
          <div className="mt-2.5 flex justify-center">
            <span
              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full border text-xs font-extrabold ${forfeitBadge.className}`}
            >
              <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
              <span>{forfeitBadge.label}</span>
            </span>
          </div>
        )}
      </div>

      {/* Final Hand Summary (Online Mode) */}
      {room.game_mode === 'online' && lastSettlement && (
        <div className="mb-4 rounded-2xl bg-slate-900/90 border border-sky-500/35 p-3.5 space-y-2 text-xs">
          <div className="font-bold text-sky-300">
            마지막 핸드 (#{lastSettlement.hand_number}) 결과
          </div>
          <div className="text-slate-200">{lastSettlement.result_json.summaryText}</div>
          {lastSettlement.result_json.contenders.length > 0 && (
            <div className="space-y-1.5 pt-1.5 border-t border-slate-800">
              {lastSettlement.result_json.contenders.map((c) => {
                const deckMode = loadDeckColorMode();
                return (
                  <div key={c.userId} className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <div className="flex items-center gap-1 shrink-0">
                        {c.cards.map((code, idx) => (
                          <PlayingCard
                            key={`${c.userId}-${idx}-${code}`}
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

      {/* Standings List */}
      <div className="flex-1 rounded-3xl bg-slate-900/85 border border-emerald-800/50 p-4 mb-6 space-y-2.5">
        <div className="text-xs font-semibold text-slate-400 px-1 mb-1">최종 순위표</div>
        {ranked.map((p) => {
          const rank = p.finish_rank ?? ranked.length;
          const isShared = (rankCounts.get(rank) ?? 0) > 1;
          const isMe = me?.id === p.id;
          const isFirst = rank === 1;

          return (
            <div
              key={p.id}
              className={`flex items-center justify-between px-4 py-3.5 rounded-2xl border ${
                isFirst
                  ? 'bg-gradient-to-r from-amber-500/20 to-emerald-950/60 border-amber-400/60'
                  : isMe
                    ? 'bg-emerald-950/45 border-emerald-700/50'
                    : 'bg-slate-950/70 border-slate-800/80'
              }`}
            >
              <div className="flex items-center gap-3 min-w-0">
                <span
                  className={`min-w-[3.2rem] text-center px-2 py-1 rounded-xl text-xs font-extrabold ${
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
                  <div className="flex items-center gap-1.5">
                    <span className="font-bold text-sm text-slate-100 truncate">{p.nickname}</span>
                    {isFirst && <Crown className="w-3.5 h-3.5 text-amber-300 shrink-0" />}
                    {isMe && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300">
                        나
                      </span>
                    )}
                  </div>
                  {!isFirst && (
                    <div className="text-[11px] text-slate-400">
                      {isOnlineMode && p.chips > 0 && p.has_left
                        ? '상대 이탈 기권'
                        : isOnlineMode && p.chips > 0 && p.is_sitting_out
                          ? '자리비움 기권'
                          : `탈락 직전 칩 ${p.hand_start_chips.toLocaleString()}`}
                    </div>
                  )}
                </div>
              </div>

              <div className="text-right font-mono text-sm font-bold text-amber-300 shrink-0">
                {p.chips.toLocaleString()} 칩
              </div>
            </div>
          );
        })}
      </div>

      {/* Actions */}
      <div className="space-y-2.5">
        {isHost && !room.is_ranked && (
          <button
            type="button"
            disabled={isBusy}
            onClick={onRestartGame}
            className="w-full py-4 rounded-2xl font-extrabold text-base flex items-center justify-center gap-2 bg-gradient-to-r from-emerald-600 to-emerald-500 text-white shadow-lg shadow-emerald-950/60 active:scale-[0.99] disabled:opacity-50"
          >
            <RotateCcw className="w-4 h-4" />
            {isBusy ? '새 게임 준비 중...' : '같은 멤버로 새 게임 시작'}
          </button>
        )}

        <button
          type="button"
          onClick={onLeaveRoom}
          className="w-full py-3.5 rounded-2xl font-semibold text-sm flex items-center justify-center gap-2 bg-slate-900 border border-slate-700 text-slate-300 active:scale-[0.99]"
        >
          <LogOut className="w-4 h-4" />
          로비로 나가기
        </button>
      </div>
    </div>
  );
}
