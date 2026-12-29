import { ArrowRight, Loader2, RotateCcw, Sparkles, Trophy } from 'lucide-react';
import type { HandSettlementRecord, Player, Room } from '../types/game';
import { getBlindInfo } from '../lib/pokerEngine';
import type { DeckColorMode } from '../lib/uiPrefs';
import { PlayingCard } from './PlayingCard';

interface OnlineShowdownPanelProps {
  room: Room;
  players: Player[];
  settlement: HandSettlementRecord | null;
  deckColorMode: DeckColorMode;
  selectedPotIndex: number;
  onSelectPotIndex: (index: number) => void;
  isHost: boolean;
  isBusy: boolean;
  isSettling: boolean;
  onStartNextHand: () => Promise<void>;
}

export function OnlineShowdownPanel({
  room,
  players,
  settlement,
  deckColorMode,
  selectedPotIndex,
  onSelectPotIndex,
  isHost,
  isBusy,
  isSettling,
  onStartNextHand,
}: OnlineShowdownPanelProps) {
  const contenders = players.filter((p) => !p.is_eliminated && !p.is_folded);
  const communityCount = (room.community_cards ?? []).length;

  // Still running out community cards or settling atomically on server
  if (!settlement) {
    let statusTitle = '쇼다운 정산 중...';
    let statusDesc = '서버에서 족보 판정 및 팟 정산을 처리하고 있습니다.';

    if (contenders.length === 1) {
      statusTitle = '전원 폴드 · 자동 정산 중...';
      statusDesc = '카드 공개 없이 단독 생존자에게 팟을 지급하고 있습니다.';
    } else if (communityCount < 5) {
      statusTitle = `올인 런아웃 진행 중 (${communityCount}/5)`;
      statusDesc = '생존자 카드가 공개되었습니다. 남은 보드 카드를 순차 오픈합니다.';
    } else if (isSettling) {
      statusTitle = '쇼다운 팟 정산 중...';
      statusDesc = '7장 족보 판정과 사이드 팟 분배를 반영하고 있습니다.';
    }

    return (
      <div className="rounded-2xl bg-sky-950/45 border border-sky-500/40 p-4 text-center space-y-1.5">
        <div className="flex items-center justify-center gap-2 text-sky-300 font-bold text-sm">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>{statusTitle}</span>
        </div>
        <p className="text-xs text-slate-300">{statusDesc}</p>
      </div>
    );
  }

  const data = settlement.result_json;
  const nickByUserId = new Map<string, string>(players.map((p) => [p.user_id, p.nickname]));
  const uncalledEntries = Object.entries(data.uncalledRefunds ?? {}).filter(([, amt]) => amt > 0);
  const hasMultiplePots = data.potResults.length > 1;

  const activePot = data.potResults[selectedPotIndex] ?? data.potResults[0] ?? null;
  const activeWinnerIds = new Set(activePot?.winnerUserIds ?? []);
  const activeBestFive = new Set<string>();
  if (data.settlementType === 'showdown' && activePot) {
    for (const c of data.contenders) {
      if (activeWinnerIds.has(c.userId)) {
        for (const card of c.bestFive) {
          activeBestFive.add(card);
        }
      }
    }
  }

  const currentBlind = getBlindInfo(room.hand_number);
  const nextBlind = getBlindInfo(room.hand_number + 1);
  const isBlindUpNext = nextBlind.level > currentBlind.level;

  return (
    <div className="space-y-2.5">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 px-0.5">
        <div className="flex items-center gap-1.5 text-xs font-bold text-amber-300 min-w-0">
          <Trophy className="w-4 h-4 shrink-0" />
          <span className="truncate">
            {data.settlementType === 'fold_win'
              ? '전원 폴드 정산 완료 (카드 비공개)'
              : '쇼다운 결과 · 베스트 5장 강조'}
          </span>
        </div>
        <span className="text-[11px] font-mono text-slate-400 shrink-0">#{room.hand_number}</span>
      </div>

      {/* Scrollable Breakdown */}
      <div className="max-h-52 overflow-y-auto space-y-2 pr-0.5">
        {/* Main Pot / Side Pot Results (Tappable when multiple pots exist) */}
        {data.potResults.length > 0 && (
          <div className="space-y-1.5">
            {hasMultiplePots && data.settlementType === 'showdown' && (
              <div className="flex items-center gap-1 text-[10px] text-amber-200/80 px-1">
                <Sparkles className="w-3 h-3 text-amber-400" />
                <span>팟을 탭하면 해당 팟 승자의 베스트 5장으로 하이라이트가 전환됩니다</span>
              </div>
            )}

            {data.potResults.map((pot, idx) => {
              const isSelected = idx === selectedPotIndex || (!hasMultiplePots && idx === 0);
              const isInteractive = hasMultiplePots && data.settlementType === 'showdown';

              return (
                <button
                  key={pot.potIndex}
                  type="button"
                  disabled={!isInteractive}
                  onClick={() => onSelectPotIndex(idx)}
                  className={`w-full text-left rounded-xl p-2.5 border transition ${
                    isSelected
                      ? 'bg-emerald-950/65 border-amber-400/65 shadow-sm shadow-amber-950/40'
                      : 'bg-slate-900/75 border-slate-800 hover:border-slate-600'
                  } ${isInteractive ? 'cursor-pointer active:scale-[0.99]' : 'cursor-default'}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-xs font-extrabold text-emerald-200">
                        {pot.potName}
                      </span>
                      <span className="text-xs font-mono font-bold text-amber-300">
                        {pot.potAmount.toLocaleString()}
                      </span>
                      {isInteractive && isSelected && (
                        <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-400/20 text-amber-200 border border-amber-400/35">
                          강조 중
                        </span>
                      )}
                    </div>
                    {pot.winningHandName && (
                      <span className="text-[11px] font-semibold text-amber-300 shrink-0">
                        {pot.winningHandName}
                      </span>
                    )}
                  </div>

                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-200">
                    {pot.winnerUserIds.map((uid) => {
                      const name = nickByUserId.get(uid) ?? '플레이어';
                      const amt = pot.payouts[uid] ?? 0;
                      const gotOddChip = pot.oddChipUserIds.includes(uid);
                      return (
                        <span
                          key={`${pot.potIndex}-${uid}`}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-950/85 border border-emerald-600/40"
                        >
                          <strong className="text-amber-300">{name}</strong>
                          <span className="font-mono font-bold text-emerald-300">
                            +{amt.toLocaleString()}
                          </span>
                          {gotOddChip && (
                            <span className="text-[10px] font-bold px-1 rounded bg-amber-400/25 text-amber-200">
                              홀수칩+1
                            </span>
                          )}
                        </span>
                      );
                    })}
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {/* Showdown Contender Hands (only on showdown, never fold_win) */}
        {data.settlementType === 'showdown' && data.contenders.length > 0 && (
          <div className="rounded-xl bg-slate-950/85 border border-slate-800/90 p-2.5 space-y-1.5">
            <div className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
              생존자 공개 카드 & 족보
            </div>
            {data.contenders.map((c) => {
              const isHighlightedWinner = activeWinnerIds.has(c.userId);
              return (
                <div
                  key={c.userId}
                  className={`flex items-center justify-between gap-2 text-xs py-1 px-1.5 rounded-lg ${
                    isHighlightedWinner ? 'bg-amber-500/10' : ''
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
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

        {/* Uncalled Bet Refunds (shown only when present) */}
        {uncalledEntries.length > 0 && (
          <div className="rounded-xl bg-slate-900/90 border border-slate-700/70 px-2.5 py-2 flex items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-1 text-slate-400 font-medium shrink-0">
              <RotateCcw className="w-3.5 h-3.5 text-sky-400" />
              언콜드 벳 반환
            </span>
            <div className="flex flex-wrap justify-end items-center gap-2 font-mono text-sky-300 font-bold">
              {uncalledEntries.map(([uid, amt]) => (
                <span key={uid}>
                  {nickByUserId.get(uid) ?? '플레이어'} +{amt.toLocaleString()}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Next Hand Action */}
      {isHost ? (
        <button
          type="button"
          disabled={isBusy}
          onClick={() => void onStartNextHand()}
          className="w-full py-3.5 rounded-2xl font-extrabold text-sm flex items-center justify-center gap-2 bg-gradient-to-r from-amber-500 to-amber-400 text-slate-950 shadow-lg shadow-amber-950/60 active:scale-[0.99] disabled:opacity-50 transition"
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
      ) : (
        <div className="w-full py-3 rounded-2xl text-center text-xs font-medium text-slate-300 bg-slate-900/90 border border-slate-800">
          정산 완료 · 방장이 다음 핸드를 시작하면 진행됩니다
        </div>
      )}
    </div>
  );
}
