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
      <div className="rounded-2xl bg-slate-900/95 border border-slate-800 p-3.5 text-center text-sm text-slate-400">
        관전 중입니다.
      </div>
    );
  }

  if (me.is_eliminated) {
    return (
      <div className="rounded-2xl bg-slate-900/95 border border-slate-800 p-3.5 text-center text-sm text-slate-400">
        탈락했습니다 {me.finish_rank ? `(최종 ${me.finish_rank}위)` : ''} · 남은 경기를 관전 중입니다
      </div>
    );
  }

  // Online mode Sit-Out recovery UI (strictly above Safe-Zone)
  if (room.game_mode === 'online' && me.is_sitting_out && onToggleSitOut) {
    return (
      <div className="rounded-2xl bg-amber-950/45 border border-amber-500/45 p-3 space-y-2 text-center">
        <div className="text-xs font-semibold text-amber-200">
          자리 비움 상태입니다 · 차례 시 자동 폴드 (블라인드 정상 차감)
        </div>
        <button
          type="button"
          disabled={isBusy}
          onClick={() => void onToggleSitOut(false)}
          className="w-full min-h-[48px] py-2.5 rounded-2xl font-extrabold text-sm flex items-center justify-center gap-2 bg-gradient-to-r from-emerald-500 to-emerald-400 text-slate-950 shadow-lg shadow-emerald-950/60 active:scale-[0.98] disabled:opacity-50 touch-manipulation transition"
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
      <div className="space-y-2">
        <div className="text-center text-xs font-medium text-slate-400">{statusMsg}</div>
        <div className="grid grid-cols-3 gap-2 opacity-40 pointer-events-none select-none">
          <button
            type="button"
            disabled
            className="min-h-[48px] py-3 rounded-2xl bg-slate-800 text-slate-400 font-bold text-sm touch-manipulation"
          >
            폴드
          </button>
          <button
            type="button"
            disabled
            className="min-h-[48px] py-3 rounded-2xl bg-slate-800 text-slate-400 font-bold text-sm touch-manipulation"
          >
            체크 / 콜
          </button>
          <button
            type="button"
            disabled
            className="min-h-[48px] py-3 rounded-2xl bg-slate-800 text-slate-400 font-bold text-sm touch-manipulation"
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
    { label: 'Min', value: bounds.minRaiseTo },
    { label: '1/2 팟', value: halfPotTarget },
    { label: '팟', value: fullPotTarget },
    { label: '올인', value: bounds.maxRaiseTo },
  ];

  const isAllInRaise = raiseAmount >= bounds.maxRaiseTo;
  const raiseVerb = room.current_bet === 0 ? '벳' : '레이즈';

  const barColorClass = timerState?.isUrgentRed
    ? 'bg-rose-500'
    : timerState?.isWarningYellow
      ? 'bg-amber-400'
      : 'bg-emerald-400';

  const timerTextClass = timerState?.isUrgentRed
    ? 'text-rose-400 animate-pulse'
    : timerState?.isWarningYellow
      ? 'text-amber-300'
      : 'text-emerald-300';

  return (
    <div className="space-y-1.5">
      {/* Thin Countdown Progress Bar on My Turn (Online Timed Rooms ONLY) */}
      {timerState?.active && (
        <div className="h-1.5 w-full rounded-full bg-slate-800/90 overflow-hidden">
          <div
            className={`h-full rounded-full transition-[width] duration-100 ease-linear ${barColorClass}`}
            style={{ width: `${timerState.progressPercent}%` }}
          />
        </div>
      )}

      {/* Turn Indicator */}
      <div className="flex items-center justify-between px-1">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-amber-300">
            <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping" />
            내 차례입니다!
          </span>
          {timerState?.active && (
            <span
              className={`inline-flex items-center gap-0.5 text-[11px] font-mono font-extrabold ${timerTextClass}`}
            >
              <Timer className="w-3 h-3" />
              {timerState.secondsLeft}초
            </span>
          )}
        </div>
        <span className="text-[11px] font-mono text-slate-300">
          내 칩 <strong className="text-emerald-300">{me.chips.toLocaleString()}</strong>
        </span>
      </div>

      {/* Expandable Raise Controls (replaces primary bar so confirm button always sits cleanly above Safe-Zone) */}
      {raiseOpen && bounds.canRaise ? (
        <div className="rounded-2xl bg-slate-950/95 border border-amber-500/45 p-2.5 space-y-2">
          {/* Amount Input + Stepper (- / input / +) */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={raiseAmount <= bounds.minRaiseTo}
              onClick={() => setRaiseAmount((prev) => clampRaise(prev - stepUnit))}
              aria-label="금액 감소"
              className="min-h-[44px] min-w-[44px] rounded-xl bg-slate-900 border border-slate-700 text-slate-200 flex items-center justify-center active:scale-95 disabled:opacity-35 touch-manipulation transition"
            >
              <Minus className="w-4 h-4" />
            </button>

            <div className="flex-1 flex items-center justify-between rounded-xl bg-slate-900 border border-amber-500/35 px-3 min-h-[44px]">
              <span className="text-[11px] font-semibold text-slate-400 shrink-0">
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
                className="w-24 bg-transparent text-right text-lg font-mono font-extrabold text-amber-300 focus:outline-none"
              />
            </div>

            <button
              type="button"
              disabled={raiseAmount >= bounds.maxRaiseTo}
              onClick={() => setRaiseAmount((prev) => clampRaise(prev + stepUnit))}
              aria-label="금액 증가"
              className="min-h-[44px] min-w-[44px] rounded-xl bg-slate-900 border border-slate-700 text-slate-200 flex items-center justify-center active:scale-95 disabled:opacity-35 touch-manipulation transition"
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
            {presets.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => setRaiseAmount(preset.value)}
                className={`min-h-[44px] rounded-xl text-xs font-bold border transition active:scale-95 touch-manipulation ${
                  clampRaise(raiseAmount) === preset.value
                    ? 'bg-amber-500/25 border-amber-400 text-amber-200'
                    : 'bg-slate-900 border-slate-700 text-slate-300 hover:border-slate-500'
                }`}
              >
                {preset.label}
              </button>
            ))}
          </div>

          {/* Cancel & Confirm Raise */}
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => setRaiseOpen(false)}
              className="min-h-[48px] rounded-2xl bg-slate-800 border border-slate-700 text-slate-200 text-sm font-bold active:scale-[0.98] disabled:opacity-50 touch-manipulation transition"
            >
              취소
            </button>
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => void submitAction('raise', clampRaise(raiseAmount))}
              className="col-span-2 min-h-[48px] rounded-2xl bg-gradient-to-r from-amber-500 to-amber-400 text-slate-950 font-extrabold text-sm shadow-lg shadow-amber-950/50 active:scale-[0.98] disabled:opacity-50 touch-manipulation transition"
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
        /* Primary Thumb-Friendly Action Buttons */
        <div className="grid grid-cols-3 gap-2">
          <button
            type="button"
            disabled={controlsDisabled}
            onClick={() => void submitAction('fold')}
            className="min-h-[50px] py-3 rounded-2xl bg-rose-950/80 hover:bg-rose-900/80 border border-rose-500/40 text-rose-200 font-bold text-base active:scale-[0.97] disabled:opacity-50 touch-manipulation transition"
          >
            폴드
          </button>

          {bounds.canCheck ? (
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => void submitAction('check')}
              className="min-h-[50px] py-3 rounded-2xl bg-emerald-700 hover:bg-emerald-600 border border-emerald-400/40 text-white font-bold text-base shadow-lg shadow-emerald-950/60 active:scale-[0.97] disabled:opacity-50 touch-manipulation transition"
            >
              체크
            </button>
          ) : (
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => void submitAction('call')}
              className="min-h-[50px] py-2.5 rounded-2xl bg-emerald-700 hover:bg-emerald-600 border border-emerald-400/40 text-white font-bold text-sm leading-tight shadow-lg shadow-emerald-950/60 active:scale-[0.97] disabled:opacity-50 touch-manipulation transition flex flex-col items-center justify-center"
            >
              <span>{bounds.callAmount >= me.chips ? '올인 콜' : '콜'}</span>
              <span className="text-xs font-mono text-emerald-100 mt-0.5">
                {bounds.callAmount.toLocaleString()}
              </span>
            </button>
          )}

          <button
            type="button"
            disabled={controlsDisabled || !bounds.canRaise}
            onClick={() => setRaiseOpen(true)}
            className="min-h-[50px] py-3 rounded-2xl font-bold text-base border bg-amber-500/90 hover:bg-amber-400 text-slate-950 border-amber-300/60 shadow-lg shadow-amber-950/50 active:scale-[0.97] disabled:opacity-35 touch-manipulation transition"
          >
            {raiseVerb}
          </button>
        </div>
      )}
    </div>
  );
}
