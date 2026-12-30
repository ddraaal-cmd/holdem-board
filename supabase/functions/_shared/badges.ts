import {
  type EvaluatedHand,
  type PotWinnerResult,
  compareHands,
  evaluateHand,
} from './poker/index.ts';

export const BLIND_BBS = [10, 20, 30, 50, 100, 160, 240, 400] as const;

export function getBigBlindForLevel(blindLevel: number | null | undefined): number {
  const safeLevel = Math.max(1, Math.min(BLIND_BBS.length, Math.floor(blindLevel ?? 1)));
  return BLIND_BBS[safeLevel - 1];
}

export function getBigBlindForHand(handNumber: number): number {
  const idx = Math.min(Math.floor((Math.max(1, handNumber) - 1) / 8), BLIND_BBS.length - 1);
  return BLIND_BBS[idx];
}

export function isSevenTwoOffsuit(cards: readonly string[] | undefined): boolean {
  if (!cards || cards.length !== 2) return false;
  const r1 = cards[0]?.[0];
  const s1 = cards[0]?.[1];
  const r2 = cards[1]?.[0];
  const s2 = cards[1]?.[1];
  if (!r1 || !s1 || !r2 || !s2) return false;
  const isSevenTwo = (r1 === '7' && r2 === '2') || (r1 === '2' && r2 === '7');
  return isSevenTwo && s1 !== s2;
}

export interface HandActionEvent {
  id: number;
  street: 'turn' | 'river';
  actor_player_id: string;
  action_type: 'bet_or_raise' | 'call' | 'fold';
  amount: number;
  pot_before: number;
  facing_aggressor_player_id: string | null;
  is_forced: boolean;
}

/**
 * Per-hand official badge counter deltas sent strictly into sealed `public.room_match_stats`
 * (NEVER exposed mid-match to clients; flushed in batch only when the official ranked match finishes).
 */
export interface HandBadgeEvent {
  playerId: string;
  hand_full_house?: number;
  bluff_master?: number;
  official_badbeat?: number;
  allin_winner_10?: number;
  hero_call?: number;
  hero_fold?: number;
  seven_two_curse?: number;
  river_miracle?: number;
  hand_quads?: number;
  royal_blood?: number;
  bust_kills?: number;
  pots_won?: number;
}

export interface RankedHandBadgeEvaluationInput {
  handNumber: number;
  /** Exact Big Blind for this hand (derived from `rooms.blind_level` 8-level table). */
  bigBlind?: number;
  settlementType: 'fold_win' | 'showdown';
  communityCards: readonly string[];
  allInBeforeRiver: boolean;
  /** True ONLY for friendly online rooms (`is_ranked = false`) to include bots/guests in ephemeral session awards */
  includeBots?: boolean;
  players: readonly {
    id: string;
    user_id: string | null;
    is_bot: boolean;
    chips: number;
    is_all_in: boolean;
    is_eliminated: boolean;
  }[];
  holeCardsByPlayerId: ReadonlyMap<string, readonly string[]>;
  evaluatedHandsByPlayerId: Readonly<Record<string, EvaluatedHand | undefined>>;
  handActionEvents: readonly HandActionEvent[];
  potResults: readonly PotWinnerResult[];
  payouts: Readonly<Record<string, number>>;
  totalReturns: Readonly<Record<string, number>>;
}

function safeEvaluate(hole: readonly string[] | undefined, board: readonly string[]): EvaluatedHand | null {
  if (!hole || hole.length !== 2) return null;
  if (board.length < 3 || board.length > 5) return null;
  try {
    return evaluateHand([...hole, ...board]);
  } catch {
    return null;
  }
}

/**
 * Pure Zero-Trust server-side evaluation of per-hand official ranked badge events (18-badge spec).
 * Runs strictly inside `settle-hand` Edge Function for `is_ranked = true` rooms only.
 * Folded hole cards are ONLY evaluated here in memory and NEVER revealed or sent to clients.
 */
export function evaluateRankedHandBadgeEvents(
  input: RankedHandBadgeEvaluationInput,
): HandBadgeEvent[] {
  const {
    handNumber,
    bigBlind,
    settlementType,
    communityCards,
    allInBeforeRiver,
    includeBots = false,
    players,
    holeCardsByPlayerId,
    evaluatedHandsByPlayerId,
    handActionEvents,
    potResults,
    payouts,
    totalReturns,
  } = input;

  const currentBb =
    typeof bigBlind === 'number' && bigBlind > 0 ? bigBlind : getBigBlindForHand(handNumber);
  const playerById = new Map(players.map((p) => [p.id, p]));
  const eventsByPlayerId = new Map<string, HandBadgeEvent>();

  const ensureEvent = (playerId: string): HandBadgeEvent | null => {
    const p = playerById.get(playerId);
    if (!p) return null;
    if (!includeBots && (p.is_bot || !p.user_id)) return null;
    let evt = eventsByPlayerId.get(playerId);
    if (!evt) {
      evt = { playerId };
      eventsByPlayerId.set(playerId, evt);
    }
    return evt;
  };

  // Helper to evaluate a player's 7-card river hand (reusing showdown cache if available)
  const getRiverHand = (playerId: string): EvaluatedHand | null => {
    if (communityCards.length !== 5) return null;
    const cached = evaluatedHandsByPlayerId[playerId];
    if (cached) return cached;
    return safeEvaluate(holeCardsByPlayerId.get(playerId), communityCards);
  };

  // --------------------------------------------------------------------------
  // 1. Hero Fold (`hero_fold`): applies on ANY hand reaching River (fold_win OR showdown)
  //    On River, human deliberately folded Two Pair+ (rank >= 2) facing an opponent bet/raise
  //    whose actual 7-card hand was strictly stronger.
  // --------------------------------------------------------------------------
  if (communityCards.length === 5 && handActionEvents.length > 0) {
    const creditedHeroFold = new Set<string>();
    for (const act of handActionEvents) {
      if (
        act.street !== 'river' ||
        act.action_type !== 'fold' ||
        act.is_forced ||
        act.amount <= 0 ||
        !act.facing_aggressor_player_id ||
        act.facing_aggressor_player_id === act.actor_player_id ||
        creditedHeroFold.has(act.actor_player_id)
      ) {
        continue;
      }

      const folderHand = getRiverHand(act.actor_player_id);
      const bettorHand = getRiverHand(act.facing_aggressor_player_id);
      if (folderHand && bettorHand && folderHand.rank >= 2 && compareHands(bettorHand, folderHand) > 0) {
        const evt = ensureEvent(act.actor_player_id);
        if (evt) {
          evt.hero_fold = 1;
          creditedHeroFold.add(act.actor_player_id);
        }
      }
    }
  }

  // Collect all pot winners (payouts > 0) & record pots_won for friendly fallback award
  const winnerIds = new Set<string>();
  for (const [pid, amt] of Object.entries(payouts)) {
    if (amt > 0) {
      winnerIds.add(pid);
      if (includeBots) {
        const winEvt = ensureEvent(pid);
        if (winEvt) {
          winEvt.pots_won = 1;
        }
      }
    }
  }

  if (settlementType === 'fold_win') {
    // ------------------------------------------------------------------------
    // 2A. Fold-Win Badges: `bluff_master` (Turn/River) & `seven_two_curse` (River >= 10 BB)
    // ------------------------------------------------------------------------
    for (const pid of winnerIds) {
      const evt = ensureEvent(pid);
      if (!evt) continue;

      if (
        communityCards.length === 5 &&
        (payouts[pid] ?? 0) >= currentBb * 10 &&
        isSevenTwoOffsuit(holeCardsByPlayerId.get(pid))
      ) {
        evt.seven_two_curse = 1;
      }

      // Bluff Master: On Turn (4 board cards) or River (5 board cards), winner bet/raised
      // holding High Card or One Pair (rank <= 1) and forced all remaining opponents to fold,
      // where at least one opponent who folded to that bet genuinely held a strictly stronger hand.
      if (communityCards.length === 4 || communityCards.length === 5) {
        const street: 'turn' | 'river' = communityCards.length === 4 ? 'turn' : 'river';
        const winnerBetsOnStreet = handActionEvents.filter(
          (act) =>
            act.street === street &&
            act.action_type === 'bet_or_raise' &&
            act.actor_player_id === pid,
        );
        const lastWinnerBet =
          winnerBetsOnStreet.length > 0
            ? winnerBetsOnStreet[winnerBetsOnStreet.length - 1]
            : null;

        if (lastWinnerBet) {
          const winnerHand = safeEvaluate(holeCardsByPlayerId.get(pid), communityCards);
          if (winnerHand && winnerHand.rank <= 1) {
            const foldedOppIds = new Set<string>();
            for (const act of handActionEvents) {
              if (
                act.street === street &&
                act.action_type === 'fold' &&
                !act.is_forced &&
                act.id > lastWinnerBet.id &&
                act.actor_player_id !== pid
              ) {
                foldedOppIds.add(act.actor_player_id);
              }
            }

            let bluffedStrongerHand = false;
            for (const oppId of foldedOppIds) {
              const oppHand = safeEvaluate(holeCardsByPlayerId.get(oppId), communityCards);
              if (oppHand && compareHands(oppHand, winnerHand) > 0) {
                bluffedStrongerHand = true;
                break;
              }
            }

            if (bluffedStrongerHand) {
              evt.bluff_master = 1;
            }
          }
        }
      }
    }
  } else {
    // ------------------------------------------------------------------------
    // 2B. Showdown Badges:
    //     hand_full_house, hand_quads, royal_blood, seven_two_curse,
    //     allin_winner_10, hero_call, river_miracle, official_badbeat
    // ------------------------------------------------------------------------
    const turnHandsByPlayerId: Record<string, EvaluatedHand> = {};
    if (allInBeforeRiver && communityCards.length === 5) {
      const turnBoard = communityCards.slice(0, 4);
      for (const [pid, hole] of holeCardsByPlayerId.entries()) {
        const evalTurn = safeEvaluate(hole, turnBoard);
        if (evalTurn) {
          turnHandsByPlayerId[pid] = evalTurn;
        }
      }
    }

    const riverEvents = handActionEvents.filter((act) => act.street === 'river');

    for (const pid of winnerIds) {
      const winnerEvt = ensureEvent(pid);
      const finalHand = evaluatedHandsByPlayerId[pid];

      if (winnerEvt) {
        if (finalHand) {
          if (finalHand.rank >= 6) winnerEvt.hand_full_house = 1;
          if (finalHand.rank === 7) winnerEvt.hand_quads = 1;
          if (finalHand.rank >= 8) winnerEvt.royal_blood = 1;
        }

        if (
          communityCards.length === 5 &&
          (payouts[pid] ?? 0) >= currentBb * 10 &&
          isSevenTwoOffsuit(holeCardsByPlayerId.get(pid))
        ) {
          winnerEvt.seven_two_curse = 1;
        }

        // Hero Call: On River, called an opponent bet sized >= 50% of pre-bet pot
        // while holding One Pair or weaker (rank <= 1) and won the showdown.
        if (communityCards.length === 5 && finalHand && finalHand.rank <= 1 && riverEvents.length > 0) {
          const heroCallsOnRiver = riverEvents.filter(
            (act) => act.action_type === 'call' && act.actor_player_id === pid && act.amount > 0,
          );
          for (const callAct of heroCallsOnRiver) {
            // Find the preceding river bet/raise being called
            let facingBet: HandActionEvent | null = null;
            for (let i = riverEvents.length - 1; i >= 0; i--) {
              const cand = riverEvents[i];
              if (cand.id < callAct.id && cand.action_type === 'bet_or_raise') {
                facingBet = cand;
                break;
              }
            }

            const potBeforeBet = facingBet
              ? facingBet.pot_before
              : Math.max(0, callAct.pot_before - callAct.amount);
            const facingBetAmount = facingBet ? facingBet.amount : callAct.amount;

            if (
              potBeforeBet > 0 &&
              facingBetAmount * 2 >= potBeforeBet &&
              callAct.amount * 2 >= potBeforeBet
            ) {
              winnerEvt.hero_call = 1;
              break;
            }
          }
        }
      }

      // Pot-level checks (all-in showdown, river_miracle for winner, official_badbeat for beaten opponent)
      const wonPots = potResults.filter((pot) => pot.winnerUserIds.includes(pid));
      for (const pot of wonPots) {
        const otherEligible = pot.eligibleUserIds.filter((oid) => oid !== pid);
        const winnerPlayer = playerById.get(pid);
        const anyAllInInPot =
          Boolean(winnerPlayer?.is_all_in) ||
          otherEligible.some((oid) => Boolean(playerById.get(oid)?.is_all_in));

        if (winnerEvt && anyAllInInPot && otherEligible.length > 0) {
          winnerEvt.allin_winner_10 = 1;
        }

        if (allInBeforeRiver && communityCards.length === 5 && anyAllInInPot) {
          const winnerTurnHand = turnHandsByPlayerId[pid];
          const winnerRiverHand = evaluatedHandsByPlayerId[pid];
          if (winnerTurnHand && winnerRiverHand) {
            for (const oid of otherEligible) {
              if (pot.winnerUserIds.includes(oid)) continue;
              const oppTurnHand = turnHandsByPlayerId[oid];
              const oppRiverHand = evaluatedHandsByPlayerId[oid];
              if (
                oppTurnHand &&
                oppRiverHand &&
                compareHands(winnerTurnHand, oppTurnHand) < 0 &&
                compareHands(winnerRiverHand, oppRiverHand) > 0
              ) {
                if (winnerEvt) {
                  winnerEvt.river_miracle = 1;
                }
                const loserEvt = ensureEvent(oid);
                if (loserEvt) {
                  loserEvt.official_badbeat = 1;
                }
              }
            }
          }
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // 3. Bust Kills (`table_reaper`): opponents reduced to 0 chips on this hand
  // --------------------------------------------------------------------------
  for (const p of players) {
    if (p.is_eliminated) continue;
    const postChips = p.chips + (totalReturns[p.id] ?? 0);
    if (postChips !== 0) continue;

    const contestedPots = potResults.filter((pot) => pot.eligibleUserIds.includes(p.id));
    const decisivePot =
      contestedPots.length > 0 ? contestedPots[contestedPots.length - 1] : potResults[0];
    if (!decisivePot) continue;

    for (const killerId of decisivePot.winnerUserIds) {
      if (killerId === p.id) continue;
      const evt = ensureEvent(killerId);
      if (evt) {
        evt.bust_kills = (evt.bust_kills ?? 0) + 1;
      }
    }
  }

  // Filter out empty event records with no counters set
  return Array.from(eventsByPlayerId.values()).filter((evt) => Object.keys(evt).length > 1);
}
