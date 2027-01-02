import { useEffect, useRef, useState } from 'react';
import { Minus, PlayCircle, Plus, Timer } from 'lucide-react';
import type { ActionType, Player, Room } from '../types/game';
import { getActionBounds, getBlindInfoFromRoom } from '../lib/pokerEngine';

export interface TurnTimerState {
  active: boolean;
  secondsLeft: number;
  progressPercent: number;
  isUrgentRed: boolean;
  isWarningYellow: boolean;
}

interface ActionPanelProps {
  room: Room;
  me: Player | null;
  currentTurnPlayer: Player | null;
  timerState?: TurnTimerState | null;
  isBusy: boolean;
  onAction: (action: ActionType, raiseTo?: number) => Promise<void>;
  onToggleSitOut?: (sitOut: boolean) => Promise<void>;
}

export function ActionPanel({
  room,
  me,
  currentTurnPlayer,
  timerState,
  isBusy,
  onAction,
  onToggleSitOut,
}: ActionPanelProps) {
  const isMyTurn = Boolean(
    me &&
      !me.is_eliminated &&
      !me.is_folded &&
      !me.is_all_in &&
      room.current_turn_seat === me.seat_index,
  );

  const bounds = me ? getActionBounds(room, me) : null;
  const blind = getBlindInfoFromRoom(room);
  const [raiseOpen, setRaiseOpen] = useState(false);
  const [raiseAmount, setRaiseAmount] = useState(0);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);

  // Sync default raise amount whenever it becomes my turn or bet changes
  useEffect(() => {
    if (isMyTurn && bounds) {
      setRaiseAmount(bounds.minRaiseTo);
      setRaiseOpen(false);
    }
  }, [isMyTurn, room.version, bounds?.minRaiseTo]);

  // Synchronous double-tap / network-lag duplicate action guard
  const submitAction = async (action: ActionType, raiseTo?: number) => {
    if (submittingRef.current || isBusy) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    try {
      await onAction(action, raiseTo);
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const controlsDisabled = isBusy || isSubmitting;

  if (!me) {
    return (
      <div className="rounded-xl arena-inset p-3 text-center text-sm text-slate-400">
        관전 중입니다.
      </div>
    );
  }

  if (me.is_eliminated) {
    return (
      <div className="rounded-xl arena-inset p-3 text-center text-sm text-slate-400">
        탈락했습니다 {me.finish_rank ? `(최종 ${me.finish_rank}위)` : ''} · 남은 경기를 관전 중입니다
      </div>
    );
  }

  // Online mode Sit-Out recovery UI (strictly above Safe-Zone)
  if (room.game_mode === 'online' && me.is_sitting_out && onToggleSitOut) {
    return (
      <div className="rounded-xl arena-inset border-[#D4B982]/35 p-3 space-y-2 text-center">
        <div className="text-xs font-semibold text-[#e8d5ac]">
          자리 비움 상태입니다 · 차례 시 자동 폴드 (블라인드 정상 차감)
        </div>
        <button
          type="button"
          disabled={isBusy}
          onClick={() => void onToggleSitOut(false)}
          className="w-full min-h-[46px] py-2.5 rounded-xl arena-cta-emerald font-black text-sm flex items-center justify-center gap-2 disabled:opacity-50 touch-manipulation transition"
        >
          <PlayCircle className="w-4 h-4" />
          <span>{isBusy ? '복귀 중...' : "게임 복귀 (I'm Back)"}</span>
        </button>
      </div>
    );
  }

  if (!isMyTurn || !bounds) {
    const isFriendlyBotTurn = Boolean(currentTurnPlayer && !room.is_ranked && currentTurnPlayer.is_bot);
    const turnLabel = currentTurnPlayer
      ? isFriendlyBotTurn
        ? `${currentTurnPlayer.nickname} 생각 중...`
        : `${currentTurnPlayer.nickname}님의 차례입니다...`
      : '다음 진행을 기다리는 중...';
    let statusMsg = turnLabel;
    if (me.is_folded) {
      statusMsg = `이번 핸드 폴드 · ${
        currentTurnPlayer
          ? isFriendlyBotTurn
            ? `${currentTurnPlayer.nickname} 생각 중...`
            : `${currentTurnPlayer.nickname}님 차례`
          : '진행 중'
      }`;
    } else if (me.is_all_in) {
      statusMsg = '올인 상태입니다 · 쇼다운 대기 중';
    }

    return (
      <div className="space-y-1.5">
        <div className="text-center text-xs font-medium text-slate-400">{statusMsg}</div>
        <div className="grid grid-cols-3 gap-2 opacity-40 pointer-events-none select-none">
          <button
            type="button"
            disabled
            className="min-h-[46px] py-2.5 rounded-xl bg-[#0e1f24] border border-white/10 text-slate-400 font-bold text-sm touch-manipulation"
          >
            폴드
          </button>
          <button
            type="button"
            disabled
            className="min-h-[46px] py-2.5 rounded-xl bg-[#0e1f24] border border-white/10 text-slate-400 font-bold text-sm touch-manipulation"
          >
            체크 / 콜
          </button>
          <button
            type="button"
            disabled
            className="min-h-[46px] py-2.5 rounded-xl bg-[#0e1f24] border border-white/10 text-slate-400 font-bold text-sm touch-manipulation"
          >
            레이즈
          </button>
        </div>
      </div>
    );
  }

  // Quick raise presets (Min, 1/2 Pot, Pot, All-in)
  const clampRaise = (val: number) => {
    if (!Number.isFinite(val)) return bounds.minRaiseTo;
    return Math.min(bounds.maxRaiseTo, Math.max(bounds.minRaiseTo, Math.round(val)));
  };

  const stepUnit = Math.max(5, blind.bb);
  const halfPotTarget = clampRaise(room.current_bet + Math.floor((room.pot + bounds.toCall) * 0.5));
  const fullPotTarget = clampRaise(room.current_bet + room.pot + bounds.toCall);

  const presets = [
    { label: 'Min', value: bounds.minRaiseTo, isAllIn: false },
    { label: '1/2 팟', value: halfPotTarget, isAllIn: false },
    { label: '팟', value: fullPotTarget, isAllIn: false },
    { label: '올인', value: bounds.maxRaiseTo, isAllIn: true },
  ];

  const isAllInRaise = raiseAmount >= bounds.maxRaiseTo;
  const isAllInCall = !bounds.canCheck && bounds.callAmount >= me.chips;
  const raiseVerb = room.current_bet === 0 ? '벳' : '레이즈';

  // Emerald normally -> Champagne Gold warning -> Coral/Red urgent timeout ONLY (<=5s)
  const barColorClass = timerState?.isUrgentRed
    ? 'bg-rose-500'
    : timerState?.isWarningYellow
      ? 'bg-[#D4B982]'
      : 'bg-emerald-400';

  const timerTextClass = timerState?.isUrgentRed
    ? 'text-rose-400 animate-pulse'
    : timerState?.isWarningYellow
      ? 'text-[#D4B982]'
      : 'text-emerald-300';

  return (
    <div className="space-y-1.5">
      {/* Thin Countdown Progress Bar on My Turn (Online Timed Rooms ONLY) */}
      {timerState?.active && (
        <div className="h-1.5 w-full rounded-full bg-[#041014] border border-white/[0.06] overflow-hidden">
          <div
            className={`h-full rounded-full transition-[width] duration-100 ease-linear ${barColorClass}`}
            style={{ width: `${timerState.progressPercent}%` }}
          />
        </div>
      )}

      {/* Turn Indicator */}
      <div className="flex items-center justify-between px-1">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-extrabold text-emerald-300">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
            내 차례입니다
          </span>
          {timerState?.active && (
            <span
              className={`inline-flex items-center gap-0.5 text-[11px] font-mono font-extrabold tabular-nums ${timerTextClass}`}
            >
              <Timer className="w-3 h-3" />
              {timerState.secondsLeft}초
            </span>
          )}
        </div>
        <span className="text-[11px] font-mono text-slate-300 tabular-nums">
          내 칩 <strong className="text-slate-50 font-extrabold">{me.chips.toLocaleString()}</strong>
        </span>
      </div>

      {/* Expandable Raise Controls (Mind Sports Deep Teal Elevated Surface) */}
      {raiseOpen && bounds.canRaise ? (
        <div className="rounded-2xl arena-elevated border-emerald-400/25 p-2.5 space-y-2">
          {/* Amount Input + Stepper (- / input / +) */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={raiseAmount <= bounds.minRaiseTo}
              onClick={() => setRaiseAmount((prev) => clampRaise(prev - stepUnit))}
              aria-label="금액 감소"
              className="min-h-[42px] min-w-[42px] rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/12 text-slate-200 flex items-center justify-center active:scale-95 disabled:opacity-35 touch-manipulation transition"
            >
              <Minus className="w-4 h-4" />
            </button>

            <div className="flex-1 flex items-center justify-between rounded-xl arena-inset border-white/12 px-3 min-h-[42px]">
              <span
                className={`text-[11px] font-bold shrink-0 ${
                  isAllInRaise ? 'text-[#D4B982]' : 'text-emerald-300'
                }`}
              >
                {isAllInRaise ? '올인' : raiseVerb}
              </span>
              <input
                type="number"
                inputMode="numeric"
                min={bounds.minRaiseTo}
                max={bounds.maxRaiseTo}
                step={5}
                value={raiseAmount}
                onChange={(e) => {
                  const raw = Number(e.target.value);
                  if (!Number.isNaN(raw)) {
                    setRaiseAmount(raw);
                  }
                }}
                onBlur={() => setRaiseAmount((prev) => clampRaise(prev))}
                aria-label="레이즈 금액 입력"
                className={`w-24 bg-transparent text-right text-lg font-mono font-extrabold tabular-nums focus:outline-none ${
                  isAllInRaise ? 'text-[#D4B982]' : 'text-slate-50'
                }`}
              />
            </div>

            <button
              type="button"
              disabled={raiseAmount >= bounds.maxRaiseTo}
              onClick={() => setRaiseAmount((prev) => clampRaise(prev + stepUnit))}
              aria-label="금액 증가"
              className="min-h-[42px] min-w-[42px] rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/12 text-slate-200 flex items-center justify-center active:scale-95 disabled:opacity-35 touch-manipulation transition"
            >
              <Plus className="w-4 h-4" />
            </button>
          </div>

          {/* Slider */}
          <div className="py-1">
            <input
              type="range"
              className="poker-slider w-full touch-manipulation"
              min={bounds.minRaiseTo}
              max={bounds.maxRaiseTo}
              step={5}
              value={clampRaise(raiseAmount)}
              onChange={(e) => setRaiseAmount(clampRaise(Number(e.target.value)))}
            />
          </div>

          {/* Quick Bet Presets */}
          <div className="grid grid-cols-4 gap-1.5">
            {presets.map((preset) => {
              const isSelected = clampRaise(raiseAmount) === preset.value;
              return (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => setRaiseAmount(preset.value)}
                  className={`min-h-[40px] rounded-xl text-xs font-extrabold border transition active:scale-95 touch-manipulation ${
                    isSelected
                      ? preset.isAllIn
                        ? 'bg-[#D4B982]/20 border-[#D4B982]/60 text-[#f3e5c5]'
                        : 'bg-emerald-500/20 border-emerald-400/55 text-emerald-100'
                      : 'bg-white/[0.04] border-white/10 text-slate-300 hover:border-white/20'
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          {/* Cancel & Confirm Raise / All-In */}
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => setRaiseOpen(false)}
              className="min-h-[46px] rounded-xl bg-white/[0.06] hover:bg-white/[0.11] border border-white/12 text-slate-200 text-sm font-bold active:scale-[0.98] disabled:opacity-50 touch-manipulation transition"
            >
              취소
            </button>
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => void submitAction('raise', clampRaise(raiseAmount))}
              className={`col-span-2 min-h-[46px] rounded-xl font-black text-sm disabled:opacity-50 touch-manipulation transition ${
                isAllInRaise ? 'arena-cta-gold' : 'arena-cta-emerald'
              }`}
            >
              {controlsDisabled
                ? '처리 중...'
                : isAllInRaise
                  ? `올인 (${bounds.maxRaiseTo.toLocaleString()})`
                  : `${raiseVerb} ${clampRaise(raiseAmount).toLocaleString()} 확정`}
            </button>
          </div>
        </div>
      ) : (
        /* Primary Role-Hierarchical Action Buttons: Fold (Dark Slate) / Check-Call (Deep Teal Neutral) / Bet-Raise (Emerald) / All-In (Champagne Gold) */
        <div className="grid grid-cols-3 gap-2">
          <button
            type="button"
            disabled={controlsDisabled}
            onClick={() => void submitAction('fold')}
            className="min-h-[48px] py-2.5 rounded-xl bg-[#101e23] hover:bg-[#162930] border border-white/12 text-slate-300 hover:text-slate-100 font-bold text-sm sm:text-base active:scale-[0.97] disabled:opacity-50 touch-manipulation transition"
          >
            폴드
          </button>

          {bounds.canCheck ? (
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => void submitAction('check')}
              className="min-h-[48px] py-2.5 rounded-xl bg-[#123138] hover:bg-[#173f48] border border-white/22 text-slate-50 font-extrabold text-sm sm:text-base active:scale-[0.97] disabled:opacity-50 touch-manipulation transition"
            >
              체크
            </button>
          ) : (
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => void submitAction('call')}
              className={`min-h-[48px] py-2 rounded-xl font-extrabold text-sm leading-tight active:scale-[0.97] disabled:opacity-50 touch-manipulation transition flex flex-col items-center justify-center ${
                isAllInCall
                  ? 'arena-cta-gold'
                  : 'bg-[#123138] hover:bg-[#173f48] border border-white/22 text-slate-50'
              }`}
            >
              <span>{isAllInCall ? '올인 콜' : '콜'}</span>
              <span
                className={`text-xs font-mono tabular-nums mt-0.5 ${
                  isAllInCall ? 'text-[#061317]/85 font-black' : 'text-emerald-300 font-bold'
                }`}
              >
                {bounds.callAmount.toLocaleString()}
              </span>
            </button>
          )}

          <button
            type="button"
            disabled={controlsDisabled || !bounds.canRaise}
            onClick={() => setRaiseOpen(true)}
            className={`min-h-[48px] py-2.5 rounded-xl font-black text-sm sm:text-base disabled:opacity-35 touch-manipulation transition ${
              bounds.minRaiseTo >= bounds.maxRaiseTo ? 'arena-cta-gold' : 'arena-cta-emerald'
            }`}
          >
            {bounds.minRaiseTo >= bounds.maxRaiseTo ? '올인' : raiseVerb}
          </button>
        </div>
      )}
    </div>
  );
}
