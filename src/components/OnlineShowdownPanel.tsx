import { useEffect, useState } from 'react';
import { ArrowRight, ChevronDown, ChevronUp, Loader2, RotateCcw, Timer, Trophy } from 'lucide-react';
import type { HandSettlementRecord, Player, Room } from '../types/game';
import { getNextHandBlindPreview } from '../lib/pokerEngine';
import { resolveRoomTurnTimerSeconds } from '../lib/turnTimer';
import type { DeckColorMode } from '../lib/uiPrefs';
import { PlayingCard } from './PlayingCard';

const AUTO_NEXT_HAND_MS = 5000;

interface OnlineShowdownPanelProps {
  room: Room;
  players: Player[];
  settlement: HandSettlementRecord | null;
  serverClockOffsetMs: number;
  deckColorMode: DeckColorMode;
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
  serverClockOffsetMs,
  deckColorMode,
  selectedPotIndex,
  onSelectPotIndex,
  isHost,
  isBusy,
  isSettling,
  onStartNextHand,
  onAutoStartNextHand,
}: OnlineShowdownPanelProps) {
  // Compact by default so 5 community cards & highlights stay 100% unobstructed on 375x667
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const survivorsCount = players.filter((p) => !p.is_eliminated && p.chips > 0).length;
  const effectiveTurnTimer = resolveRoomTurnTimerSeconds(room);
  const isAutoNextEnabled = Boolean(
    settlement &&
      room.game_mode === 'online' &&
      effectiveTurnTimer !== null &&
      effectiveTurnTimer > 0 &&
      room.status === 'playing' &&
      survivorsCount >= 2,
  );

  useEffect(() => {
    if (!isAutoNextEnabled || !settlement) return;
    setNowMs(Date.now());
    const interval = window.setInterval(() => {
      setNowMs(Date.now());
    }, 100);
    return () => window.clearInterval(interval);
  }, [isAutoNextEnabled, settlement?.hand_number, settlement?.created_at]);

  const settledAtMs = settlement ? new Date(settlement.created_at).getTime() : 0;
  const hasValidSettledAt = Number.isFinite(settledAtMs) && settledAtMs > 0;
  const estimatedServerNow = nowMs + serverClockOffsetMs;
  const autoNextRemainingMs =
    isAutoNextEnabled && hasValidSettledAt
      ? settledAtMs + AUTO_NEXT_HAND_MS - estimatedServerNow
      : AUTO_NEXT_HAND_MS;
  const autoNextSeconds = Math.max(0, Math.min(5, Math.ceil(autoNextRemainingMs / 1000)));
  const autoNextProgressPercent = Math.max(
    0,
    Math.min(100, (autoNextRemainingMs / AUTO_NEXT_HAND_MS) * 100),
  );

  // Trigger idempotent server auto_start_next_hand after 5s (host at 5.0s, others at 5.35s fallback)
  useEffect(() => {
    if (!isAutoNextEnabled || !settlement) return;
    const triggerThresholdMs = isHost ? 0 : -350;
    if (autoNextRemainingMs <= triggerThresholdMs) {
      void onAutoStartNextHand(room.hand_number);
    }
  }, [
    isAutoNextEnabled,
    settlement,
    isHost,
    autoNextRemainingMs,
    room.hand_number,
    onAutoStartNextHand,
  ]);

  const contenders = players.filter((p) => !p.is_eliminated && !p.is_folded);
  const communityCount = (room.community_cards ?? []).length;

  // Still running out community cards or settling atomically on server
  if (!settlement) {
    let statusTitle = '쇼다운 정산 중...';
    let statusDesc = '서버에서 족보 판정 및 팟 정산을 처리하고 있습니다.';

    if (contenders.length === 1) {
      statusTitle = '전원 폴드 · 자동 정산 중...';
      statusDesc = '카드 공개 없이 단독 생존자에게 팟을 지급합니다.';
    } else if (communityCount < 5) {
      statusTitle = `올인 런아웃 진행 중 (${communityCount}/5)`;
      statusDesc = '생존자 카드가 공개되었습니다. 남은 보드를 순차 오픈합니다.';
    } else if (isSettling) {
      statusTitle = '쇼다운 팟 정산 중...';
      statusDesc = '7장 족보 판정과 사이드 팟 분배를 반영 중입니다.';
    }

    return (
      <div className="rounded-xl bg-sky-950/45 border border-sky-500/40 px-3 py-2.5 text-center space-y-0.5">
        <div className="flex items-center justify-center gap-2 text-sky-300 font-bold text-xs">
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
          <span>{statusTitle}</span>
        </div>
        <p className="text-[11px] text-slate-300">{statusDesc}</p>
      </div>
    );
  }

  const data = settlement.result_json;
  const nickById = new Map<string, string>();
  for (const p of players) {
    nickById.set(p.id, p.nickname);
    if (p.user_id) nickById.set(p.user_id, p.nickname);
  }
  const uncalledEntries = Object.entries(data.uncalledRefunds ?? {}).filter(([, amt]) => amt > 0);
  const hasMultiplePots = data.potResults.length > 1;

  const activePot = data.potResults[selectedPotIndex] ?? data.potResults[0] ?? null;
  const activeWinnerIds = new Set(activePot?.winnerUserIds ?? []);
  const activeBestFive = new Set<string>();
  if (data.settlementType === 'showdown' && activePot) {
    for (const c of data.contenders) {
      const cKey = c.playerId ?? c.userId;
      if (activeWinnerIds.has(cKey) || activeWinnerIds.has(c.userId)) {
        for (const card of c.bestFive) {
          activeBestFive.add(card);
        }
      }
    }
  }

  const aliveSurvivors = players.filter((p) => !p.is_eliminated && p.chips > 0).length;
  const nextBlindPreview = getNextHandBlindPreview(room, aliveSurvivors);
  const nextBlind = nextBlindPreview.nextBlind;
  const isBlindUpNext = nextBlindPreview.isBlindUpNext;
  const hasExpandableDetails =
    (data.settlementType === 'showdown' && data.contenders.length > 0) ||
    uncalledEntries.length > 0;

  return (
    <div className="space-y-1.5">
      {/* Compact Header Row with Details Toggle */}
      <div className="flex items-center justify-between gap-2 px-0.5">
        <div className="flex items-center gap-1.5 text-xs font-bold text-amber-300 min-w-0">
          <Trophy className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">
            {data.settlementType === 'fold_win'
              ? '전원 폴드 승리 (비공개)'
              : activePot?.winningHandName
                ? `${activePot.potName} · ${activePot.winningHandName}`
                : '쇼다운 정산 완료'}
          </span>
        </div>

        {hasExpandableDetails && (
          <button
            type="button"
            onClick={() => setDetailsExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-[10px] font-semibold text-slate-200 active:scale-95 touch-manipulation shrink-0"
          >
            <span>{detailsExpanded ? '상세 접기' : '상세 보기'}</span>
            {detailsExpanded ? (
              <ChevronDown className="w-3 h-3 text-slate-400" />
            ) : (
              <ChevronUp className="w-3 h-3 text-amber-300" />
            )}
          </button>
        )}
      </div>

      {/* Compact Pot Selector Pills (Horizontal scroll if 3+ side pots; tappable to switch bestFive highlight) */}
      {data.potResults.length > 0 && (
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
          {data.potResults.map((pot, idx) => {
            const isSelected = idx === selectedPotIndex || (!hasMultiplePots && idx === 0);
            const isInteractive = hasMultiplePots && data.settlementType === 'showdown';

            return (
              <button
                key={pot.potIndex}
                type="button"
                disabled={!isInteractive}
                onClick={() => onSelectPotIndex(idx)}
                className={`shrink-0 flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-[11px] transition touch-manipulation ${
                  isSelected
                    ? 'bg-emerald-950/75 border-amber-400/70 text-slate-100'
                    : 'bg-slate-900/80 border-slate-800 text-slate-300 hover:border-slate-600'
                } ${isInteractive ? 'cursor-pointer active:scale-[0.98]' : 'cursor-default'}`}
              >
                <span className="font-bold text-emerald-200">{pot.potName}</span>
                <span className="flex items-center gap-1">
                  {pot.winnerUserIds.map((uid) => {
                    const name = nickById.get(uid) ?? '플레이어';
                    const amt = pot.payouts[uid] ?? 0;
                    const gotOddChip = pot.oddChipUserIds.includes(uid);
                    return (
                      <span key={`${pot.potIndex}-${uid}`} className="inline-flex items-center gap-0.5">
                        <strong className="text-amber-300">{name}</strong>
                        <span className="font-mono font-bold text-emerald-300">
                          +{amt.toLocaleString()}
                        </span>
                        {gotOddChip && (
                          <span className="text-[9px] font-bold px-1 rounded bg-amber-400/25 text-amber-200">
                            +1
                          </span>
                        )}
                      </span>
                    );
                  })}
                </span>
              </button>
            );
          })}

          {uncalledEntries.length > 0 && !detailsExpanded && (
            <span className="shrink-0 inline-flex items-center gap-1 px-2 py-1.5 rounded-xl bg-slate-900/80 border border-slate-700/70 text-[10px] font-mono text-sky-300">
              <RotateCcw className="w-3 h-3" />
              {uncalledEntries
                .map(([uid, amt]) => `${nickById.get(uid) ?? '유저'} +${amt.toLocaleString()}`)
                .join(', ')}
            </span>
          )}
        </div>
      )}

      {/* Collapsible Detail Drawer (internal scroll, bounded height so board stays visible) */}
      {detailsExpanded && hasExpandableDetails && (
        <div className="max-h-32 overflow-y-auto overscroll-contain space-y-1.5 rounded-xl bg-slate-950/90 border border-slate-800 p-2">
          {data.settlementType === 'showdown' && data.contenders.length > 0 && (
            <div className="space-y-1">
              {data.contenders.map((c) => {
                const cKey = c.playerId ?? c.userId;
                const isHighlightedWinner =
                  activeWinnerIds.has(cKey) || activeWinnerIds.has(c.userId);
                return (
                  <div
                    key={cKey}
                    className={`flex items-center justify-between gap-2 text-xs py-0.5 px-1 rounded-lg ${
                      isHighlightedWinner ? 'bg-amber-500/10' : ''
                    }`}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <div className="flex items-center gap-1 shrink-0">
                        {c.cards.map((code, idx) => (
                          <PlayingCard
                            key={`${c.userId}-${idx}-${code}`}
                            code={code}
                            size="xs"
                            deckColorMode={deckColorMode}
                            highlight={
                              isHighlightedWinner && activeBestFive.has(code)
                                ? 'winner'
                                : 'dimmed'
                            }
                          />
                        ))}
                      </div>
                      <span
                        className={`font-bold truncate ${
                          isHighlightedWinner ? 'text-amber-300' : 'text-slate-300'
                        }`}
                      >
                        {c.nickname}
                      </span>
                    </div>
                    <span
                      className={`text-[11px] font-semibold shrink-0 ${
                        isHighlightedWinner ? 'text-emerald-300' : 'text-slate-400'
                      }`}
                    >
                      {c.handName}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {uncalledEntries.length > 0 && (
            <div className="pt-1 border-t border-slate-800 flex items-center justify-between gap-2 text-[11px]">
              <span className="inline-flex items-center gap-1 text-slate-400 shrink-0">
                <RotateCcw className="w-3 h-3 text-sky-400" />
                언콜드 벳 반환
              </span>
              <span className="font-mono font-bold text-sky-300 truncate">
                {uncalledEntries
                  .map(([uid, amt]) => `${nickById.get(uid) ?? '플레이어'} +${amt.toLocaleString()}`)
                  .join(' · ')}
              </span>
            </div>
          )}
        </div>
      )}

      {/* Next Hand Action (with 5s Auto Next Hand Countdown in Timed Online Rooms) */}
      {isHost ? (
        <div className="space-y-1.5">
          {isAutoNextEnabled && (
            <div className="space-y-1 px-0.5">
              <div className="flex items-center justify-between gap-2 text-[11px] font-semibold">
                <span className="inline-flex items-center gap-1 text-emerald-300">
                  <Timer className="w-3 h-3 text-amber-300 shrink-0" />
                  <span>
                    {autoNextSeconds > 0
                      ? `${autoNextSeconds}초 후 다음 핸드 자동 시작`
                      : '다음 핸드 자동 시작 중...'}
                  </span>
                </span>
                <span className="text-[10px] text-slate-400 shrink-0">바로 시작 가능</span>
              </div>
              <div className="h-1 w-full rounded-full bg-slate-800/90 overflow-hidden">
                <div
                  className="h-full rounded-full bg-amber-400 transition-[width] duration-100 ease-linear"
                  style={{ width: `${autoNextProgressPercent}%` }}
                />
              </div>
            </div>
          )}
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void onStartNextHand()}
            className="w-full min-h-[46px] py-2.5 rounded-2xl font-extrabold text-sm flex items-center justify-center gap-2 bg-gradient-to-r from-amber-500 to-amber-400 text-slate-950 shadow-lg shadow-amber-950/60 active:scale-[0.99] disabled:opacity-50 touch-manipulation transition"
          >
            <span>
              {isBusy
                ? '다음 핸드 준비 중...'
                : isBlindUpNext
                  ? `다음 핸드 시작 (블라인드 업 ${nextBlind.sb}/${nextBlind.bb})`
                  : '다음 핸드 시작'}
            </span>
            <ArrowRight className="w-4 h-4" />
          </button>
        </div>
      ) : isAutoNextEnabled ? (
        <div className="w-full min-h-[46px] flex flex-col justify-center rounded-2xl px-3 py-2 bg-slate-900/90 border border-emerald-700/50 space-y-1.5">
          <div className="flex items-center justify-center gap-1.5 text-xs font-bold text-emerald-300">
            <Timer className="w-3.5 h-3.5 text-amber-300 shrink-0" />
            <span>
              {autoNextSeconds > 0
                ? `${autoNextSeconds}초 후 다음 핸드 자동 시작`
                : '다음 핸드 자동 시작 중...'}
            </span>
          </div>
          <div className="h-1 w-full rounded-full bg-slate-800 overflow-hidden">
            <div
              className="h-full rounded-full bg-emerald-400 transition-[width] duration-100 ease-linear"
              style={{ width: `${autoNextProgressPercent}%` }}
            />
          </div>
        </div>
      ) : (
        <div className="w-full min-h-[44px] flex items-center justify-center rounded-2xl text-center text-xs font-medium text-slate-300 bg-slate-900/90 border border-slate-800">
          정산 완료 · 방장이 다음 핸드를 시작하면 진행됩니다
        </div>
      )}
    </div>
  );
}
