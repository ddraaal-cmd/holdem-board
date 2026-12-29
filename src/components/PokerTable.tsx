import { useState } from 'react';
import { Check, Copy, Crown, LogOut, RefreshCw, Wifi, WifiOff } from 'lucide-react';
import type { ActionType, Player, Room } from '../types/game';
import { getBlindInfo, getRoleSeats, STREET_LABELS } from '../lib/pokerEngine';
import { ActionPanel } from './ActionPanel';
import { ShowdownPanel } from './ShowdownPanel';

interface PokerTableProps {
  room: Room;
  players: Player[];
  me: Player | null;
  isHost: boolean;
  isBusy: boolean;
  isRealtimeConnected: boolean;
  error: string | null;
  onAction: (action: ActionType, raiseTo?: number) => Promise<void>;
  onResolveShowdown: (winnerIds: string[]) => Promise<void>;
  onRefresh: () => Promise<void>;
  onLeaveRoom: () => Promise<void>;
}

export function PokerTable({
  room,
  players,
  me,
  isHost,
  isBusy,
  isRealtimeConnected,
  error,
  onAction,
  onResolveShowdown,
  onRefresh,
  onLeaveRoom,
}: PokerTableProps) {
  const [copied, setCopied] = useState(false);

  const blind = getBlindInfo(room.hand_number);
  const roles = getRoleSeats(players, room.dealer_seat);
  const currentTurnPlayer =
    room.current_turn_seat !== null
      ? players.find((p) => p.seat_index === room.current_turn_seat) ?? null
      : null;

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(room.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  const confirmLeave = () => {
    if (window.confirm('테이블에서 나가시겠습니까? 같은 브라우저에서 방 코드로 다시 돌아올 수 있습니다.')) {
      void onLeaveRoom();
    }
  };

  const blindText = blind.isMaxLevel
    ? `블라인드 ${blind.sb}/${blind.bb} · MAX`
    : `블라인드 ${blind.sb}/${blind.bb} · ${blind.handInLevel}/${blind.handsPerLevel} 핸드`;

  return (
    <div className="min-h-dvh flex flex-col max-w-md mx-auto">
      {/* Top Bar */}
      <header className="sticky top-0 z-20 bg-[#07111a]/92 backdrop-blur-md border-b border-emerald-900/50 px-3.5 pt-3 pb-2.5 space-y-2">
        <div className="flex items-center justify-between gap-2">
          {/* Room code copy button */}
          <button
            type="button"
            onClick={copyCode}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-700/80 text-xs font-mono font-bold text-amber-300 active:scale-95 transition"
          >
            {copied ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5 text-slate-400" />
            )}
            <span>{room.code}</span>
          </button>

          {/* Blind & Hand Counter */}
          <div className="px-2.5 py-1.5 rounded-xl bg-emerald-950/80 border border-emerald-700/50 text-[11px] font-semibold text-emerald-200 truncate">
            {blindText}
          </div>

          {/* Sync & Leave Icons */}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void onRefresh()}
              title="동기화 새로고침"
              className="p-1.5 rounded-xl bg-slate-900 border border-slate-800 text-slate-300 active:scale-95"
            >
              {isRealtimeConnected ? (
                <Wifi className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <WifiOff className="w-3.5 h-3.5 text-amber-400" />
              )}
            </button>
            <button
              type="button"
              onClick={confirmLeave}
              title="나가기"
              className="p-1.5 rounded-xl bg-slate-900 border border-slate-800 text-slate-400 hover:text-slate-200 active:scale-95"
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Pot & Street Banner */}
        <div className="rounded-2xl bg-gradient-to-r from-emerald-950/90 via-emerald-900/55 to-emerald-950/90 border border-emerald-600/40 px-4 py-2.5 flex items-center justify-between shadow-inner">
          <div>
            <div className="flex items-center gap-1.5">
              <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-md bg-amber-400/20 text-amber-300 border border-amber-400/30">
                {STREET_LABELS[room.street]}
              </span>
              <span className="text-[11px] text-slate-400 font-mono">
                #{room.hand_number}
              </span>
              {roles.isHeadsUp && (
                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300">
                  헤즈업
                </span>
              )}
            </div>
            <div className="text-[11px] text-slate-300 mt-1 truncate max-w-[205px]">
              {room.last_action_text || '베팅 진행 중'}
            </div>
          </div>

          <div className="text-right shrink-0">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-300/80">
              TOTAL POT
            </div>
            <div className="text-2xl font-mono font-extrabold text-amber-300 leading-none mt-0.5">
              {room.pot.toLocaleString()}
            </div>
          </div>
        </div>
      </header>

      {/* Center Table Seats */}
      <main className="flex-1 px-3.5 py-3 pb-4 overflow-y-auto">
        {error && (
          <div className="mb-3 rounded-xl bg-rose-950/80 border border-rose-500/40 px-3 py-2 text-xs text-rose-200 flex items-center justify-between gap-2">
            <span>{error}</span>
            <button
              type="button"
              onClick={() => void onRefresh()}
              className="shrink-0 p-1 rounded bg-rose-900/60"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        <div className="grid grid-cols-2 gap-2.5">
          {players.map((p) => {
            const isTurn = room.current_turn_seat === p.seat_index && room.street !== 'showdown';
            const isMe = me?.id === p.id;
            const isRoomHost = p.user_id === room.host_user_id;
            const isDealer = roles.dealerSeat === p.seat_index && !p.is_eliminated;
            const isSb = roles.sbSeat === p.seat_index && !p.is_eliminated;
            const isBb = roles.bbSeat === p.seat_index && !p.is_eliminated;

            let cardStyle = 'bg-slate-900/85 border-slate-800';
            if (p.is_eliminated) {
              cardStyle = 'bg-slate-950/60 border-slate-800/50 opacity-50';
            } else if (isTurn) {
              cardStyle = 'bg-emerald-950/85 border-amber-400 active-turn-ring';
            } else if (p.is_folded) {
              cardStyle = 'bg-slate-950/75 border-slate-800/70 opacity-60';
            } else if (p.is_all_in) {
              cardStyle = 'bg-amber-950/45 border-amber-500/60';
            } else if (isMe) {
              cardStyle = 'bg-slate-900/95 border-emerald-600/60';
            }

            return (
              <div
                key={p.id}
                className={`relative rounded-2xl border p-3 transition-all ${cardStyle}`}
              >
                {/* Row 1: Name + Badges */}
                <div className="flex items-start justify-between gap-1">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1">
                      <span className="text-sm font-bold text-slate-100 truncate">
                        {p.nickname}
                      </span>
                      {isRoomHost && <Crown className="w-3 h-3 text-amber-400 shrink-0" />}
                    </div>
                    <div className="flex items-center gap-1 mt-0.5">
                      {isMe && (
                        <span className="text-[10px] font-bold px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-300">
                          나
                        </span>
                      )}
                      {isTurn && (
                        <span className="text-[10px] font-bold px-1.5 py-0.2 rounded bg-amber-400 text-slate-950">
                          차례
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Role Chips (D / SB / BB) */}
                  <div className="flex items-center gap-1 shrink-0">
                    {isDealer && (
                      <span className="w-5 h-5 rounded-full bg-amber-400 text-slate-950 text-[10px] font-black flex items-center justify-center shadow">
                        D
                      </span>
                    )}
                    {isSb && (
                      <span className="px-1.5 h-5 rounded-full bg-sky-500/25 border border-sky-400/50 text-sky-200 text-[10px] font-bold flex items-center justify-center">
                        SB
                      </span>
                    )}
                    {isBb && (
                      <span className="px-1.5 h-5 rounded-full bg-amber-500/25 border border-amber-400/50 text-amber-200 text-[10px] font-bold flex items-center justify-center">
                        BB
                      </span>
                    )}
                  </div>
                </div>

                {/* Row 2: Chips */}
                <div className="mt-2.5 flex items-baseline justify-between">
                  <span className="text-[11px] text-slate-400">칩</span>
                  <span className="text-lg font-mono font-extrabold text-slate-50">
                    {p.chips.toLocaleString()}
                  </span>
                </div>

                {/* Row 3: Current Street Bet / Status */}
                <div className="mt-1.5 pt-1.5 border-t border-slate-800/80 flex items-center justify-between text-[11px]">
                  {p.is_eliminated ? (
                    <span className="font-bold text-slate-400">
                      탈락 {p.finish_rank ? `(${p.finish_rank}위)` : ''}
                    </span>
                  ) : p.is_folded ? (
                    <span className="font-bold text-rose-400">폴드</span>
                  ) : p.is_all_in ? (
                    <span className="font-bold text-amber-300">ALL-IN</span>
                  ) : (
                    <span className="text-slate-400">이번 라운드</span>
                  )}

                  {!p.is_eliminated && (
                    <span
                      className={`font-mono font-bold ${
                        p.current_bet > 0 ? 'text-emerald-300' : 'text-slate-500'
                      }`}
                    >
                      {p.current_bet > 0 ? `+${p.current_bet.toLocaleString()}` : '-'}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </main>

      {/* Bottom Fixed Action Control Panel */}
      <footer className="sticky bottom-0 z-20 bg-[#07111a]/95 backdrop-blur-md border-t border-emerald-900/60 px-3.5 pt-3 pb-[max(0.9rem,env(safe-area-inset-bottom))]">
        {room.street === 'showdown' ? (
          <ShowdownPanel
            room={room}
            players={players}
            isHost={isHost}
            isBusy={isBusy}
            onResolveShowdown={onResolveShowdown}
          />
        ) : (
          <ActionPanel
            room={room}
            me={me}
            currentTurnPlayer={currentTurnPlayer}
            isBusy={isBusy}
            onAction={onAction}
          />
        )}
      </footer>
    </div>
  );
}
