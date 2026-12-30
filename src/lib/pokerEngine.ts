import type { ActionType, BlindLevel, GameStateSnapshot, Player, Room, Street } from '../types/game';
import type { PlayerContribution } from './poker/types';

export const STARTING_CHIPS = 1000;
export const HANDS_PER_BLIND_LEVEL = 8;
export const FINAL_TURBO_HANDS_PER_LEVEL = 5;

export const BLIND_LEVELS: readonly BlindLevel[] = [
  { level: 1, sb: 5, bb: 10 },
  { level: 2, sb: 10, bb: 20 },
  { level: 3, sb: 15, bb: 30 },
  { level: 4, sb: 25, bb: 50 },
  { level: 5, sb: 50, bb: 100 },
  { level: 6, sb: 80, bb: 160 },
  { level: 7, sb: 120, bb: 240 },
  { level: 8, sb: 200, bb: 400 },
] as const;

export const STREET_LABELS: Record<Street, string> = {
  preflop: '프리플랍',
  flop: '플랍',
  turn: '턴',
  river: '리버',
  showdown: '쇼다운',
};

export interface BlindInfo {
  level: number;
  sb: number;
  bb: number;
  handInLevel: number;
  handsPerLevel: number;
  handsRemaining: number;
  isMaxLevel: boolean;
  isFinalTurbo: boolean;
  nextBlind: BlindLevel | null;
  previousBlind: BlindLevel | null;
  blindUpReason: Room['blind_up_reason'];
}

export function getBlindLevelByNumber(level: number | null | undefined): BlindLevel {
  const safeLevel = Math.max(1, Math.min(BLIND_LEVELS.length, Math.floor(level ?? 1)));
  return BLIND_LEVELS[safeLevel - 1];
}

export function getBlindInfo(handNumber: number): BlindInfo {
  const safeHand = Math.max(1, handNumber);
  const rawIndex = Math.floor((safeHand - 1) / HANDS_PER_BLIND_LEVEL);
  const levelIndex = Math.min(rawIndex, BLIND_LEVELS.length - 1);
  const current = BLIND_LEVELS[levelIndex];
  const isMaxLevel = levelIndex >= BLIND_LEVELS.length - 1;
  const handInLevel = ((safeHand - 1) % HANDS_PER_BLIND_LEVEL) + 1;

  return {
    level: current.level,
    sb: current.sb,
    bb: current.bb,
    handInLevel,
    handsPerLevel: HANDS_PER_BLIND_LEVEL,
    handsRemaining: isMaxLevel ? 0 : Math.max(1, HANDS_PER_BLIND_LEVEL - handInLevel + 1),
    isMaxLevel,
    isFinalTurbo: false,
    nextBlind: isMaxLevel ? null : BLIND_LEVELS[levelIndex + 1],
    previousBlind: null,
    blindUpReason: null,
  };
}

export function getBlindInfoFromRoom(
  room: Pick<
    Room,
    | 'hand_number'
    | 'blind_level'
    | 'hands_in_blind_level'
    | 'is_final_turbo'
    | 'previous_blind_level'
    | 'blind_up_reason'
  >,
  aliveCount?: number,
): BlindInfo {
  const hasExplicitLevel =
    typeof room.blind_level === 'number' && Number.isFinite(room.blind_level) && room.blind_level >= 1;
  const fallback = getBlindInfo(room.hand_number);
  const current = hasExplicitLevel ? getBlindLevelByNumber(room.blind_level) : getBlindLevelByNumber(fallback.level);
  const levelIndex = current.level - 1;
  const isMaxLevel = levelIndex >= BLIND_LEVELS.length - 1;
  const isFinalTurbo = Boolean(room.is_final_turbo) || aliveCount === 2;
  const handsPerLevel = isFinalTurbo ? FINAL_TURBO_HANDS_PER_LEVEL : HANDS_PER_BLIND_LEVEL;
  const rawHandInLevel =
    typeof room.hands_in_blind_level === 'number' &&
    Number.isFinite(room.hands_in_blind_level) &&
    room.hands_in_blind_level >= 0
      ? Math.floor(room.hands_in_blind_level)
      : fallback.handInLevel;
  const handInLevel = Math.min(handsPerLevel, rawHandInLevel);
  const handsRemaining = isMaxLevel
    ? 0
    : handInLevel === 0
      ? handsPerLevel
      : Math.max(1, handsPerLevel - handInLevel + 1);

  const previousBlind =
    typeof room.previous_blind_level === 'number' && room.previous_blind_level >= 1
      ? getBlindLevelByNumber(room.previous_blind_level)
      : null;

  return {
    level: current.level,
    sb: current.sb,
    bb: current.bb,
    handInLevel,
    handsPerLevel,
    handsRemaining,
    isMaxLevel,
    isFinalTurbo,
    nextBlind: isMaxLevel ? null : BLIND_LEVELS[levelIndex + 1],
    previousBlind,
    blindUpReason: room.blind_up_reason ?? null,
  };
}

export interface NextHandBlindPreview {
  isBlindUpNext: boolean;
  nextBlind: BlindLevel;
  reason: 'elimination' | 'hands' | null;
}

/**
 * Predicts the exact blind posted when the upcoming hand starts from a settled showdown.
 * Accounts for elimination instant blind-up (already applied with `hands_in_blind_level = 0`)
 * and normal/Final-Turbo hand-count blind-ups (`8` or `5` hands).
 */
export function getNextHandBlindPreview(
  room: Pick<
    Room,
    | 'hand_number'
    | 'blind_level'
    | 'hands_in_blind_level'
    | 'is_final_turbo'
    | 'previous_blind_level'
    | 'blind_up_reason'
  >,
  survivorCount?: number,
): NextHandBlindPreview {
  const info = getBlindInfoFromRoom(room, survivorCount);
  const currentLevelObj = getBlindLevelByNumber(info.level);

  // Elimination already bumped `room.blind_level` and reset `hands_in_blind_level = 0`
  if (room.blind_up_reason === 'elimination' && room.hands_in_blind_level === 0) {
    return {
      isBlindUpNext: true,
      nextBlind: currentLevelObj,
      reason: 'elimination',
    };
  }

  // Hand-count bump will trigger when starting the next hand
  if (!info.isMaxLevel && info.handInLevel >= info.handsPerLevel && info.nextBlind) {
    return {
      isBlindUpNext: true,
      nextBlind: info.nextBlind,
      reason: 'hands',
    };
  }

  return {
    isBlindUpNext: false,
    nextBlind: currentLevelObj,
    reason: null,
  };
}

export interface RoleSeats {
  dealerSeat: number;
  sbSeat: number | null;
  bbSeat: number | null;
  isHeadsUp: boolean;
}

function sortBySeat(players: Player[]): Player[] {
  return [...players].sort((a, b) => a.seat_index - b.seat_index);
}

/**
 * Returns the first player in `candidates` strictly clockwise after `fromSeat`,
 * wrapping around to the lowest seat_index.
 */
function findNextClockwise(candidates: Player[], fromSeat: number): Player | null {
  if (candidates.length === 0) return null;
  const sorted = sortBySeat(candidates);
  const after = sorted.find((p) => p.seat_index > fromSeat);
  return after ?? sorted[0];
}

export function getRoleSeats(players: Player[], dealerSeat: number): RoleSeats {
  const alive = sortBySeat(players.filter((p) => !p.is_eliminated));
  if (alive.length < 2) {
    return {
      dealerSeat,
      sbSeat: null,
      bbSeat: null,
      isHeadsUp: false,
    };
  }

  const dealer = alive.find((p) => p.seat_index === dealerSeat) ?? alive[0];

  // Heads-up rule: 2 survivors -> BTN posts SB and acts first preflop, BB acts first postflop
  if (alive.length === 2) {
    const other = alive.find((p) => p.seat_index !== dealer.seat_index)!;
    return {
      dealerSeat: dealer.seat_index,
      sbSeat: dealer.seat_index,
      bbSeat: other.seat_index,
      isHeadsUp: true,
    };
  }

  const sbPlayer = findNextClockwise(alive, dealer.seat_index)!;
  const bbPlayer = findNextClockwise(alive, sbPlayer.seat_index)!;

  return {
    dealerSeat: dealer.seat_index,
    sbSeat: sbPlayer.seat_index,
    bbSeat: bbPlayer.seat_index,
    isHeadsUp: false,
  };
}

/**
 * Returns the canonical non-empty participant ID (`players.id`) for both human players
 * and AI bots (whose `user_id` is `null`).
 */
export function getParticipantId(player: Pick<Player, 'id'>): string {
  return player.id;
}

/**
 * Returns player `id`s (`players.id`) ordered clockwise starting immediately to the left of
 * `dealerSeat`, with `dealerSeat` placed LAST. Safe for mixed human + AI bot (`user_id = null`) tables.
 */
export function getSeatOrderByPlayerId(players: Player[], dealerSeat: number): string[] {
  const sorted = sortBySeat(players);
  const afterDealer = sorted.filter((p) => p.seat_index > dealerSeat);
  const upToDealer = sorted.filter((p) => p.seat_index <= dealerSeat);
  return [...afterDealer, ...upToDealer].map((p) => p.id);
}

/**
 * Builds `PlayerContribution[]` keyed strictly by `players.id` (never `user_id`),
 * guaranteeing every human and AI bot (`user_id = null`) has a unique non-empty ID.
 */
export function buildPlayerContributions(players: Player[]): PlayerContribution[] {
  return players
    .filter((p) => !p.is_eliminated || p.total_hand_bet > 0)
    .map((p) => ({
      userId: p.id,
      totalContributed: p.total_hand_bet,
      isFolded: p.is_eliminated || p.is_folded,
    }));
}

/**
 * Returns player `user_id`s (falling back to `id` for bots) ordered clockwise starting
 * immediately to the left of `dealerSeat`, with `dealerSeat` itself placed LAST.
 * - 3+ players: [SB, BB, ..., BTN]
 * - Heads-up (2 players): [BB, BTN(SB)]
 */
export function getSeatOrderFromLeftOfButton(players: Player[], dealerSeat: number): string[] {
  const sorted = sortBySeat(players);
  const afterDealer = sorted.filter((p) => p.seat_index > dealerSeat);
  const upToDealer = sorted.filter((p) => p.seat_index <= dealerSeat);
  return [...afterDealer, ...upToDealer].map((p) => p.user_id ?? p.id);
}

function cloneState(room: Room, players: Player[]): GameStateSnapshot {
  return {
    room: { ...room },
    players: players.map((p) => ({ ...p })),
  };
}

/**
 * Initializes the very first hand (hand_number = 1) from waiting state.
 */
export function startGame(room: Room, players: Player[]): GameStateSnapshot {
  const sorted = sortBySeat(players);
  if (sorted.length < 2) {
    throw new Error('게임을 시작하려면 최소 2명의 참가자가 필요합니다.');
  }

  const resetPlayers = sorted.map((p) => ({
    ...p,
    chips: STARTING_CHIPS,
    hand_start_chips: STARTING_CHIPS,
    current_bet: 0,
    total_hand_bet: 0,
    is_folded: false,
    is_all_in: false,
    has_acted: false,
    is_eliminated: false,
    finish_rank: null,
  }));

  const firstDealerSeat = resetPlayers[0].seat_index;
  const startsHeadsUp = resetPlayers.length === 2;

  const nextRoom: Room = {
    ...room,
    status: 'playing',
    hand_number: 1,
    blind_level: 1,
    hands_in_blind_level: 1,
    blind_up_reason: null,
    previous_blind_level: null,
    blind_up_hand_number: null,
    // 2-player rooms start in 5-hand Final Turbo immediately (HUD mini badge ONLY, NO center banner!)
    is_final_turbo: startsHeadsUp,
    final_turbo_triggered_at: null,
    dealer_seat: firstDealerSeat,
  };

  return setupNewHand(nextRoom, resetPlayers, firstDealerSeat, 1, '게임이 시작되었습니다!');
}

/**
 * Sets up a fresh hand: snapshots hand_start_chips, posts SB/BB for `room.blind_level`,
 * and determines first actor.
 */
function setupNewHand(
  baseRoom: Room,
  basePlayers: Player[],
  dealerSeat: number,
  handNumber: number,
  prefixActionText?: string,
): GameStateSnapshot {
  const { room, players } = cloneState(baseRoom, basePlayers);
  const blind = getBlindLevelByNumber(room.blind_level);

  // Reset per-hand fields and snapshot hand_start_chips BEFORE blinds
  for (const p of players) {
    p.hand_start_chips = p.chips;
    p.current_bet = 0;
    p.total_hand_bet = 0;
    p.is_folded = p.is_eliminated;
    p.is_all_in = false;
    p.has_acted = false;
  }

  const roles = getRoleSeats(players, dealerSeat);
  const sbPlayer = players.find((p) => p.seat_index === roles.sbSeat);
  const bbPlayer = players.find((p) => p.seat_index === roles.bbSeat);

  let pot = 0;
  let sbPosted = 0;
  let bbPosted = 0;

  if (sbPlayer) {
    sbPosted = Math.min(sbPlayer.chips, blind.sb);
    sbPlayer.chips -= sbPosted;
    sbPlayer.current_bet = sbPosted;
    sbPlayer.total_hand_bet = sbPosted;
    if (sbPlayer.chips === 0) sbPlayer.is_all_in = true;
    pot += sbPosted;
  }

  if (bbPlayer) {
    bbPosted = Math.min(bbPlayer.chips, blind.bb);
    bbPlayer.chips -= bbPosted;
    bbPlayer.current_bet = bbPosted;
    bbPlayer.total_hand_bet = bbPosted;
    if (bbPlayer.chips === 0) bbPlayer.is_all_in = true;
    pot += bbPosted;
  }

  const currentBet = Math.max(sbPosted, bbPosted);

  room.status = 'playing';
  room.hand_number = handNumber;
  room.street = 'preflop';
  room.pot = pot;
  room.current_bet = currentBet;
  room.min_raise = blind.bb;
  room.dealer_seat = roles.dealerSeat;
  room.last_aggressor_seat = roles.bbSeat;
  room.community_cards = [];

  const blindLabel = `핸드 #${handNumber} 시작 (블라인드 ${blind.sb}/${blind.bb})`;
  room.last_action_text = prefixActionText ? `${prefixActionText} · ${blindLabel}` : blindLabel;

  // Determine first player to act preflop
  const contenders = players.filter((p) => !p.is_eliminated && !p.is_folded);
  const actionable = contenders.filter((p) => !p.is_all_in);

  // If <= 1 player can act AND nobody needs to call, go straight to showdown
  const needsCall = actionable.some((p) => p.current_bet < room.current_bet);
  if (actionable.length === 0 || (actionable.length === 1 && !needsCall)) {
    room.street = 'showdown';
    room.current_turn_seat = null;
    return { room, players };
  }

  if (roles.isHeadsUp) {
    // Heads-up preflop: BTN/SB acts first if not all-in, otherwise BB
    const first =
      sbPlayer && !sbPlayer.is_all_in
        ? sbPlayer
        : bbPlayer && !bbPlayer.is_all_in
          ? bbPlayer
          : actionable[0];
    room.current_turn_seat = first.seat_index;
  } else {
    // 3+ players preflop: first actionable player clockwise after BB (UTG)
    const first = findNextClockwise(actionable, roles.bbSeat ?? roles.dealerSeat);
    room.current_turn_seat = first ? first.seat_index : null;
  }

  return { room, players };
}

export interface ActionBounds {
  canCheck: boolean;
  toCall: number;
  callAmount: number;
  canRaise: boolean;
  minRaiseTo: number;
  maxRaiseTo: number;
}

export function getActionBounds(room: Room, player: Player): ActionBounds {
  const blind = getBlindInfoFromRoom(room);
  const toCall = Math.max(0, room.current_bet - player.current_bet);
  const callAmount = Math.min(player.chips, toCall);
  const maxRaiseTo = player.current_bet + player.chips;
  const rawMinRaiseTo =
    room.current_bet === 0 ? blind.bb : room.current_bet + Math.max(room.min_raise, blind.bb);
  const minRaiseTo = Math.min(maxRaiseTo, rawMinRaiseTo);
  const canRaise = player.chips > toCall && maxRaiseTo > room.current_bet;

  return {
    canCheck: toCall === 0,
    toCall,
    callAmount,
    canRaise,
    minRaiseTo,
    maxRaiseTo,
  };
}

/**
 * Applies a player's betting action and advances turn, street, or hand as appropriate.
 */
export function applyPlayerAction(
  baseRoom: Room,
  basePlayers: Player[],
  actorUserId: string,
  action: ActionType,
  raiseToAmount?: number,
): GameStateSnapshot {
  const { room, players } = cloneState(baseRoom, basePlayers);

  if (room.status !== 'playing' || room.street === 'showdown') {
    throw new Error('현재 베팅할 수 있는 상태가 아닙니다.');
  }

  const actor = players.find((p) => !p.is_bot && p.user_id === actorUserId);
  if (!actor) {
    throw new Error('참가자를 찾을 수 없습니다.');
  }

  if (room.current_turn_seat !== actor.seat_index) {
    throw new Error('본인 차례가 아닙니다.');
  }

  if (actor.is_eliminated || actor.is_folded || actor.is_all_in) {
    throw new Error('행동할 수 없는 상태입니다.');
  }

  const bounds = getActionBounds(room, actor);
  let actionText = '';

  if (action === 'fold') {
    actor.is_folded = true;
    actor.has_acted = true;
    actionText = `${actor.nickname} 폴드`;
  } else if (action === 'check') {
    if (!bounds.canCheck) {
      throw new Error('체크할 수 없습니다. 콜 또는 레이즈하세요.');
    }
    actor.has_acted = true;
    actionText = `${actor.nickname} 체크`;
  } else if (action === 'call') {
    if (bounds.toCall === 0) {
      actor.has_acted = true;
      actionText = `${actor.nickname} 체크`;
    } else {
      const paid = bounds.callAmount;
      actor.chips -= paid;
      actor.current_bet += paid;
      actor.total_hand_bet += paid;
      room.pot += paid;
      actor.has_acted = true;
      if (actor.chips === 0) {
        actor.is_all_in = true;
        actionText = `${actor.nickname} 올인 콜 (${actor.current_bet.toLocaleString()})`;
      } else {
        actionText = `${actor.nickname} 콜 (${paid.toLocaleString()})`;
      }
    }
  } else if (action === 'raise') {
    if (!bounds.canRaise) {
      throw new Error('레이즈할 칩이 부족합니다.');
    }

    const target = Math.floor(raiseToAmount ?? bounds.minRaiseTo);
    const clampedTarget = Math.min(bounds.maxRaiseTo, Math.max(bounds.minRaiseTo, target));
    const added = clampedTarget - actor.current_bet;
    if (added <= 0) {
      throw new Error('유효한 레이즈 금액이 아닙니다.');
    }

    const prevBet = room.current_bet;
    const raiseIncrement = clampedTarget - prevBet;

    actor.chips -= added;
    actor.current_bet = clampedTarget;
    actor.total_hand_bet += added;
    room.pot += added;
    actor.has_acted = true;

    if (raiseIncrement >= room.min_raise) {
      room.min_raise = raiseIncrement;
    }
    room.current_bet = clampedTarget;
    room.last_aggressor_seat = actor.seat_index;

    // Reset has_acted for all other non-folded, non-all-in contenders
    for (const p of players) {
      if (p.id !== actor.id && !p.is_eliminated && !p.is_folded && !p.is_all_in) {
        p.has_acted = false;
      }
    }

    if (actor.chips === 0) {
      actor.is_all_in = true;
      actionText = `${actor.nickname} 올인! (${clampedTarget.toLocaleString()})`;
    } else if (prevBet === 0) {
      actionText = `${actor.nickname} 벳 ${clampedTarget.toLocaleString()}`;
    } else {
      actionText = `${actor.nickname} 레이즈 ${clampedTarget.toLocaleString()}`;
    }
  }

  room.last_action_text = actionText;

  // 1. Check if only 1 non-folded contender remains
  const contenders = players.filter((p) => !p.is_eliminated && !p.is_folded);
  if (contenders.length === 1) {
    if (room.game_mode === 'online') {
      // Online mode: leave pot & total_hand_bet intact for server-side atomic settle_online_hand
      room.street = 'showdown';
      room.current_turn_seat = null;
      room.last_action_text = `${actionText} · 전원 폴드 정산 중...`;
      return { room, players };
    }

    const winner = contenders[0];
    return settleHandAndAdvance(
      room,
      players,
      [winner.id],
      `${winner.nickname} 팟 ${room.pot.toLocaleString()} 자동 획득 (전원 폴드)`,
    );
  }

  // 2. Check who still needs to act in the current street
  const actionable = contenders.filter((p) => !p.is_all_in);
  const pending = actionable.filter((p) => !p.has_acted || p.current_bet < room.current_bet);

  if (pending.length > 0) {
    const nextActor = findNextClockwise(pending, actor.seat_index)!;
    room.current_turn_seat = nextActor.seat_index;
    return { room, players };
  }

  // 3. Current betting round is complete -> advance street
  return advanceStreet(room, players, actionText);
}

const NEXT_STREET: Record<Exclude<Street, 'showdown'>, Street> = {
  preflop: 'flop',
  flop: 'turn',
  turn: 'river',
  river: 'showdown',
};

function advanceStreet(room: Room, players: Player[], lastActionText: string): GameStateSnapshot {
  const contenders = players.filter((p) => !p.is_eliminated && !p.is_folded);
  const actionable = contenders.filter((p) => !p.is_all_in);

  // If <= 1 player can still bet (everyone else is all-in), go straight to showdown / all-in runout
  if (actionable.length <= 1 || room.street === 'river') {
    const isEarlyRunout = room.street !== 'river' && actionable.length <= 1;
    room.street = 'showdown';
    room.current_turn_seat = null;
    if (room.game_mode === 'online') {
      room.last_action_text = isEarlyRunout
        ? `${lastActionText} · 올인 런아웃 진행 중...`
        : `${lastActionText} · 쇼다운 카드 공개 중...`;
    } else {
      room.last_action_text = `${lastActionText} · 쇼다운! 방장이 승자를 선택하세요`;
    }
    return { room, players };
  }

  const nextStreet = NEXT_STREET[room.street as Exclude<Street, 'showdown'>];
  const blind = getBlindInfoFromRoom(room);

  room.street = nextStreet;
  room.current_bet = 0;
  room.min_raise = blind.bb;
  room.last_aggressor_seat = null;

  for (const p of players) {
    p.current_bet = 0;
    p.has_acted = false;
  }

  const roles = getRoleSeats(players, room.dealer_seat);
  let firstActor: Player | null = null;

  if (roles.isHeadsUp) {
    // Heads-up postflop: BB acts first!
    const bbPlayer = actionable.find((p) => p.seat_index === roles.bbSeat);
    firstActor = bbPlayer ?? actionable[0];
  } else {
    // 3+ players postflop: first actionable player clockwise after BTN
    firstActor = findNextClockwise(actionable, roles.dealerSeat);
  }

  room.current_turn_seat = firstActor ? firstActor.seat_index : null;
  room.last_action_text = `${lastActionText} · ${STREET_LABELS[nextStreet]} 진행`;

  return { room, players };
}

/**
 * Advances a settled online hand (`pot === 0`, `street === 'showdown'`) to the next hand:
 * rotates dealer button clockwise among survivors, applies 8-hand / 5-hand Final Turbo blind-up
 * respecting elimination counter resets, and posts SB/BB (auto heads-up BTN=SB reversal).
 */
export function advanceToNextHand(baseRoom: Room, basePlayers: Player[]): GameStateSnapshot {
  const { room, players } = cloneState(baseRoom, basePlayers);

  if (room.status !== 'playing') {
    throw new Error('진행 중인 게임에서만 다음 핸드를 시작할 수 있습니다.');
  }

  const survivors = players.filter((p) => !p.is_eliminated && p.chips > 0);
  if (survivors.length < 2) {
    throw new Error('생존 플레이어가 2명 미만입니다.');
  }

  const nextDealer = findNextClockwise(survivors, room.dealer_seat)!;
  const nextHandNumber = room.hand_number + 1;

  const currentInfo = getBlindInfoFromRoom(room, survivors.length);
  const prevLevel = currentInfo.level;
  const nextIsFinalTurbo = currentInfo.isFinalTurbo;
  const handsPerLevel = currentInfo.handsPerLevel;
  const curHandsInLevel =
    typeof room.hands_in_blind_level === 'number' && Number.isFinite(room.hands_in_blind_level)
      ? Math.max(0, Math.floor(room.hands_in_blind_level))
      : currentInfo.handInLevel;

  if (curHandsInLevel >= handsPerLevel) {
    const nextLevel = Math.min(BLIND_LEVELS.length, prevLevel + 1);
    room.blind_level = nextLevel;
    room.hands_in_blind_level = 1;
    if (nextLevel > prevLevel) {
      room.blind_up_reason = 'hands';
      room.previous_blind_level = prevLevel;
      room.blind_up_hand_number = nextHandNumber;
    } else {
      room.blind_up_reason = null;
    }
  } else {
    room.blind_level = prevLevel;
    room.hands_in_blind_level = curHandsInLevel + 1;
    // Preserve elimination blind-up metadata across the immediate `0 -> 1` transition; clear thereafter
    if (curHandsInLevel > 0) {
      room.blind_up_reason = null;
    }
  }
  room.is_final_turbo = nextIsFinalTurbo;

  return setupNewHand(room, players, nextDealer.seat_index, nextHandNumber);
}

/**
 * Resolves showdown by distributing the pot among selected winner(s),
 * applying simultaneous elimination tie-breaking by hand_start_chips,
 * and either finishing the tournament or starting the next hand.
 */
export function resolveShowdown(
  baseRoom: Room,
  basePlayers: Player[],
  winnerIds: string[],
): GameStateSnapshot {
  const { room, players } = cloneState(baseRoom, basePlayers);

  if (room.status !== 'playing' || room.street !== 'showdown') {
    throw new Error('쇼다운 상태에서만 승자를 지정할 수 있습니다.');
  }

  const validWinners = players.filter(
    (p) => winnerIds.includes(p.id) && !p.is_eliminated && !p.is_folded,
  );

  if (validWinners.length === 0) {
    throw new Error('최소 1명의 승자를 선택해야 합니다.');
  }

  const winnerNames = validWinners.map((w) => w.nickname).join(', ');
  const summary =
    validWinners.length === 1
      ? `${winnerNames} 팟 ${room.pot.toLocaleString()} 획득`
      : `${winnerNames} 공동 승리 (팟 ${room.pot.toLocaleString()} 분배)`;

  return settleHandAndAdvance(
    room,
    players,
    validWinners.map((w) => w.id),
    summary,
  );
}

function settleHandAndAdvance(
  room: Room,
  players: Player[],
  winnerIds: string[],
  summaryText: string,
): GameStateSnapshot {
  const winners = players.filter((p) => winnerIds.includes(p.id));
  const pot = room.pot;

  if (winners.length > 0 && pot > 0) {
    const share = Math.floor(pot / winners.length);
    let remainder = pot % winners.length;

    // Standard poker rule: odd chips go clockwise starting from left of dealer button
    const orderedWinners: Player[] = [];
    let cursorSeat = room.dealer_seat;
    const remaining = [...winners];
    while (remaining.length > 0) {
      const next = findNextClockwise(remaining, cursorSeat)!;
      orderedWinners.push(next);
      cursorSeat = next.seat_index;
      const idx = remaining.findIndex((p) => p.id === next.id);
      remaining.splice(idx, 1);
    }

    for (const w of orderedWinners) {
      const extra = remainder > 0 ? 1 : 0;
      if (remainder > 0) remainder -= 1;
      w.chips += share + extra;
    }
  }

  // Handle eliminations (chips === 0) with tie-breaking by hand_start_chips
  const newlyEliminated = players.filter((p) => !p.is_eliminated && p.chips === 0);
  const survivors = players.filter((p) => !p.is_eliminated && p.chips > 0);

  if (newlyEliminated.length > 0) {
    // Higher hand_start_chips -> better (smaller number) finish_rank
    const sortedElim = [...newlyEliminated].sort((a, b) => b.hand_start_chips - a.hand_start_chips);
    const baseRank = survivors.length + 1;

    sortedElim.forEach((p, idx) => {
      p.is_eliminated = true;
      p.is_folded = true;
      p.is_all_in = false;
      p.current_bet = 0;

      if (idx > 0 && p.hand_start_chips === sortedElim[idx - 1].hand_start_chips) {
        p.finish_rank = sortedElim[idx - 1].finish_rank;
      } else {
        p.finish_rank = baseRank + idx;
      }
    });
  }

  // Check if tournament is over (<= 1 survivor)
  if (survivors.length <= 1) {
    if (survivors.length === 1) {
      survivors[0].finish_rank = 1;
      survivors[0].current_bet = 0;
    }
    room.status = 'finished';
    room.pot = 0;
    room.current_bet = 0;
    room.current_turn_seat = null;
    room.community_cards = [];
    room.last_action_text = `${summaryText} · 게임 종료!`;
    return { room, players };
  }

  // Advance dealer button clockwise to next surviving player & compute next blind state
  const nextDealer = findNextClockwise(survivors, room.dealer_seat)!;
  const nextHandNumber = room.hand_number + 1;

  const currentInfo = getBlindInfoFromRoom(room);
  const survivorsBefore = survivors.length + newlyEliminated.length;
  const prevLevel = currentInfo.level;
  const wasFinalTurbo = Boolean(room.is_final_turbo);
  const nextIsFinalTurbo = wasFinalTurbo || survivors.length === 2;
  const enteredFinalTurbo = !wasFinalTurbo && survivorsBefore >= 3 && survivors.length === 2;

  if (newlyEliminated.length > 0) {
    // Elimination instant blind-up: MAX +1 level per hand even on simultaneous busts + counter reset
    const nextLevel = Math.min(BLIND_LEVELS.length, prevLevel + 1);
    room.blind_level = nextLevel;
    room.hands_in_blind_level = 1;
    if (nextLevel > prevLevel) {
      room.blind_up_reason = 'elimination';
      room.previous_blind_level = prevLevel;
      room.blind_up_hand_number = nextHandNumber;
    } else {
      room.blind_up_reason = null;
    }
    room.is_final_turbo = nextIsFinalTurbo;
    if (enteredFinalTurbo) {
      room.final_turbo_triggered_at = new Date().toISOString();
    }
  } else {
    const handsPerLevel = nextIsFinalTurbo ? FINAL_TURBO_HANDS_PER_LEVEL : HANDS_PER_BLIND_LEVEL;
    const curHandsInLevel =
      typeof room.hands_in_blind_level === 'number' && Number.isFinite(room.hands_in_blind_level)
        ? Math.max(0, Math.floor(room.hands_in_blind_level))
        : currentInfo.handInLevel;
    if (curHandsInLevel >= handsPerLevel) {
      const nextLevel = Math.min(BLIND_LEVELS.length, prevLevel + 1);
      room.blind_level = nextLevel;
      room.hands_in_blind_level = 1;
      if (nextLevel > prevLevel) {
        room.blind_up_reason = 'hands';
        room.previous_blind_level = prevLevel;
        room.blind_up_hand_number = nextHandNumber;
      } else {
        room.blind_up_reason = null;
      }
    } else {
      room.blind_level = prevLevel;
      room.hands_in_blind_level = curHandsInLevel + 1;
      room.blind_up_reason = null;
    }
    room.is_final_turbo = nextIsFinalTurbo;
  }

  return setupNewHand(room, players, nextDealer.seat_index, nextHandNumber, summaryText);
}
