import { useEffect, useState } from 'react';
import type { ActionType, Player, Room } from '../types/game';
import { getActionBounds } from '../lib/pokerEngine';

interface ActionPanelProps {
  room: Room;
  me: Player | null;
  currentTurnPlayer: Player | null;
  isBusy: boolean;
  onAction: (action: ActionType, raiseTo?: number) => Promise<void>;
}

export function ActionPanel({
  room,
  me,
  currentTurnPlayer,
  isBusy,
  onAction,
}: ActionPanelProps) {
  const isMyTurn = Boolean(
    me &&
      !me.is_eliminated &&
      !me.is_folded &&
      !me.is_all_in &&
      room.current_turn_seat === me.seat_index,
  );

  const bounds = me ? getActionBounds(room, me) : null;
  const [raiseOpen, setRaiseOpen] = useState(false);
  const [raiseAmount, setRaiseAmount] = useState(0);

  // Sync default raise amount whenever it becomes my turn or bet changes
  useEffect(() => {
    if (isMyTurn && bounds) {
      setRaiseAmount(bounds.minRaiseTo);
      setRaiseOpen(false);
    }
  }, [isMyTurn, room.version, bounds?.minRaiseTo]);

  if (!me) {
    return (
      <div className="rounded-2xl bg-slate-900/95 border border-slate-800 p-4 text-center text-sm text-slate-400">
        관전 중입니다.
      </div>
    );
  }

  if (me.is_eliminated) {
    return (
      <div className="rounded-2xl bg-slate-900/95 border border-slate-800 p-4 text-center text-sm text-slate-400">
        탈락했습니다 {me.finish_rank ? `(최종 ${me.finish_rank}위)` : ''} · 남은 경기를 관전 중입니다
      </div>
    );
  }

  if (!isMyTurn || !bounds) {
    let statusMsg = currentTurnPlayer
      ? `${currentTurnPlayer.nickname}님의 차례입니다...`
      : '다음 진행을 기다리는 중...';
    if (me.is_folded) {
      statusMsg = `이번 핸드 폴드 · ${currentTurnPlayer ? `${currentTurnPlayer.nickname}님 차례` : '진행 중'}`;
    } else if (me.is_all_in) {
      statusMsg = '올인 상태입니다 · 쇼다운 대기 중';
    }

    return (
      <div className="space-y-2.5">
        <div className="text-center text-xs font-medium text-slate-400">{statusMsg}</div>
        <div className="grid grid-cols-3 gap-2 opacity-40 pointer-events-none select-none">
          <button
            type="button"
            disabled
            className="py-3.5 rounded-2xl bg-slate-800 text-slate-400 font-bold text-sm"
          >
            폴드
          </button>
          <button
            type="button"
            disabled
            className="py-3.5 rounded-2xl bg-slate-800 text-slate-400 font-bold text-sm"
          >
            체크 / 콜
          </button>
          <button
            type="button"
            disabled
            className="py-3.5 rounded-2xl bg-slate-800 text-slate-400 font-bold text-sm"
          >
            레이즈
          </button>
        </div>
      </div>
    );
  }

  // Quick raise presets (Min, 1/2 Pot, Pot, All-in)
  const clampRaise = (val: number) =>
    Math.min(bounds.maxRaiseTo, Math.max(bounds.minRaiseTo, Math.round(val)));

  const halfPotTarget = clampRaise(room.current_bet + Math.floor((room.pot + bounds.toCall) * 0.5));
  const fullPotTarget = clampRaise(room.current_bet + room.pot + bounds.toCall);

  const presets = [
    { label: 'Min', value: bounds.minRaiseTo },
    { label: '1/2 Pot', value: halfPotTarget },
    { label: 'Pot', value: fullPotTarget },
    { label: 'All-in', value: bounds.maxRaiseTo },
  ];

  const isAllInRaise = raiseAmount >= bounds.maxRaiseTo;
  const raiseVerb = room.current_bet === 0 ? '벳' : '레이즈';

  return (
    <div className="space-y-3">
      {/* Turn Indicator */}
      <div className="flex items-center justify-between px-1">
        <span className="inline-flex items-center gap-1.5 text-xs font-bold text-amber-300">
          <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping" />
          내 차례입니다!
        </span>
        <span className="text-xs font-mono text-slate-300">
          내 칩 <strong className="text-emerald-300">{me.chips.toLocaleString()}</strong>
        </span>
      </div>

      {/* Expandable Raise Controls */}
      {raiseOpen && bounds.canRaise && (
        <div className="rounded-2xl bg-slate-950/90 border border-amber-500/40 p-3.5 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-300">
              {isAllInRaise ? '올인 금액' : `${raiseVerb} 금액`}
            </span>
            <span className="text-lg font-mono font-extrabold text-amber-300">
              {raiseAmount.toLocaleString()}
            </span>
          </div>

          <input
            type="range"
            className="poker-slider w-full"
            min={bounds.minRaiseTo}
            max={bounds.maxRaiseTo}
            step={5}
            value={raiseAmount}
            onChange={(e) => setRaiseAmount(clampRaise(Number(e.target.value)))}
          />

          <div className="grid grid-cols-4 gap-1.5">
            {presets.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => setRaiseAmount(preset.value)}
                className={`py-2 rounded-xl text-xs font-bold border transition active:scale-95 ${
                  raiseAmount === preset.value
                    ? 'bg-amber-500/25 border-amber-400 text-amber-200'
                    : 'bg-slate-900 border-slate-700 text-slate-300 hover:border-slate-500'
                }`}
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              onClick={() => setRaiseOpen(false)}
              className="py-3 rounded-xl bg-slate-800 text-slate-300 text-xs font-semibold"
            >
              취소
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => onAction('raise', raiseAmount)}
              className="col-span-2 py-3 rounded-xl bg-gradient-to-r from-amber-500 to-amber-400 text-slate-950 font-extrabold text-sm shadow-lg shadow-amber-950/50 active:scale-[0.98] disabled:opacity-50"
            >
              {isAllInRaise
                ? `올인 (${raiseAmount.toLocaleString()})`
                : `${raiseVerb} ${raiseAmount.toLocaleString()} 확정`}
            </button>
          </div>
        </div>
      )}

      {/* Primary Thumb-Friendly Action Buttons */}
      <div className="grid grid-cols-3 gap-2.5">
        <button
          type="button"
          disabled={isBusy}
          onClick={() => onAction('fold')}
          className="py-4 rounded-2xl bg-rose-950/80 hover:bg-rose-900/80 border border-rose-500/40 text-rose-200 font-bold text-base active:scale-[0.97] disabled:opacity-50 transition"
        >
          폴드
        </button>

        {bounds.canCheck ? (
          <button
            type="button"
            disabled={isBusy}
            onClick={() => onAction('check')}
            className="py-4 rounded-2xl bg-emerald-700 hover:bg-emerald-600 border border-emerald-400/40 text-white font-bold text-base shadow-lg shadow-emerald-950/60 active:scale-[0.97] disabled:opacity-50 transition"
          >
            체크
          </button>
        ) : (
          <button
            type="button"
            disabled={isBusy}
            onClick={() => onAction('call')}
            className="py-4 rounded-2xl bg-emerald-700 hover:bg-emerald-600 border border-emerald-400/40 text-white font-bold text-sm leading-tight shadow-lg shadow-emerald-950/60 active:scale-[0.97] disabled:opacity-50 transition flex flex-col items-center justify-center"
          >
            <span>{bounds.callAmount >= me.chips ? '올인 콜' : '콜'}</span>
            <span className="text-xs font-mono text-emerald-100 mt-0.5">
              {bounds.callAmount.toLocaleString()}
            </span>
          </button>
        )}

        <button
          type="button"
          disabled={isBusy || !bounds.canRaise}
          onClick={() => setRaiseOpen((prev) => !prev)}
          className={`py-4 rounded-2xl font-bold text-base border active:scale-[0.97] disabled:opacity-35 transition ${
            raiseOpen
              ? 'bg-amber-400 text-slate-950 border-amber-300'
              : 'bg-amber-500/90 hover:bg-amber-400 text-slate-950 border-amber-300/60 shadow-lg shadow-amber-950/50'
          }`}
        >
          {raiseVerb}
        </button>
      </div>
    </div>
  );
}
