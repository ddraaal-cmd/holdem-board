import { useEffect, useState } from 'react';
import { ArrowRight, Loader2, Sparkles, Timer, Trophy } from 'lucide-react';
import type { HandSettlementRecord, Player, Room } from '../types/game';
import { getNextHandBlindPreview } from '../lib/pokerEngine';
import {
  formatShowdownResultSummary,
  getAutoNextHandDelayMs,
  NON_HOST_AUTO_NEXT_FAILOVER_MS,
  type ShowdownStage,
} from '../lib/showdownSequence';
import { resolveRoomTurnTimerSeconds } from '../lib/turnTimer';

interface OnlineShowdownPanelProps {
  room: Room;
  players: Player[];
  settlement: HandSettlementRecord | null;
  showdownStage: ShowdownStage;
  settledEnteredAtMs: number | null;
  revealedCount: number;
  totalContenders: number;
  selectedPotIndex: number;
  onSelectPotIndex: (index: number) => void;
  isHost: boolean;
  isBusy: boolean;
  isSettling: boolean;
  onStartNextHand: () => Promise<void>;
  onAutoStartNextHand: (expectedHandNumber: number) => Promise<void>;
}

export function OnlineShowdownPanel({
  room,
  players,
  settlement,
  showdownStage,
  settledEnteredAtMs,
  revealedCount,
  totalContenders,
  selectedPotIndex,
  onSelectPotIndex,
  isHost,
  isBusy,
  isSettling,
  onStartNextHand,
  onAutoStartNextHand,
}: OnlineShowdownPanelProps) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const isSettledStage = Boolean(
    settlement && showdownStage === 'settled' && settledEnteredAtMs !== null,
  );
  const survivorsCount = players.filter((p) => !p.is_eliminated && p.chips > 0).length;
  const effectiveTurnTimer = resolveRoomTurnTimerSeconds(room);

  // Fold win: 5s | Showdown (Ranked & Friendly identically): 8s — ALWAYS counted from `settledEnteredAtMs`
  const autoNextDurationMs = settlement
    ? getAutoNextHandDelayMs(settlement.settlement_type)
    : 8000;
  const autoNextMaxSeconds = Math.ceil(autoNextDurationMs / 1000);

  const isAutoNextEnabled = Boolean(
    isSettledStage &&
      room.game_mode === 'online' &&
      effectiveTurnTimer !== null &&
      effectiveTurnTimer > 0 &&
      room.status === 'playing' &&
      survivorsCount >= 2,
  );

  // Countdown tick ONLY runs after entering 'settled' (zero countdown movement during reveal/suspense)
  useEffect(() => {
    if (!isAutoNextEnabled || settledEnteredAtMs === null) return;
    setNowMs(Date.now());
    const interval = window.setInterval(() => {
      setNowMs(Date.now());
    }, 100);
    return () => window.clearInterval(interval);
  }, [isAutoNextEnabled, settledEnteredAtMs, settlement?.hand_number]);

  const autoNextRemainingMs =
    isAutoNextEnabled && settledEnteredAtMs !== null
      ? settledEnteredAtMs + autoNextDurationMs - nowMs
      : autoNextDurationMs;
  const autoNextSeconds = Math.max(
    0,
    Math.min(autoNextMaxSeconds, Math.ceil(autoNextRemainingMs / 1000)),
  );
  const autoNextProgressPercent = Math.max(
    0,
    Math.min(100, (autoNextRemainingMs / autoNextDurationMs) * 100),
  );

  // Trigger idempotent server auto_start_next_hand strictly AFTER the post-settled countdown completes.
  // Non-host failover waits an extra 2.5s grace period so it never cuts short a host with 1 more opponent (1.0s) to flip.
  useEffect(() => {
    if (!isAutoNextEnabled || !settlement || !isSettledStage) return;
    const triggerThresholdMs = isHost ? 0 : -NON_HOST_AUTO_NEXT_FAILOVER_MS;
    if (autoNextRemainingMs <= triggerThresholdMs) {
      void onAutoStartNextHand(room.hand_number);
    }
  }, [
    isAutoNextEnabled,
    settlement,
    isSettledStage,
    isHost,
    autoNextRemainingMs,
    room.hand_number,
    onAutoStartNextHand,
  ]);

  const contenders = players.filter((p) => !p.is_eliminated && !p.is_folded);
  const communityCount = (room.community_cards ?? []).length;

  // Compact spoiler-free status bar during runout / revealing / suspense
  // (never reveals winner or ticks/enables next-hand countdown early)
  if (!settlement || !isSettledStage) {
    let statusLabel = '쇼다운 패 공개 중...';
    let accentClass = 'bg-sky-950/50 border-sky-500/40 text-sky-200';
    let showSuspenseSparkle = false;

    if (showdownStage === 'runout' || (contenders.length > 1 && communityCount < 5)) {
      statusLabel = `올인 런아웃 진행 중 (${communityCount}/5)`;
    } else if (showdownStage === 'suspense') {
      statusLabel = '승자 판정 중...';
      accentClass = 'bg-amber-950/45 border-amber-400/50 text-amber-200';
      showSuspenseSparkle = true;
    } else if (contenders.length === 1) {
      statusLabel = '전원 폴드 · 팟 정산 중...';
    } else if (settlement && totalContenders >= 3) {
      statusLabel = `쇼다운 패 공개 중 (${Math.min(revealedCount, totalContenders)}/${totalContenders})`;
    } else if (isSettling) {
      statusLabel = '쇼다운 족보 판정 중...';
    }

    return (
      <div
        className={`min-h-[68px] rounded-2xl border px-3 py-2.5 flex items-center justify-center gap-2 transition-colors ${accentClass}`}
      >
        {showSuspenseSparkle ? (
          <Sparkles className="w-4 h-4 text-amber-300 animate-pulse shrink-0" />
        ) : (
          <Loader2 className="w-4 h-4 animate-spin shrink-0" />
        )}
        <span className="text-xs sm:text-sm font-extrabold tracking-tight">{statusLabel}</span>
      </div>
    );
  }

  const data = settlement.result_json;
  const hasMultiplePots = data.potResults.length > 1;
  const summary = formatShowdownResultSummary(settlement, players, selectedPotIndex);

  const nextBlindPreview = getNextHandBlindPreview(room, survivorsCount);
  const nextBlind = nextBlindPreview.nextBlind;
  const isBlindUpNext = nextBlindPreview.isBlindUpNext;

  const countdownSuffix = isAutoNextEnabled
    ? autoNextSeconds > 0
      ? ` (${autoNextSeconds}초)`
      : ' (진행 중...)'
    : '';

  const hostButtonLabel = isBusy
    ? '다음 핸드 준비 중...'
    : isBlindUpNext
      ? `다음 핸드 시작 · 업 ${nextBlind.sb}/${nextBlind.bb}${countdownSuffix}`
      : `다음 핸드 시작${countdownSuffix}`;

  const guestStatusLabel = isAutoNextEnabled
    ? autoNextSeconds > 0
      ? `다음 핸드 시작 (${autoNextSeconds}초)`
      : '다음 핸드 시작 중...'
    : '방장이 다음 핸드를 시작하면 진행됩니다';

  return (
    <div className="space-y-1.5">
      {/* Compact Single-Line Winner Summary (Integrated cleanly into bottom action bar) */}
      <div className="flex items-center justify-between gap-2 px-1 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <Trophy className="w-3.5 h-3.5 text-amber-300 shrink-0" />
          <span
            title={summary.headline}
            className="text-xs sm:text-[13px] font-extrabold text-amber-100 truncate"
          >
            {summary.headline}
          </span>
        </div>

        {/* Inline compact side-pot tabs (ONLY rendered when 2+ side pots exist) */}
        {hasMultiplePots && (
          <div className="flex items-center gap-1 shrink-0">
            {data.potResults.map((pot, idx) => {
              const isSelected = idx === selectedPotIndex;
              return (
                <button
                  key={pot.potIndex}
                  type="button"
                  onClick={() => onSelectPotIndex(idx)}
                  className={`px-1.5 py-0.5 rounded-md border text-[10px] font-bold transition touch-manipulation ${
                    isSelected
                      ? 'bg-amber-400/20 border-amber-400/75 text-amber-200'
                      : 'bg-slate-900/90 border-slate-700 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {pot.potIndex === 0 ? '메인' : `사이드${pot.potIndex}`}
                </button>
              );
            })}
          </div>
        )}

        {!hasMultiplePots && summary.uncalledText && (
          <span className="text-[10px] font-mono font-semibold text-sky-300 shrink-0">
            {summary.uncalledText}
          </span>
        )}
      </div>

      {/* Single Compact Action Button with Embedded Countdown & Progress Bar */}
      {isHost ? (
        <button
          type="button"
          disabled={isBusy}
          onClick={() => void onStartNextHand()}
          className="relative overflow-hidden w-full min-h-[48px] py-2.5 px-3 rounded-2xl font-extrabold text-sm flex items-center justify-center gap-1.5 bg-gradient-to-r from-amber-500 to-amber-400 hover:from-amber-400 hover:to-amber-300 text-slate-950 shadow-lg shadow-amber-950/60 active:scale-[0.99] disabled:opacity-50 touch-manipulation transition"
        >
          <span className="truncate">{hostButtonLabel}</span>
          <ArrowRight className="w-4 h-4 shrink-0" />
          {isAutoNextEnabled && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-slate-950/25"
            >
              <span
                className="block h-full bg-slate-950/55 transition-[width] duration-100 ease-linear"
                style={{ width: `${autoNextProgressPercent}%` }}
              />
            </span>
          )}
        </button>
      ) : (
        <div className="relative overflow-hidden w-full min-h-[48px] px-3 py-2.5 rounded-2xl bg-slate-900/95 border border-emerald-700/50 flex items-center justify-center gap-1.5 text-xs sm:text-sm font-bold text-emerald-200">
          {isAutoNextEnabled && <Timer className="w-3.5 h-3.5 text-amber-300 shrink-0" />}
          <span className="truncate">{guestStatusLabel}</span>
          {isAutoNextEnabled && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-slate-800"
            >
              <span
                className="block h-full bg-emerald-400 transition-[width] duration-100 ease-linear"
                style={{ width: `${autoNextProgressPercent}%` }}
              />
            </span>
          )}
        </div>
      )}
    </div>
  );
}
