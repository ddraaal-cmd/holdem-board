import {
  type EvaluatedHand,
  type PotWinnerResult,
  evaluateHand,
} from './poker/index.ts';

export type TablePos = 'BTN' | 'SB' | 'BB' | 'UTG' | 'MP' | 'CO';
export type TelemetryStreet = 'preflop' | 'flop' | 'turn' | 'river';
export type TelemetryAction = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'all_in';

export interface TelemetryEventRow {
  id: number;
  street: TelemetryStreet;
  actor_player_id: string;
  seat: number;
  action: TelemetryAction;
  amount: number;
  pot_before: number;
  pot_ratio_pct: number;
  is_all_in: boolean;
  is_forced: boolean;
}

export interface HandLogPlayerInput {
  id: string;
  user_id: string | null;
  nickname: string;
  seat_index: number;
  chips: number;
  hand_start_chips: number;
  total_hand_bet: number;
  is_folded: boolean;
  is_all_in: boolean;
  has_acted: boolean;
  is_eliminated: boolean;
  is_bot: boolean;
}

export interface PlayerSnapshotEntry {
  seat: number;
  user_id: string | null;
  nickname: string;
  is_bot: boolean;
  table_pos: TablePos;
  starting_chips: number;
  ending_chips: number;
  chip_delta: number;
  hole_cards: string[];
  folded_street: TelemetryStreet | null;
  final_hand_rank: number | null;
  final_hand_name: string | null;
  is_winner: boolean;
}

export interface ActionTimelineEntry {
  street: TelemetryStreet;
  seat: number;
  action: TelemetryAction;
  amount: number;
  pot_before: number;
  pot_ratio_pct: number;
  is_all_in: boolean;
}

export interface WinnerEntry {
  seat: number;
  user_id: string | null;
  nickname: string;
  is_bot: boolean;
  amount_won: number;
  uncalled_refund: number;
  total_return: number;
}

export interface MatchHandLogRowPayload {
  room_id: string;
  hand_no: number;
  is_bb_walk: boolean;
  is_showdown: boolean;
  has_human_participation: boolean;
  pot_size: number;
  small_blind: number;
  big_blind: number;
  board_cards: string[];
  winners: WinnerEntry[];
  ice_heart_snipe_seats: number[];
  players_snapshot: PlayerSnapshotEntry[];
  actions_timeline: ActionTimelineEntry[];
}

export interface BuildMatchHandLogInput {
  roomId: string;
  handNo: number;
  /** Exact blinds for this hand from `rooms.blind_level` (preserves identical log schema). */
  smallBlind?: number;
  bigBlind?: number;
  dealerSeat: number;
  settlementType: 'fold_win' | 'showdown';
  communityCards: readonly string[];
  players: readonly HandLogPlayerInput[];
  holeCardsByPlayerId: ReadonlyMap<string, readonly string[]>;
  evaluatedHandsByPlayerId: Readonly<Record<string, EvaluatedHand | undefined>>;
  telemetryEvents: readonly TelemetryEventRow[];
  potResults: readonly PotWinnerResult[];
  payouts: Readonly<Record<string, number>>;
  uncalledRefunds: Readonly<Record<string, number>>;
  totalReturns: Readonly<Record<string, number>>;
  iceHeartSnipeSeats: readonly number[];
  preflopVpipPlayerIds?: ReadonlySet<string>;
}

const BLIND_LEVELS: ReadonlyArray<{ sb: number; bb: number }> = [
  { sb: 5, bb: 10 },
  { sb: 10, bb: 20 },
  { sb: 15, bb: 30 },
  { sb: 25, bb: 50 },
  { sb: 50, bb: 100 },
  { sb: 80, bb: 160 },
  { sb: 120, bb: 240 },
  { sb: 200, bb: 400 },
];

export function getBlindsForLevel(blindLevel: number | null | undefined): { sb: number; bb: number } {
  const safeLevel = Math.max(1, Math.min(BLIND_LEVELS.length, Math.floor(blindLevel ?? 1)));
  return BLIND_LEVELS[safeLevel - 1];
}

export function getBlindsForHand(handNo: number): { sb: number; bb: number } {
  const idx = Math.min(Math.floor((Math.max(1, handNo) - 1) / 8), BLIND_LEVELS.length - 1);
  return BLIND_LEVELS[idx];
}

/**
 * Normalizes a nickname to at most 12 Unicode code points without splitting surrogate pairs.
 */
export function normalizeTelemetryNickname(raw: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '플레이어';
  return Array.from(trimmed).slice(0, 12).join('');
}

/**
 * Assigns Hold'em table positions (`BTN`, `SB`, `BB`, `UTG`, `MP`, `CO`) clockwise from `dealerSeat`
 * across all players who were active at the start of the hand.
 */
export function computeTablePosByPlayerId(
  handPlayers: readonly HandLogPlayerInput[],
  dealerSeat: number,
): Map<string, TablePos> {
  const result = new Map<string, TablePos>();
  if (handPlayers.length === 0) return result;

  const sorted = [...handPlayers].sort((a, b) => a.seat_index - b.seat_index);
  const dealerIdx = sorted.findIndex((p) => p.seat_index === dealerSeat);

  let ordered: HandLogPlayerInput[];
  if (dealerIdx >= 0) {
    ordered = [...sorted.slice(dealerIdx), ...sorted.slice(0, dealerIdx)];
  } else {
    // Fallback if dealer seat was already eliminated prior to hand start
    const afterDealer = sorted.filter((p) => p.seat_index > dealerSeat);
    const upToDealer = sorted.filter((p) => p.seat_index <= dealerSeat);
    const clockwise = [...afterDealer, ...upToDealer];
    // Last seat clockwise before/at dealer acts as button reference
    ordered = clockwise.length > 0 ? [clockwise[clockwise.length - 1], ...clockwise.slice(0, -1)] : [];
  }

  const n = ordered.length;
  const templates: Record<number, readonly TablePos[]> = {
    1: ['BTN'],
    2: ['BTN', 'BB'],
    3: ['BTN', 'SB', 'BB'],
    4: ['BTN', 'SB', 'BB', 'UTG'],
    5: ['BTN', 'SB', 'BB', 'UTG', 'CO'],
    6: ['BTN', 'SB', 'BB', 'UTG', 'MP', 'CO'],
    7: ['BTN', 'SB', 'BB', 'UTG', 'MP', 'MP', 'CO'],
    8: ['BTN', 'SB', 'BB', 'UTG', 'UTG', 'MP', 'MP', 'CO'],
  };

  const labels = templates[Math.min(8, Math.max(1, n))] ?? templates[6];
  for (let i = 0; i < ordered.length; i++) {
    result.set(ordered[i].id, labels[i] ?? 'MP');
  }
  return result;
}

function safeEvaluateHand(
  holeCards: readonly string[] | undefined,
  boardCards: readonly string[],
): EvaluatedHand | null {
  if (!holeCards || holeCards.length !== 2) return null;
  if (boardCards.length < 3 || boardCards.length > 5) return null;
  try {
    return evaluateHand([...holeCards, ...boardCards]);
  } catch {
    return null;
  }
}

/**
 * Pure serializer for Step 4-1 `public.match_hand_logs` telemetry rows.
 * Computes exact BB-walk detection, human participation flag, normalized seat snapshots,
 * winners, and 4-street actions timeline without any DB or side-effect dependencies.
 */
export function buildMatchHandLogPayload(input: BuildMatchHandLogInput): MatchHandLogRowPayload {
  const {
    roomId,
    handNo,
    dealerSeat,
    settlementType,
    communityCards,
    players,
    holeCardsByPlayerId,
    evaluatedHandsByPlayerId,
    telemetryEvents,
    potResults,
    payouts,
    uncalledRefunds,
    totalReturns,
    iceHeartSnipeSeats,
    preflopVpipPlayerIds,
  } = input;

  const fallbackBlinds = getBlindsForHand(handNo);
  const blinds = {
    sb: typeof input.smallBlind === 'number' && input.smallBlind > 0 ? input.smallBlind : fallbackBlinds.sb,
    bb: typeof input.bigBlind === 'number' && input.bigBlind > 0 ? input.bigBlind : fallbackBlinds.bb,
  };
  const boardCards = [...communityCards];
  const isShowdown = settlementType === 'showdown';

  // Include every player who was dealt into this hand
  const handPlayers = [...players]
    .filter((p) => p.hand_start_chips > 0 || p.total_hand_bet > 0 || !p.is_eliminated)
    .sort((a, b) => a.seat_index - b.seat_index);

  const tablePosByPlayerId = computeTablePosByPlayerId(handPlayers, dealerSeat);

  // Map fold street per player from recorded telemetry events
  const foldedStreetByPlayerId = new Map<string, TelemetryStreet>();
  const voluntaryActionsByPlayerId = new Map<string, TelemetryEventRow[]>();

  for (const ev of telemetryEvents) {
    if (ev.action === 'fold' && !foldedStreetByPlayerId.has(ev.actor_player_id)) {
      foldedStreetByPlayerId.set(ev.actor_player_id, ev.street);
    }
    if (!ev.is_forced && ev.action !== 'fold') {
      const list = voluntaryActionsByPlayerId.get(ev.actor_player_id) ?? [];
      list.push(ev);
      voluntaryActionsByPlayerId.set(ev.actor_player_id, list);
    }
  }

  // Pure preflop BB Walk: fold_win on empty board where sole non-folded player never acted voluntarily
  const soleSurvivors = handPlayers.filter((p) => !p.is_eliminated && !p.is_folded);
  const soleSurvivor = soleSurvivors.length === 1 ? soleSurvivors[0] : null;
  const soleVoluntaryActions = soleSurvivor
    ? (voluntaryActionsByPlayerId.get(soleSurvivor.id) ?? [])
    : [];
  const soleHadPreflopVpip = Boolean(
    soleSurvivor &&
      (preflopVpipPlayerIds?.has(soleSurvivor.id) ||
        soleVoluntaryActions.some((a) => a.action !== 'fold')),
  );

  const isBbWalk = Boolean(
    settlementType === 'fold_win' &&
      boardCards.length === 0 &&
      soleSurvivor &&
      !soleSurvivor.has_acted &&
      !soleHadPreflopVpip,
  );

  // Contested pot size (sum of main + side pots, excluding uncalled excess refunds)
  const contestedPot = potResults.reduce((sum, pot) => sum + Math.max(0, pot.potAmount), 0);
  const potSize =
    contestedPot > 0
      ? contestedPot
      : handPlayers.reduce((sum, p) => sum + Math.max(0, p.total_hand_bet), 0);

  const playersSnapshot: PlayerSnapshotEntry[] = [];
  const winners: WinnerEntry[] = [];
  let hasHumanParticipation = false;

  for (const p of handPlayers) {
    const nickname = normalizeTelemetryNickname(p.nickname);
    const hole = holeCardsByPlayerId.get(p.id);
    const holeCards = hole && hole.length === 2 ? [...hole] : [];

    const startingChips = Math.max(0, p.hand_start_chips);
    const totalReturn = Math.max(0, totalReturns[p.id] ?? 0);
    const amountWon = Math.max(0, payouts[p.id] ?? 0);
    const uncalledRefund = Math.max(0, uncalledRefunds[p.id] ?? 0);
    const endingChips = Math.max(0, p.chips + totalReturn);
    const chipDelta = endingChips - startingChips;
    const isWinner = amountWon > 0;

    let foldedStreet: TelemetryStreet | null = null;
    if (p.is_folded) {
      foldedStreet =
        foldedStreetByPlayerId.get(p.id) ??
        (boardCards.length === 0
          ? 'preflop'
          : boardCards.length === 3
            ? 'flop'
            : boardCards.length === 4
              ? 'turn'
              : 'river');
    }

    const evaluated =
      evaluatedHandsByPlayerId[p.id] ??
      (boardCards.length >= 3 ? safeEvaluateHand(holeCards, boardCards) : null);

    playersSnapshot.push({
      seat: p.seat_index,
      user_id: p.user_id,
      nickname,
      is_bot: p.is_bot,
      table_pos: tablePosByPlayerId.get(p.id) ?? 'MP',
      starting_chips: startingChips,
      ending_chips: endingChips,
      chip_delta: chipDelta,
      hole_cards: holeCards,
      folded_street: foldedStreet,
      final_hand_rank: evaluated ? evaluated.rank : null,
      final_hand_name: evaluated ? evaluated.name : null,
      is_winner: isWinner,
    });

    if (isWinner) {
      winners.push({
        seat: p.seat_index,
        user_id: p.user_id,
        nickname,
        is_bot: p.is_bot,
        amount_won: amountWon,
        uncalled_refund: uncalledRefund,
        total_return: totalReturn,
      });
    }

    // Human participation check:
    // Any real human who went beyond a simple preflop fold (voluntarily entered pot,
    // saw flop/turn/river, reached showdown, or won a non-BB-walk pot).
    if (!p.is_bot && !isBbWalk) {
      const humanVolActions = voluntaryActionsByPlayerId.get(p.id) ?? [];
      const sawPostflop =
        boardCards.length >= 3 && (!p.is_folded || (foldedStreet !== null && foldedStreet !== 'preflop'));
      const actedVoluntarily =
        humanVolActions.length > 0 || Boolean(preflopVpipPlayerIds?.has(p.id));
      const reachedShowdownOrWon = (!p.is_folded && (isShowdown || isWinner)) || isWinner;

      if (sawPostflop || actedVoluntarily || reachedShowdownOrWon) {
        hasHumanParticipation = true;
      }
    }
  }

  winners.sort((a, b) => b.amount_won - a.amount_won || a.seat - b.seat);

  const actionsTimeline: ActionTimelineEntry[] = telemetryEvents.map((ev) => ({
    street: ev.street,
    seat: ev.seat,
    action: ev.action,
    amount: Math.max(0, ev.amount),
    pot_before: Math.max(0, ev.pot_before),
    pot_ratio_pct: Math.max(0, ev.pot_ratio_pct),
    is_all_in: Boolean(ev.is_all_in),
  }));

  const uniqueSnipeSeats = Array.from(
    new Set(iceHeartSnipeSeats.filter((s) => Number.isInteger(s) && s >= 0)),
  ).sort((a, b) => a - b);

  return {
    room_id: roomId,
    hand_no: handNo,
    is_bb_walk: isBbWalk,
    is_showdown: isShowdown,
    has_human_participation: hasHumanParticipation,
    pot_size: potSize,
    small_blind: blinds.sb,
    big_blind: blinds.bb,
    board_cards: boardCards,
    winners,
    ice_heart_snipe_seats: uniqueSnipeSeats,
    players_snapshot: playersSnapshot,
    actions_timeline: actionsTimeline,
  };
}
