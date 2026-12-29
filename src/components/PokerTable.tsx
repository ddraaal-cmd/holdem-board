import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Crown,
  Eye,
  EyeOff,
  LogOut,
  Palette,
  RefreshCw,
  Sparkles,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { ActionType, HandSettlementRecord, Player, PlayerHoleCards, Room } from '../types/game';
import { evaluateHand } from '../lib/poker';
import { getBlindInfo, getRoleSeats, STREET_LABELS } from '../lib/pokerEngine';
import { type DeckColorMode, loadDeckColorMode, saveDeckColorMode } from '../lib/uiPrefs';
import { ActionPanel } from './ActionPanel';
import { OnlineShowdownPanel } from './OnlineShowdownPanel';
import { PlayingCard, type PlayingCardHighlight } from './PlayingCard';
import { ShowdownPanel } from './ShowdownPanel';

interface PokerTableProps {
  room: Room;
  players: Player[];
  holeCardsByUserId: Record<string, PlayerHoleCards>;
  currentSettlement: HandSettlementRecord | null;
  isSettlingOnline: boolean;
  me: Player | null;
  isHost: boolean;
  isBusy: boolean;
  isRealtimeConnected: boolean;
  error: string | null;
  onAction: (action: ActionType, raiseTo?: number) => Promise<void>;
  onResolveShowdown: (winnerIds: string[]) => Promise<void>;
  onStartNextHand: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onLeaveRoom: () => Promise<void>;
}

export function PokerTable({
  room,
  players,
  holeCardsByUserId,
  currentSettlement,
  isSettlingOnline,
  me,
  isHost,
  isBusy,
  isRealtimeConnected,
  error,
  onAction,
  onResolveShowdown,
  onStartNextHand,
  onRefresh,
  onLeaveRoom,
}: PokerTableProps) {
  const [copied, setCopied] = useState(false);
  const [deckColorMode, setDeckColorMode] = useState<DeckColorMode>(() => loadDeckColorMode());
  const [isMyCardsHidden, setIsMyCardsHidden] = useState(false);
  const [selectedPotIndex, setSelectedPotIndex] = useState(0);

  // Reset per-hand UI state when moving to a new hand
  useEffect(() => {
    setSelectedPotIndex(0);
    setIsMyCardsHidden(false);
  }, [room.hand_number]);

  const toggleDeckColorMode = () => {
    setDeckColorMode((prev) => {
      const next: DeckColorMode = prev === '2color' ? '4color' : '2color';
      saveDeckColorMode(next);
      return next;
    });
  };

  const blind = getBlindInfo(room.hand_number);
  const roles = getRoleSeats(players, room.dealer_seat);
  const isOnlineMode = room.game_mode === 'online';
  const communityCards = room.community_cards ?? [];

  const myHoleRow = me ? holeCardsByUserId[me.user_id] : undefined;
  const myHoleCards = myHoleRow?.cards ?? [];

  // Showdown best-five highlight state (only active on online showdown settlement)
  const showdownHighlight = useMemo(() => {
    if (
      !isOnlineMode ||
      !currentSettlement ||
      currentSettlement.settlement_type !== 'showdown' ||
      currentSettlement.result_json.potResults.length === 0
    ) {
      return {
        isActive: false,
        winnerIds: new Set<string>(),
        bestFiveCards: new Set<string>(),
      };
    }

    const result = currentSettlement.result_json;
    const pot = result.potResults[selectedPotIndex] ?? result.potResults[0];
    const winnerIds = new Set<string>(pot.winnerUserIds);
    const bestFiveCards = new Set<string>();

    for (const c of result.contenders) {
      if (winnerIds.has(c.userId)) {
        for (const code of c.bestFive) {
          bestFiveCards.add(code);
        }
      }
    }

    return {
      isActive: bestFiveCards.size > 0,
      winnerIds,
      bestFiveCards,
    };
  }, [isOnlineMode, currentSettlement, selectedPotIndex]);

  const settlementHandNameByUserId = useMemo(
    () =>
      new Map<string, string>(
        (currentSettlement?.result_json.contenders ?? []).map((c) => [c.userId, c.handName]),
      ),
    [currentSettlement],
  );

  // Real-time live hand rank hint for my own cards (Flop ~ River, read-only evaluateHand)
  const liveMyHand = useMemo(() => {
    if (!isOnlineMode || !me || me.is_eliminated || me.is_folded) return null;
    if (myHoleCards.length !== 2) return null;
    if (communityCards.length < 3 || communityCards.length > 5) return null;

    try {
      return evaluateHand([...myHoleCards, ...communityCards]);
    } catch {
      return null;
    }
  }, [isOnlineMode, me, myHoleCards, communityCards]);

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
    if (
      window.confirm(
        '테이블에서 나가시겠습니까? 같은 브라우저에서 방 코드로 다시 돌아올 수 있습니다.',
      )
    ) {
      void onLeaveRoom();
    }
  };

  const blindText = blind.isMaxLevel
    ? `블라인드 ${blind.sb}/${blind.bb} · MAX`
    : `블라인드 ${blind.sb}/${blind.bb} · ${blind.handInLevel}/${blind.handsPerLevel} 핸드`;

  const getPlayerCardHighlight = (userId: string, cardCode: string): PlayingCardHighlight => {
    if (!showdownHighlight.isActive) return 'none';
    if (showdownHighlight.winnerIds.has(userId) && showdownHighlight.bestFiveCards.has(cardCode)) {
      return 'winner';
    }
    return 'dimmed';
  };

  const getBoardCardHighlight = (cardCode: string): PlayingCardHighlight => {
    if (!showdownHighlight.isActive) return 'none';
    return showdownHighlight.bestFiveCards.has(cardCode) ? 'winner' : 'dimmed';
  };

  // During settled showdown, reveal hero cards automatically so best-5 highlight is clear
  const effectiveMyCardsHidden = isMyCardsHidden && !showdownHighlight.isActive;
  const showHeroDock =
    isOnlineMode && Boolean(me) && (!me!.is_eliminated || showdownHighlight.isActive) && myHoleCards.length === 2;

  const renderHeroCardsDock = () => {
    if (!showHeroDock || !me) return null;

    const myShowdownHandName = settlementHandNameByUserId.get(me.user_id);
    const displayHandName = showdownHighlight.isActive
      ? myShowdownHandName
      : !effectiveMyCardsHidden
        ? liveMyHand?.name ?? null
        : null;

    return (
      <div className="rounded-2xl bg-gradient-to-r from-slate-900/95 via-emerald-950/55 to-slate-900/95 border border-emerald-700/45 px-3 py-2.5 flex items-center justify-between gap-2.5 shadow-lg shadow-black/40">
        {/* Left: Large Hero Hole Cards (tap to privacy-peek toggle) */}
        <button
          type="button"
          onClick={() => {
            if (!showdownHighlight.isActive) {
              setIsMyCardsHidden((prev) => !prev);
            }
          }}
          className="flex items-center gap-2 text-left focus:outline-none active:scale-[0.98] transition"
          title={effectiveMyCardsHidden ? '탭하여 카드 보기' : '탭하여 카드 가리기'}
        >
          {myHoleCards.map((code, idx) => (
            <PlayingCard
              key={`hero-${room.hand_number}-${idx}-${effectiveMyCardsHidden ? 'hidden' : code}`}
              code={code}
              variant={effectiveMyCardsHidden ? 'hidden' : 'face'}
              size="lg"
              deckColorMode={deckColorMode}
              highlight={effectiveMyCardsHidden ? 'none' : getPlayerCardHighlight(me.user_id, code)}
              animate={effectiveMyCardsHidden ? 'none' : 'deal'}
              animationDelayMs={idx * 70}
            />
          ))}
        </button>

        {/* Right: Live Hand Rank Badge & Privacy Peek Toggle */}
        <div className="flex-1 min-w-0 flex flex-col items-end justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-bold text-slate-300">내 홀카드</span>
            {!showdownHighlight.isActive && (
              <button
                type="button"
                onClick={() => setIsMyCardsHidden((prev) => !prev)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-800/90 border border-slate-700 text-[10px] font-semibold text-slate-200 hover:border-emerald-500/60 active:scale-95 transition"
              >
                {effectiveMyCardsHidden ? (
                  <>
                    <Eye className="w-3 h-3 text-emerald-400" />
                    보기
                  </>
                ) : (
                  <>
                    <EyeOff className="w-3 h-3 text-slate-400" />
                    가리기
                  </>
                )}
              </button>
            )}
          </div>

          {effectiveMyCardsHidden ? (
            <span className="text-[11px] font-medium text-slate-400">
              카드 가려짐 · 탭하여 확인
            </span>
          ) : me.is_folded ? (
            <span className="inline-flex items-center px-2.5 py-1 rounded-xl bg-rose-950/70 border border-rose-500/35 text-[11px] font-bold text-rose-300">
              폴드
            </span>
          ) : displayHandName ? (
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-amber-400/15 border border-amber-400/45 text-xs font-extrabold text-amber-200 max-w-full truncate shadow-sm">
              <Sparkles className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span className="truncate">{displayHandName}</span>
            </span>
          ) : (
            <span className="text-[11px] text-slate-400">
              {communityCards.length === 0 ? '프리플랍 진행 중' : '베팅 진행 중'}
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="min-h-dvh flex flex-col max-w-md mx-auto overflow-x-hidden">
      {/* Top Bar */}
      <header className="sticky top-0 z-20 bg-[#07111a]/92 backdrop-blur-md border-b border-emerald-900/50 px-3 pt-3 pb-2.5 space-y-2">
        <div className="flex items-center justify-between gap-1.5">
          {/* Room code copy button */}
          <button
            type="button"
            onClick={copyCode}
            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-xl bg-slate-900 border border-slate-700/80 text-xs font-mono font-bold text-amber-300 active:scale-95 transition shrink-0"
          >
            {copied ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5 text-slate-400" />
            )}
            <span>{room.code}</span>
          </button>

          {/* Blind & Hand Counter */}
          <div className="px-2 py-1.5 rounded-xl bg-emerald-950/80 border border-emerald-700/50 text-[11px] font-semibold text-emerald-200 truncate">
            {blindText}
          </div>

          {/* Right Controls: 4-Color Deck Toggle (Online ONLY) + Sync + Leave */}
          <div className="flex items-center gap-1 shrink-0">
            {isOnlineMode && (
              <button
                type="button"
                onClick={toggleDeckColorMode}
                title="2색 / 4색 덱 전환"
                className={`inline-flex items-center gap-1 px-2 py-1.5 rounded-xl border text-[10px] font-bold active:scale-95 transition ${
                  deckColorMode === '4color'
                    ? 'bg-sky-950/80 border-sky-400/60 text-sky-200'
                    : 'bg-slate-900 border-slate-700/80 text-slate-300'
                }`}
              >
                <Palette className="w-3 h-3 shrink-0" />
                <span>{deckColorMode === '4color' ? '4색' : '2색'}</span>
              </button>
            )}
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
        <div className="rounded-2xl bg-gradient-to-r from-emerald-950/90 via-emerald-900/55 to-emerald-950/90 border border-emerald-600/40 px-3.5 py-2 flex items-center justify-between gap-2 shadow-inner">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-md bg-amber-400/20 text-amber-300 border border-amber-400/30">
                {STREET_LABELS[room.street]}
              </span>
              <span className="text-[11px] text-slate-400 font-mono">#{room.hand_number}</span>
              <span
                className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                  isOnlineMode
                    ? 'bg-sky-500/15 border-sky-400/40 text-sky-300'
                    : 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                }`}
              >
                {isOnlineMode ? '온라인' : '오프라인'}
              </span>
              {roles.isHeadsUp && (
                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300">
                  헤즈업
                </span>
              )}
            </div>
            <div className="text-[11px] text-slate-300 mt-1 truncate">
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

      {/* Center Table Area */}
      <main className="flex-1 px-3 py-3 pb-4 overflow-y-auto space-y-3">
        {/* Online Mode: Felt Community Board (5 fixed slots, responsive 360px+) */}
        {isOnlineMode && (
          <section className="rounded-3xl bg-gradient-to-b from-[#0a3329] via-[#07261f] to-[#051c17] border border-emerald-500/35 px-2.5 pt-2.5 pb-3 shadow-xl shadow-black/45">
            <div className="flex items-center justify-between px-1 mb-2">
              <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-300/85">
                COMMUNITY BOARD
              </span>
              <div className="flex items-center gap-2">
                {showdownHighlight.isActive && (
                  <span className="text-[10px] font-bold text-amber-300">
                    우승 족보 5장 강조
                  </span>
                )}
                <span className="text-[10px] font-mono font-bold text-emerald-200/80">
                  {communityCards.length} / 5
                </span>
              </div>
            </div>

            <div className="flex items-center justify-center gap-1.5 pt-1">
              {Array.from({ length: 5 }, (_, idx) => {
                const cardCode = communityCards[idx];
                if (!cardCode) {
                  return <PlayingCard key={`empty-slot-${idx}`} variant="empty" size="md" />;
                }
                return (
                  <PlayingCard
                    key={`board-${room.hand_number}-${idx}-${cardCode}`}
                    code={cardCode}
                    variant="face"
                    size="md"
                    deckColorMode={deckColorMode}
                    highlight={getBoardCardHighlight(cardCode)}
                    animate="flip"
                    animationDelayMs={idx < 3 ? idx * 85 : 0}
                  />
                );
              })}
            </div>
          </section>
        )}

        {error && (
          <div className="rounded-xl bg-rose-950/80 border border-rose-500/40 px-3 py-2 text-xs text-rose-200 flex items-center justify-between gap-2">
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

        {/* Seat Grid (2-column mobile grid) */}
        <div className="grid grid-cols-2 gap-2">
          {players.map((p) => {
            const isTurn = room.current_turn_seat === p.seat_index && room.street !== 'showdown';
            const isMe = me?.id === p.id;
            const isRoomHost = p.user_id === room.host_user_id;
            const isDealer = roles.dealerSeat === p.seat_index && !p.is_eliminated;
            const isSb = roles.sbSeat === p.seat_index && !p.is_eliminated;
            const isBb = roles.bbSeat === p.seat_index && !p.is_eliminated;
            const isHighlightedWinnerSeat =
              showdownHighlight.isActive && showdownHighlight.winnerIds.has(p.user_id);

            let cardStyle = 'bg-slate-900/85 border-slate-800';
            if (p.is_eliminated && !isHighlightedWinnerSeat) {
              cardStyle = 'bg-slate-950/60 border-slate-800/50 opacity-50';
            } else if (isHighlightedWinnerSeat) {
              cardStyle =
                'bg-emerald-950/80 border-amber-400/80 shadow-md shadow-amber-950/50';
            } else if (isTurn) {
              cardStyle = 'bg-emerald-950/85 border-amber-400 active-turn-ring';
            } else if (p.is_folded) {
              cardStyle = 'bg-slate-950/75 border-slate-800/70 opacity-60';
            } else if (p.is_all_in) {
              cardStyle = 'bg-amber-950/45 border-amber-500/60';
            } else if (isMe) {
              cardStyle = 'bg-slate-900/95 border-emerald-600/60';
            }

            const holeRow = holeCardsByUserId[p.user_id];
            const showSeatHoleCards =
              isOnlineMode && (!p.is_eliminated || holeRow?.is_revealed === true);

            return (
              <div
                key={p.id}
                className={`relative rounded-2xl border p-2.5 transition-all ${cardStyle}`}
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
                      {isHighlightedWinnerSeat && (
                        <span className="text-[10px] font-bold px-1.5 py-0.2 rounded bg-amber-400 text-slate-950">
                          WIN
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
                <div className="mt-2 flex items-baseline justify-between">
                  <span className="text-[11px] text-slate-400">칩</span>
                  <span className="text-base sm:text-lg font-mono font-extrabold text-slate-50">
                    {p.chips.toLocaleString()}
                  </span>
                </div>

                {/* Row 3 (Online Mode ONLY): Compact Playing Cards */}
                {showSeatHoleCards && (
                  <div className="mt-2 pt-1.5 border-t border-slate-800/60 space-y-1">
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-[10px] font-medium text-slate-400 shrink-0">
                        {isMe ? '내 카드' : '홀카드'}
                      </span>
                      <div className="flex items-center gap-1 pt-0.5">
                        {(() => {
                          const canReveal =
                            holeRow &&
                            holeRow.cards.length === 2 &&
                            (holeRow.is_revealed || (isMe && !effectiveMyCardsHidden));

                          if (canReveal) {
                            return holeRow.cards.map((code, idx) => (
                              <PlayingCard
                                key={`${p.id}-${room.hand_number}-${idx}-${code}`}
                                code={code}
                                variant="face"
                                size="sm"
                                deckColorMode={deckColorMode}
                                highlight={getPlayerCardHighlight(p.user_id, code)}
                                animate={holeRow.is_revealed && !isMe ? 'flip' : 'deal'}
                                animationDelayMs={idx * 65}
                              />
                            ));
                          }

                          return (
                            <>
                              <PlayingCard
                                variant="hidden"
                                size="sm"
                                highlight={showdownHighlight.isActive ? 'dimmed' : 'none'}
                              />
                              <PlayingCard
                                variant="hidden"
                                size="sm"
                                highlight={showdownHighlight.isActive ? 'dimmed' : 'none'}
                              />
                            </>
                          );
                        })()}
                      </div>
                    </div>

                    {settlementHandNameByUserId.has(p.user_id) && (
                      <div
                        className={`text-right text-[10px] font-bold truncate ${
                          isHighlightedWinnerSeat ? 'text-amber-300' : 'text-slate-400'
                        }`}
                      >
                        {settlementHandNameByUserId.get(p.user_id)}
                      </div>
                    )}
                  </div>
                )}

                {/* Row 4: Current Street Bet / Status */}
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

        {/* During Showdown, keep Hero large cards cleanly inside scrollable area so settlement panel has room */}
        {room.street === 'showdown' && renderHeroCardsDock()}
      </main>

      {/* Bottom Fixed Action Control Panel */}
      <footer className="sticky bottom-0 z-20 bg-[#07111a]/95 backdrop-blur-md border-t border-emerald-900/60 px-3 pt-2.5 pb-[max(0.85rem,env(safe-area-inset-bottom))] space-y-2.5">
        {room.street === 'showdown' ? (
          isOnlineMode ? (
            <OnlineShowdownPanel
              room={room}
              players={players}
              settlement={currentSettlement}
              deckColorMode={deckColorMode}
              selectedPotIndex={selectedPotIndex}
              onSelectPotIndex={setSelectedPotIndex}
              isHost={isHost}
              isBusy={isBusy}
              isSettling={isSettlingOnline}
              onStartNextHand={onStartNextHand}
            />
          ) : (
            <ShowdownPanel
              room={room}
              players={players}
              isHost={isHost}
              isBusy={isBusy}
              onResolveShowdown={onResolveShowdown}
            />
          )
        ) : (
          <>
            {renderHeroCardsDock()}
            <ActionPanel
              room={room}
              me={me}
              currentTurnPlayer={currentTurnPlayer}
              isBusy={isBusy}
              onAction={onAction}
            />
          </>
        )}
      </footer>
    </div>
  );
}
