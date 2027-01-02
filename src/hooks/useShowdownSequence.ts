import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { HandSettlementRecord, Player, PlayerHoleCards, Room } from '../types/game';
import {
  buildShowdownRevealPlan,
  REVEAL_FOCUS_DURATION_MS,
  type ShowdownStage,
} from '../lib/showdownSequence';
import { playDealCommunity } from '../utils/soundEngine';

interface UseShowdownSequenceParams {
  room: Room;
  players: readonly Player[];
  holeCardsByPlayerId: Readonly<Record<string, PlayerHoleCards>>;
  currentSettlement: HandSettlementRecord | null;
  serverClockOffsetMs: number;
  me: Player | null;
}

export interface ShowdownSequenceState {
  stage: ShowdownStage;
  revealedPlayerIds: ReadonlySet<string>;
  /** Seat currently focused right after flipping its cards during multiway reveal (null outside active flip) */
  focusedRevealPlayerId: string | null;
  revealOrderIds: readonly string[];
  revealedCount: number;
  totalContenders: number;
  settledEnteredAtMs: number | null;
  isPlayerCardsVisuallyRevealed: (
    player: Pick<Player, 'id' | 'is_eliminated' | 'is_folded'>,
    holeRow: PlayerHoleCards | undefined,
  ) => boolean;
  shouldAnimateCardFlip: (playerId: string) => boolean;
  isPlayerHandBadgeVisible: (player: Pick<Player, 'id' | 'user_id'>) => boolean;
  isShowdownContender: (player: Pick<Player, 'id' | 'user_id'>) => boolean;
}

export function useShowdownSequence({
  room,
  players,
  holeCardsByPlayerId,
  currentSettlement,
  serverClockOffsetMs,
  me,
}: UseShowdownSequenceParams): ShowdownSequenceState {
  const isOnlineMode = room.game_mode === 'online';
  const handKey = `${room.id}:${room.hand_number}`;
  const communityCount = (room.community_cards ?? []).length;

  const [stage, setStage] = useState<ShowdownStage>('idle');
  const [revealedPlayerIds, setRevealedPlayerIds] = useState<Set<string>>(() => new Set());
  const [focusedRevealPlayerId, setFocusedRevealPlayerId] = useState<string | null>(null);
  const [flipAnimatedPlayerIds, setFlipAnimatedPlayerIds] = useState<Set<string>>(() => new Set());
  const [revealOrderIds, setRevealOrderIds] = useState<string[]>([]);
  const [settledEnteredAtMs, setSettledEnteredAtMs] = useState<number | null>(null);

  const timersRef = useRef<number[]>([]);
  const activeHandKeyRef = useRef<string>(handKey);
  const startedSettlementKeyRef = useRef<string | null>(null);
  const sawPreRiverAllInRevealRef = useRef<boolean>(false);
  const preRevealedPlayerIdsRef = useRef<Set<string>>(new Set());
  const riverLastAggressorSeatRef = useRef<number | null>(null);
  const playersRef = useRef<readonly Player[]>(players);
  const meIdRef = useRef<string | null>(me?.id ?? null);
  playersRef.current = players;
  meIdRef.current = me?.id ?? null;

  const clearSequenceTimers = useCallback(() => {
    for (const id of timersRef.current) {
      window.clearTimeout(id);
    }
    timersRef.current = [];
  }, []);

  // Reset per-hand tracking whenever room or hand_number changes
  useEffect(() => {
    if (activeHandKeyRef.current !== handKey) {
      activeHandKeyRef.current = handKey;
      startedSettlementKeyRef.current = null;
      sawPreRiverAllInRevealRef.current = false;
      preRevealedPlayerIdsRef.current = new Set();
      riverLastAggressorSeatRef.current = null;
      clearSequenceTimers();
      setStage('idle');
      setRevealedPlayerIds(new Set());
      setFocusedRevealPlayerId(null);
      setFlipAnimatedPlayerIds(new Set());
      setRevealOrderIds([]);
      setSettledEnteredAtMs(null);
    }
  }, [handKey, clearSequenceTimers]);

  // Track river's last aggressor seat cleanly while on river (preserved into showdown)
  useEffect(() => {
    if (!isOnlineMode) return;
    if (room.street === 'river') {
      riverLastAggressorSeatRef.current = room.last_aggressor_seat;
    } else if (room.street !== 'showdown') {
      riverLastAggressorSeatRef.current = null;
    }
  }, [isOnlineMode, room.street, room.last_aggressor_seat, handKey]);

  // Detect pre-river all-in runout & track any individual seat already revealed before river landed
  useEffect(() => {
    if (!isOnlineMode || room.street !== 'showdown') return;

    if (communityCount < 5) {
      for (const p of players) {
        if (holeCardsByPlayerId[p.id]?.is_revealed === true) {
          preRevealedPlayerIdsRef.current.add(p.id);
        }
      }
      const nonFoldedCount = players.filter((p) => !p.is_eliminated && !p.is_folded).length;
      if (nonFoldedCount >= 2) {
        sawPreRiverAllInRevealRef.current = true;
        setFocusedRevealPlayerId(null);
        setStage((prev) => (prev === 'settled' ? prev : 'runout'));
      }
    }
  }, [isOnlineMode, room.street, communityCount, players, holeCardsByPlayerId, handKey]);

  // Enter pre-settlement stage cleanly while awaiting server settlement response
  useEffect(() => {
    if (!isOnlineMode || room.street !== 'showdown') {
      if (stage !== 'idle') {
        clearSequenceTimers();
        setStage('idle');
        setRevealedPlayerIds(new Set());
        setFocusedRevealPlayerId(null);
        setFlipAnimatedPlayerIds(new Set());
        setRevealOrderIds([]);
        setSettledEnteredAtMs(null);
      }
      return;
    }

    if (currentSettlement) return;

    setFocusedRevealPlayerId(null);
    const nonFoldedCount = players.filter((p) => !p.is_eliminated && !p.is_folded).length;
    if (nonFoldedCount <= 1) {
      setStage('revealing');
    } else if (communityCount < 5) {
      setStage('runout');
    } else if (sawPreRiverAllInRevealRef.current) {
      setStage('suspense');
    } else {
      setStage('revealing');
    }
  }, [
    isOnlineMode,
    room.street,
    communityCount,
    currentSettlement,
    players,
    stage,
    clearSequenceTimers,
  ]);

  // Main staged showdown choreography once `currentSettlement` arrives for this hand
  useEffect(() => {
    if (!isOnlineMode || room.street !== 'showdown' || !currentSettlement) {
      return;
    }
    if (
      currentSettlement.room_id !== room.id ||
      currentSettlement.hand_number !== room.hand_number
    ) {
      return;
    }

    const settlementKey = `${currentSettlement.room_id}:${currentSettlement.hand_number}:${currentSettlement.created_at}`;
    if (startedSettlementKeyRef.current === settlementKey) {
      return;
    }
    startedSettlementKeyRef.current = settlementKey;
    clearSequenceTimers();

    const effectiveAggressorSeat =
      riverLastAggressorSeatRef.current ?? room.last_aggressor_seat;
    const plan = buildShowdownRevealPlan({
      settlement: currentSettlement,
      players: playersRef.current,
      dealerSeat: room.dealer_seat,
      riverLastAggressorSeat: effectiveAggressorSeat,
      wasPreRiverAllInReveal: sawPreRiverAllInRevealRef.current,
      myPlayerId: meIdRef.current,
      preRevealedPlayerIds: preRevealedPlayerIdsRef.current,
    });

    setRevealOrderIds(plan.allContenderIds);
    setFocusedRevealPlayerId(null);

    // Dynamic stale reconnect threshold: covers full reveal + suspense + autoNextDelay (8s/5s) + 4s margin
    const settledAtMs = new Date(currentSettlement.created_at).getTime();
    const estimatedAgeMs = Number.isFinite(settledAtMs)
      ? Date.now() + serverClockOffsetMs - settledAtMs
      : 0;
    const isStaleReconnect = estimatedAgeMs > plan.staleSkipThresholdMs;

    if (plan.mode === 'fold_win' || isStaleReconnect) {
      setFlipAnimatedPlayerIds(new Set());
      setRevealedPlayerIds(new Set(plan.allContenderIds));
      setFocusedRevealPlayerId(null);
      setStage('settled');
      setSettledEnteredAtMs(
        isStaleReconnect && Number.isFinite(settledAtMs)
          ? settledAtMs - serverClockOffsetMs
          : Date.now(),
      );
      return;
    }

    const schedule = (fn: () => void, delayMs: number) => {
      const id = window.setTimeout(fn, delayMs);
      timersRef.current.push(id);
    };

    // Only face-down opponents (`plan.revealQueueIds`) receive card-flip animation & SFX.
    // My seat and pre-revealed all-in seats (`plan.alreadyVisibleIds`) appear silently at t = 0.
    setFlipAnimatedPlayerIds(new Set(plan.revealQueueIds));

    if (plan.mode === 'pre_revealed') {
      // Pre-river all-in runout: cards already open -> skip reveal & flip SFX, go straight to 1.2s suspense
      setRevealedPlayerIds(new Set(plan.allContenderIds));
      setFocusedRevealPlayerId(null);
      setStage('suspense');

      schedule(() => {
        setFocusedRevealPlayerId(null);
        setStage('settled');
        setSettledEnteredAtMs(Date.now());
      }, plan.suspenseMs);
      return;
    }

    if (plan.mode === 'heads_up') {
      // 2-way heads-up: show my badge silently at t = 0, wait 400ms, flip opponent(s) simultaneously -> 1.2s suspense
      setRevealedPlayerIds(new Set(plan.alreadyVisibleIds));
      setFocusedRevealPlayerId(null);
      setStage('revealing');

      schedule(() => {
        setRevealedPlayerIds(new Set(plan.allContenderIds));
        if (plan.revealQueueIds.length > 0) {
          playDealCommunity('turn');
        }
        setFocusedRevealPlayerId(null);
        setStage('suspense');

        schedule(() => {
          setFocusedRevealPlayerId(null);
          setStage('settled');
          setSettledEnteredAtMs(Date.now());
        }, plan.suspenseMs);
      }, plan.initialDelayMs);
      return;
    }

    // Multiway (3+ total contenders):
    // - t = 0: `alreadyVisibleIds` (my seat & pre-revealed all-in seats) show mini badges silently
    // - t = 400ms + i * 1000ms: flip each face-down opponent seat with SFX + 0.9s focus glow
    // - t = 400ms + queue.length * 1000ms: clear focus glow -> enter 1.2s suspense -> settled
    const queue = plan.revealQueueIds;
    setRevealedPlayerIds(new Set(plan.alreadyVisibleIds));
    setFocusedRevealPlayerId(null);
    setStage('revealing');

    if (queue.length === 0) {
      setStage('suspense');
      schedule(() => {
        setFocusedRevealPlayerId(null);
        setStage('settled');
        setSettledEnteredAtMs(Date.now());
      }, plan.suspenseMs);
      return;
    }

    for (let i = 0; i < queue.length; i += 1) {
      const targetId = queue[i];
      const revealAtMs = plan.initialDelayMs + i * plan.revealIntervalMs;

      schedule(() => {
        setRevealedPlayerIds((prev) => {
          const next = new Set(prev);
          next.add(targetId);
          return next;
        });
        setFocusedRevealPlayerId(targetId);
        playDealCommunity('turn');

        // Clear seat focus glow after 0.9s (leaves a crisp 100ms breath before next seat or suspense)
        schedule(() => {
          setFocusedRevealPlayerId((curr) => (curr === targetId ? null : curr));
        }, REVEAL_FOCUS_DURATION_MS);
      }, revealAtMs);
    }

    // Enter unified 1.2s suspense after the last face-down opponent completes its 1.0s reveal beat
    const suspenseStartAtMs = plan.initialDelayMs + queue.length * plan.revealIntervalMs;
    schedule(() => {
      setFocusedRevealPlayerId(null);
      setStage('suspense');

      schedule(() => {
        setFocusedRevealPlayerId(null);
        setStage('settled');
        setSettledEnteredAtMs(Date.now());
      }, plan.suspenseMs);
    }, suspenseStartAtMs);
  }, [
    isOnlineMode,
    room.id,
    room.hand_number,
    room.street,
    room.dealer_seat,
    room.last_aggressor_seat,
    currentSettlement,
    serverClockOffsetMs,
    clearSequenceTimers,
  ]);

  // Clean up all timers on unmount
  useEffect(() => {
    return () => {
      clearSequenceTimers();
    };
  }, [clearSequenceTimers]);

  const isPlayerCardsVisuallyRevealed = useCallback(
    (
      player: Pick<Player, 'id' | 'is_eliminated' | 'is_folded'>,
      holeRow: PlayerHoleCards | undefined,
    ): boolean => {
      if (!holeRow || holeRow.cards.length !== 2 || !holeRow.is_revealed) {
        return false;
      }

      if (
        stage === 'runout' ||
        stage === 'settled' ||
        stage === 'idle' ||
        sawPreRiverAllInRevealRef.current ||
        preRevealedPlayerIdsRef.current.has(player.id)
      ) {
        return true;
      }

      if (revealedPlayerIds.has(player.id)) {
        return true;
      }

      return false;
    },
    [stage, revealedPlayerIds],
  );

  const shouldAnimateCardFlip = useCallback(
    (playerId: string): boolean => {
      // Never flip my own seat
      if (meIdRef.current !== null && playerId === meIdRef.current) {
        return false;
      }
      // During initial all-in runout open (`stage === 'runout'`), opponent cards flip open once
      if (stage === 'runout') {
        return true;
      }
      // After river / during showdown, never re-flip pre-revealed all-in seats
      if (
        sawPreRiverAllInRevealRef.current ||
        preRevealedPlayerIdsRef.current.has(playerId)
      ) {
        return false;
      }
      return flipAnimatedPlayerIds.has(playerId);
    },
    [stage, flipAnimatedPlayerIds],
  );

  const settlementContenderKeys = useMemo(() => {
    const keys = new Set<string>();
    if (
      currentSettlement &&
      currentSettlement.room_id === room.id &&
      currentSettlement.hand_number === room.hand_number &&
      currentSettlement.settlement_type === 'showdown'
    ) {
      for (const c of currentSettlement.result_json.contenders) {
        if (c.playerId) keys.add(c.playerId);
        keys.add(c.userId);
      }
    }
    return keys;
  }, [currentSettlement, room.id, room.hand_number]);

  const isShowdownContender = useCallback(
    (player: Pick<Player, 'id' | 'user_id'>): boolean => {
      if (settlementContenderKeys.has(player.id)) return true;
      if (player.user_id && settlementContenderKeys.has(player.user_id)) return true;
      return false;
    },
    [settlementContenderKeys],
  );

  const isPlayerHandBadgeVisible = useCallback(
    (player: Pick<Player, 'id' | 'user_id'>): boolean => {
      if (!isOnlineMode || room.street !== 'showdown' || !currentSettlement) return false;
      if (currentSettlement.settlement_type !== 'showdown') return false;
      if (!isShowdownContender(player)) return false;

      if (stage === 'settled' || stage === 'suspense') {
        return true;
      }
      if (stage === 'revealing') {
        return revealedPlayerIds.has(player.id);
      }
      return false;
    },
    [isOnlineMode, room.street, currentSettlement, isShowdownContender, stage, revealedPlayerIds],
  );

  const totalContenders = useMemo(() => {
    if (revealOrderIds.length > 0) return revealOrderIds.length;
    return players.filter((p) => !p.is_eliminated && !p.is_folded).length;
  }, [revealOrderIds.length, players]);

  return {
    stage,
    revealedPlayerIds,
    focusedRevealPlayerId,
    revealOrderIds,
    revealedCount: revealedPlayerIds.size,
    totalContenders,
    settledEnteredAtMs,
    isPlayerCardsVisuallyRevealed,
    shouldAnimateCardFlip,
    isPlayerHandBadgeVisible,
    isShowdownContender,
  };
}
