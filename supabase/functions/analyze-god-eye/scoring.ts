import {
  type EvaluatedHand,
  compareHands,
  evaluateHand,
} from '../_shared/poker/index.ts';
import {
  type ActionTimelineEntry,
  type PlayerSnapshotEntry,
  normalizeTelemetryNickname,
} from '../_shared/matchHandLog.ts';
import type {
  GodEyeCategoryCode,
  GodEyeFactsJson,
  GodEyeHighlightFact,
  GodEyeKeyAction,
  GodEyePeelTarget,
  MatchHandLogDbRow,
  RoomPlayerStandingInput,
} from './types.ts';

const RANK_VAL: Record<string, number> = {
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
  '7': 7,
  '8': 8,
  '9': 9,
  T: 10,
  J: 11,
  Q: 12,
  K: 13,
  A: 14,
};

const SUIT_SYMBOL: Record<string, string> = {
  s: '♠',
  h: '♥',
  d: '♦',
  c: '♣',
};

/**
 * Converts internal 2-char card notation (`"As"`, `"Th"`) into readable display (`"A♠"`, `"10♥"`).
 */
export function formatCardDisplay(card: string): string {
  if (!card || card.length !== 2) return card;
  const r = card[0] === 'T' ? '10' : card[0];
  const s = SUIT_SYMBOL[card[1]] ?? card[1];
  return `${r}${s}`;
}

export function formatHoleCardsDisplay(cards: readonly string[]): string {
  if (!Array.isArray(cards) || cards.length === 0) return '비공개';
  return cards.map(formatCardDisplay).join(' ');
}

function parsePreflopStrength(cards: readonly string[]): {
  hi: number;
  lo: number;
  isPair: boolean;
  isSuited: boolean;
  isPremium: boolean;
  isStrong: boolean;
  isWeakBluffCandidate: boolean;
} {
  if (!Array.isArray(cards) || cards.length !== 2) {
    return { hi: 0, lo: 0, isPair: false, isSuited: false, isPremium: false, isStrong: false, isWeakBluffCandidate: false };
  }
  const r1 = RANK_VAL[cards[0]?.[0] ?? ''] ?? 0;
  const r2 = RANK_VAL[cards[1]?.[0] ?? ''] ?? 0;
  const hi = Math.max(r1, r2);
  const lo = Math.min(r1, r2);
  const isPair = hi === lo && hi >= 2;
  const isSuited = cards[0]?.[1] === cards[1]?.[1];

  const isPremium = (isPair && hi >= 12) || (hi === 14 && lo === 13); // QQ+, AK
  const isStrong = (isPair && hi >= 10) || (hi === 14 && lo >= 12); // TT+, AQ+
  const isWeakBluffCandidate =
    !isPair && (hi <= 10 || (hi <= 12 && lo <= 7 && !isSuited) || (hi === 7 && lo === 2));

  return { hi, lo, isPair, isSuited, isPremium, isStrong, isWeakBluffCandidate };
}

function safeEval(hole: readonly string[], board: readonly string[]): EvaluatedHand | null {
  if (!Array.isArray(hole) || hole.length !== 2) return null;
  if (!Array.isArray(board) || board.length < 3 || board.length > 5) return null;
  try {
    return evaluateHand([...hole, ...board]);
  } catch {
    return null;
  }
}

function isWeakShowdownOrPostflopHand(
  player: PlayerSnapshotEntry,
  board: readonly string[],
): boolean {
  if (board.length >= 3) {
    const rank = player.final_hand_rank;
    if (rank === null) {
      const ev = safeEval(player.hole_cards, board);
      if (!ev) return false;
      if (ev.rank === 0) return true;
      if (ev.rank === 1) {
        const boardRanks = board.map((c) => RANK_VAL[c[0]] ?? 0).sort((a, b) => b - a);
        const topBoard = boardRanks[0] ?? 14;
        const holeRanks = player.hole_cards.map((c) => RANK_VAL[c[0]] ?? 0);
        // Bottom/low pair that does not hit top board card and isn't an overpair
        return !holeRanks.includes(topBoard) && Math.min(...holeRanks) < topBoard;
      }
      return false;
    }
    if (rank === 0) return true;
    if (rank === 1) {
      const boardRanks = board.map((c) => RANK_VAL[c[0]] ?? 0).sort((a, b) => b - a);
      const topBoard = boardRanks[0] ?? 14;
      const holeRanks = player.hole_cards.map((c) => RANK_VAL[c[0]] ?? 0);
      return !holeRanks.includes(topBoard) && Math.max(...holeRanks) < topBoard;
    }
    return false;
  }

  return parsePreflopStrength(player.hole_cards).isWeakBluffCandidate;
}

function isStrongFoldedHand(
  player: PlayerSnapshotEntry,
  board: readonly string[],
): boolean {
  if (!player.folded_street || player.hole_cards.length !== 2) return false;
  if (player.folded_street === 'preflop' || board.length < 3) {
    return parsePreflopStrength(player.hole_cards).isStrong;
  }

  const evalBoard =
    player.folded_street === 'flop'
      ? board.slice(0, 3)
      : player.folded_street === 'turn'
        ? board.slice(0, 4)
        : board;

  const ev = safeEval(player.hole_cards, evalBoard);
  if (!ev) return false;
  if (ev.rank >= 2) return true; // Two Pair or better folded!

  // Top pair with good kicker or overpair folded postflop
  if (ev.rank === 1) {
    const pre = parsePreflopStrength(player.hole_cards);
    const topBoard = Math.max(...evalBoard.map((c) => RANK_VAL[c[0]] ?? 0));
    if (pre.isPair && pre.hi > topBoard) return true; // Folded overpair
    if ((pre.hi === topBoard && pre.lo >= 11) || (pre.lo === topBoard && pre.hi >= 13)) {
      return true; // Top pair + J+ kicker
    }
  }
  return false;
}

function detectRiverReversal(
  board: readonly string[],
  showdownPlayers: readonly PlayerSnapshotEntry[],
  winnerSeats: ReadonlySet<number>,
): boolean {
  if (board.length !== 5 || showdownPlayers.length < 2) return false;
  const turnBoard = board.slice(0, 4);

  let bestTurnHand: EvaluatedHand | null = null;
  let bestTurnSeats = new Set<number>();

  for (const p of showdownPlayers) {
    const turnEval = safeEval(p.hole_cards, turnBoard);
    if (!turnEval) continue;
    if (!bestTurnHand) {
      bestTurnHand = turnEval;
      bestTurnSeats = new Set([p.seat]);
    } else {
      const cmp = compareHands(turnEval, bestTurnHand);
      if (cmp > 0) {
        bestTurnHand = turnEval;
        bestTurnSeats = new Set([p.seat]);
      } else if (cmp === 0) {
        bestTurnSeats.add(p.seat);
      }
    }
  }

  if (!bestTurnHand || bestTurnSeats.size === 0) return false;
  // River reversal: none of the eventual river winners were leading on the turn!
  for (const ws of winnerSeats) {
    if (bestTurnSeats.has(ws)) return false;
  }
  return true;
}

function pickKeyActions(
  timeline: readonly ActionTimelineEntry[],
  nickBySeat: ReadonlyMap<number, string>,
): GodEyeKeyAction[] {
  if (!Array.isArray(timeline) || timeline.length === 0) return [];

  // Prioritize impactful actions (all-ins, bets, raises, river/turn calls & late folds)
  const important = timeline.filter((a) => {
    if (a.is_all_in || a.action === 'all_in') return true;
    if (a.action === 'bet' || a.action === 'raise') return true;
    if (a.street === 'turn' || a.street === 'river') {
      return a.action === 'call' || a.action === 'fold';
    }
    if (a.street === 'flop' && a.action === 'call' && a.pot_ratio_pct >= 40) return true;
    return false;
  });

  const source = important.length > 0 ? important : timeline;
  const sliced = source.slice(-6);

  return sliced.map((a) => ({
    street: a.street,
    seat: a.seat,
    nickname: nickBySeat.get(a.seat) ?? `좌석 ${a.seat + 1}`,
    action: a.action,
    amount: Math.max(0, Number(a.amount) || 0),
    pot_ratio_pct: Math.max(0, Number(a.pot_ratio_pct) || 0),
    is_all_in: Boolean(a.is_all_in || a.action === 'all_in'),
  }));
}

interface ScoredCandidate {
  handNo: number;
  category: GodEyeCategoryCode;
  baseScore: number;
  potInBb: number;
  hasIceHeartSnipe: boolean;
  allInSeatCount: number;
  bustedCount: number;
  isFullHouseOrBetter: boolean;
  isMajorCooler: boolean;
  factWithoutId: Omit<GodEyeHighlightFact, 'highlight_id' | 'is_bonus'>;
}

/**
 * Super-Special 4th Bonus Highlight criteria (Step 4-4):
 * Included ONLY if the 4th candidate satisfies at least one extraordinary condition:
 *   1) `ice_heart_snipe_seats` non-empty (Ice Heart snipe)
 *   2) 3+ players all-in OR 2+ simultaneous eliminations
 *   3) Showdown with Full House+ (`rank >= 6`) OR major cooler (Trips+ vs Trips+,
 *      Two Pair+ river reversal, or big-pot Two Pair+ cooler)
 *   4) Drama score >= 85% of the 3rd highlight's score AND exceeds the high-score cutoff (>= 100)
 */
export const BONUS_HIGH_SCORE_CUTOFF = 100;
export const BONUS_RELATIVE_SCORE_RATIO = 0.85;

function qualifiesForBonusHighlight(
  fourthCandidate: ScoredCandidate,
  thirdHighlight: ScoredCandidate,
): boolean {
  if (fourthCandidate.hasIceHeartSnipe) return true;
  if (fourthCandidate.allInSeatCount >= 3 || fourthCandidate.bustedCount >= 2) return true;
  if (fourthCandidate.isFullHouseOrBetter || fourthCandidate.isMajorCooler) return true;
  if (
    fourthCandidate.baseScore >= BONUS_HIGH_SCORE_CUTOFF &&
    fourthCandidate.baseScore >= thirdHighlight.baseScore * BONUS_RELATIVE_SCORE_RATIO
  ) {
    return true;
  }
  return false;
}

function scoreSingleHand(row: MatchHandLogDbRow): ScoredCandidate | null {
  const players = Array.isArray(row.players_snapshot) ? row.players_snapshot : [];
  if (players.length < 2) return null;

  const actions = Array.isArray(row.actions_timeline) ? row.actions_timeline : [];
  const board = Array.isArray(row.board_cards) ? row.board_cards : [];
  const winners = Array.isArray(row.winners) ? row.winners : [];
  const snipeSeats = Array.isArray(row.ice_heart_snipe_seats) ? row.ice_heart_snipe_seats : [];

  const potSize = Math.max(0, Number(row.pot_size) || 0);
  const bigBlind = Math.max(10, Number(row.big_blind) || 10);
  const potInBb = Math.round((potSize / bigBlind) * 10) / 10;

  const nickBySeat = new Map<number, string>(
    players.map((p) => [p.seat, normalizeTelemetryNickname(p.nickname)]),
  );
  const winnerSeatSet = new Set<number>(winners.map((w) => w.seat));
  const winnerPlayers = players.filter((p) => p.is_winner || winnerSeatSet.has(p.seat));
  const primaryWinner =
    winnerPlayers.sort((a, b) => b.chip_delta - a.chip_delta || a.seat - b.seat)[0] ??
    [...players].sort((a, b) => b.chip_delta - a.chip_delta)[0];

  if (!primaryWinner) return null;

  const allInActions = actions.filter((a) => a.is_all_in || a.action === 'all_in');
  const allInSeats = new Set<number>(allInActions.map((a) => a.seat));
  const maxPressureRatio = actions.reduce(
    (max, a) =>
      a.action === 'bet' || a.action === 'raise' || a.action === 'all_in'
        ? Math.max(max, Number(a.pot_ratio_pct) || 0)
        : max,
    0,
  );
  const bustedPlayers = players.filter((p) => p.starting_chips > 0 && p.ending_chips === 0);
  const showdownPlayers = row.is_showdown
    ? players.filter((p) => p.folded_street === null)
    : [];

  // Identify primary villain (runner-up / biggest loser / latest strong folder)
  const nonWinners = players.filter((p) => p.seat !== primaryWinner.seat);
  const strongFolders = nonWinners.filter((p) => isStrongFoldedHand(p, board));

  const postflopFoldedVillains = nonWinners
    .filter((p) => p.folded_street !== null && p.folded_street !== 'preflop')
    .sort((a, b) => a.chip_delta - b.chip_delta || (b.final_hand_rank ?? -1) - (a.final_hand_rank ?? -1));

  let primaryVillain: PlayerSnapshotEntry | null = null;
  if (row.is_showdown) {
    const showdownLosers = showdownPlayers
      .filter((p) => p.seat !== primaryWinner.seat)
      .sort((a, b) => (b.final_hand_rank ?? -1) - (a.final_hand_rank ?? -1) || a.chip_delta - b.chip_delta);
    primaryVillain = showdownLosers[0] ?? nonWinners.sort((a, b) => a.chip_delta - b.chip_delta)[0] ?? null;
  } else {
    // Non-showdown: prefer strong folder or latest postflop folder or biggest chip loser
    primaryVillain =
      strongFolders.sort((a, b) => (b.final_hand_rank ?? -1) - (a.final_hand_rank ?? -1) || a.chip_delta - b.chip_delta)[0] ??
      postflopFoldedVillains[0] ??
      nonWinners.sort((a, b) => a.chip_delta - b.chip_delta)[0] ??
      null;
  }

  // Evaluate category signals
  const hasBigPressure = maxPressureRatio >= 60 || allInActions.length > 0 || potInBb >= 8;
  const winnerWeakHand = isWeakShowdownOrPostflopHand(primaryWinner, board);
  const isBluffShock = !row.is_showdown && hasBigPressure && winnerWeakHand;

  let villainHadStrongerHand = false;
  if (!row.is_showdown && primaryVillain && primaryVillain.hole_cards.length === 2 && primaryWinner.hole_cards.length === 2) {
    if (board.length >= 3) {
      const wEval = safeEval(primaryWinner.hole_cards, board);
      const vEval = safeEval(primaryVillain.hole_cards, board);
      if (wEval && vEval && compareHands(vEval, wEval) > 0) {
        villainHadStrongerHand = true;
      }
    } else {
      const wp = parsePreflopStrength(primaryWinner.hole_cards);
      const vp = parsePreflopStrength(primaryVillain.hole_cards);
      if ((vp.isPair && !wp.isPair) || (vp.isStrong && wp.isWeakBluffCandidate)) {
        villainHadStrongerHand = true;
      }
    }
  }

  const isHeroFold =
    strongFolders.length > 0 &&
    (maxPressureRatio >= 50 || allInActions.length > 0 || potInBb >= 6);

  const isIceHeartSnipe = snipeSeats.length > 0;
  const isAllInClash = allInActions.length > 0 || bustedPlayers.length > 0;

  const isRiverReversal = row.is_showdown && detectRiverReversal(board, showdownPlayers, winnerSeatSet);
  const maxLoserRank = showdownPlayers
    .filter((p) => !winnerSeatSet.has(p.seat))
    .reduce((max, p) => Math.max(max, p.final_hand_rank ?? -1), -1);
  const maxWinnerRank = showdownPlayers
    .filter((p) => winnerSeatSet.has(p.seat))
    .reduce((max, p) => Math.max(max, p.final_hand_rank ?? -1), -1);
  const isCooler = row.is_showdown && maxLoserRank >= 2 && maxWinnerRank >= 2;
  const isCoolerOrReversal = isRiverReversal || isCooler;
  const isFullHouseOrBetter = row.is_showdown && maxWinnerRank >= 6;
  const isMajorCooler =
    row.is_showdown &&
    ((maxLoserRank >= 3 && maxWinnerRank >= 3) ||
      (isRiverReversal && maxLoserRank >= 2 && maxWinnerRank >= 2) ||
      (maxLoserRank >= 2 && potInBb >= 25));

  // Score each category candidate cleanly and pick the highest-signal primary category
  const potBase = Math.min(42, potInBb * 1.35);
  const humanBoost = row.has_human_participation ? 26 : 0;
  const featuredHumanBoost =
    !primaryWinner.is_bot || (primaryVillain !== null && !primaryVillain.is_bot) ? 6 : 0;

  const categoryScores: Array<{ code: GodEyeCategoryCode; score: number }> = [
    { code: 'BIG_POT', score: potBase + (row.is_showdown ? 8 : 2) },
  ];

  if (isBluffShock) {
    categoryScores.push({
      code: 'BLUFF_SHOCK',
      score:
        potBase +
        48 +
        (villainHadStrongerHand ? 14 : 0) +
        (maxPressureRatio >= 80 ? 8 : 0) +
        (board.length >= 4 ? 8 : 0),
    });
  }

  if (isHeroFold) {
    categoryScores.push({
      code: 'HERO_FOLD',
      score:
        potBase +
        46 +
        (villainHadStrongerHand ? 10 : 0) +
        (board.length === 5 ? 10 : 0),
    });
  }

  if (isIceHeartSnipe) {
    categoryScores.push({
      code: 'ICE_HEART_SNIPE',
      score: potBase + 46 + (row.is_showdown ? 6 : 4),
    });
  }

  if (isAllInClash) {
    categoryScores.push({
      code: 'ALLIN_CLASH',
      score:
        potBase +
        24 +
        (allInSeats.size >= 2 ? 12 : 0) +
        (allInSeats.size >= 3 ? 12 : 0) +
        (bustedPlayers.length > 0 ? 16 : 0),
    });
  }

  if (isCoolerOrReversal) {
    categoryScores.push({
      code: 'COOLER_REVERSAL',
      score:
        potBase +
        (isRiverReversal ? 44 : 0) +
        (isCooler ? (maxLoserRank >= 3 ? 42 : 30) : 0) +
        (maxWinnerRank >= 6 ? 12 : 0),
    });
  }

  categoryScores.sort((a, b) => b.score - a.score);
  const topCat = categoryScores[0];
  const dramaScore = Math.round((topCat.score + humanBoost + featuredHumanBoost) * 10) / 10;

  // Choose hero: for ICE_HEART_SNIPE prefer sniper; for HERO_FOLD prefer winner or hero-folder clearly
  let heroPlayer = primaryWinner;
  let villainPlayer = primaryVillain;
  if (topCat.code === 'ICE_HEART_SNIPE') {
    const sniper = players.find((p) => snipeSeats.includes(p.seat));
    if (sniper) {
      heroPlayer = sniper;
      if (villainPlayer?.seat === sniper.seat) {
        villainPlayer = nonWinners.find((p) => p.seat !== sniper.seat) ?? null;
      }
    }
  } else if (topCat.code === 'HERO_FOLD' && strongFolders.length > 0) {
    villainPlayer =
      strongFolders.sort(
        (a, b) => (b.final_hand_rank ?? -1) - (a.final_hand_rank ?? -1) || a.chip_delta - b.chip_delta,
      )[0] ?? villainPlayer;
  }

  // Build `peel_targets` with exact `was_hidden_in_game` tagging for Step 4-3 card peel UI
  const peelTargets: GodEyePeelTarget[] = [];
  const addedPeelSeats = new Set<number>();

  const pushPeelTarget = (p: PlayerSnapshotEntry | null, roleLabel: string) => {
    if (!p || addedPeelSeats.has(p.seat) || p.hole_cards.length !== 2) return;
    addedPeelSeats.add(p.seat);
    // In non-showdown hands, ALL cards stayed hidden. In showdown, folded players stayed hidden.
    const wasHiddenInGame = !row.is_showdown || p.folded_street !== null;
    peelTargets.push({
      seat: p.seat,
      nickname: normalizeTelemetryNickname(p.nickname),
      hole_cards: [...p.hole_cards],
      final_hand_name: p.final_hand_name,
      was_hidden_in_game: wasHiddenInGame,
      role_label: roleLabel,
    });
  };

  if (topCat.code === 'BLUFF_SHOCK') {
    pushPeelTarget(heroPlayer, '베팅으로 팟을 뺏은 승자');
    pushPeelTarget(villainPlayer, '압박에 접은 상대');
  } else if (topCat.code === 'HERO_FOLD') {
    pushPeelTarget(villainPlayer, '좋은 패를 내려놓은 플레이어');
    pushPeelTarget(heroPlayer, '상대를 눌러낸 승자');
  } else if (topCat.code === 'ICE_HEART_SNIPE') {
    pushPeelTarget(heroPlayer, '얼음심장 저격수');
    pushPeelTarget(villainPlayer, '저격 당한 상대');
  } else {
    pushPeelTarget(heroPlayer, '승자');
    pushPeelTarget(villainPlayer, row.is_showdown ? '맞대결 상대' : '폴드한 상대');
  }

  // Include a 3rd peel target if multiway showdown or busted 3rd seat had cards
  if (peelTargets.length < 3) {
    const extra = (row.is_showdown ? showdownPlayers : bustedPlayers).find(
      (p) => !addedPeelSeats.has(p.seat) && p.hole_cards.length === 2,
    );
    if (extra) {
      pushPeelTarget(extra, row.is_showdown ? '함께 쇼다운한 상대' : '탈락한 상대');
    }
  }

  const keyActions = pickKeyActions(actions, nickBySeat);

  return {
    handNo: row.hand_no,
    category: topCat.code,
    baseScore: dramaScore,
    potInBb,
    hasIceHeartSnipe: isIceHeartSnipe,
    allInSeatCount: allInSeats.size,
    bustedCount: bustedPlayers.length,
    isFullHouseOrBetter,
    isMajorCooler,
    factWithoutId: {
      hand_no: row.hand_no,
      category_code: topCat.code,
      drama_score: dramaScore,
      pot_size: potSize,
      big_blind: bigBlind,
      pot_in_bb: potInBb,
      is_showdown: Boolean(row.is_showdown),
      board_cards: [...board],
      hero: {
        seat: heroPlayer.seat,
        nickname: normalizeTelemetryNickname(heroPlayer.nickname),
        is_bot: Boolean(heroPlayer.is_bot),
        table_pos: heroPlayer.table_pos,
        hole_cards: [...heroPlayer.hole_cards],
        final_hand_name: heroPlayer.final_hand_name,
        chip_delta: heroPlayer.chip_delta,
      },
      villain: villainPlayer
        ? {
            seat: villainPlayer.seat,
            nickname: normalizeTelemetryNickname(villainPlayer.nickname),
            is_bot: Boolean(villainPlayer.is_bot),
            table_pos: villainPlayer.table_pos,
            hole_cards: [...villainPlayer.hole_cards],
            final_hand_name: villainPlayer.final_hand_name,
            folded_street: villainPlayer.folded_street,
          }
        : null,
      peel_targets: peelTargets,
      key_actions: keyActions,
      winners: winners.map((w) => ({
        seat: w.seat,
        nickname: normalizeTelemetryNickname(w.nickname),
      })),
      ice_heart_snipe_seats: [...snipeSeats],
    },
  };
}

export interface BuildGodEyeFactsInput {
  roomId: string;
  matchType: 'ranked' | 'friendly';
  handLogs: readonly MatchHandLogDbRow[];
  players: readonly RoomPlayerStandingInput[];
}

/**
 * Pure deterministic highlight scoring engine (Step 4-2).
 * Filters out BB walks, scores every valid hand, selects top 3~4 highlights with
 * category diversity balancing, and returns the exact `facts_json` payload.
 */
export function buildGodEyeFactsJson(input: BuildGodEyeFactsInput): GodEyeFactsJson {
  const { roomId, matchType, handLogs, players } = input;

  const validLogs = handLogs.filter((row) => !row.is_bb_walk);
  if (validLogs.length < 3) {
    throw new Error('INSUFFICIENT_HANDS');
  }

  const scored: ScoredCandidate[] = [];
  let biggestPotHandNo: number | null = null;
  let biggestPotSize = -1;

  for (const row of validLogs) {
    const pSize = Math.max(0, Number(row.pot_size) || 0);
    if (pSize > biggestPotSize) {
      biggestPotSize = pSize;
      biggestPotHandNo = row.hand_no;
    }

    const candidate = scoreSingleHand(row);
    if (candidate) {
      scored.push(candidate);
    }
  }

  if (scored.length < 3) {
    throw new Error('INSUFFICIENT_HANDS');
  }

  // Step 4-4: Base 3 (`is_bonus: false`) + Super-Special Bonus 1 (`is_bonus: true`, max 4)
  // Greedy diversity selection: penalize repeated category codes gently so diverse highlights surface
  const remaining = [...scored];
  const selected: Array<{ candidate: ScoredCandidate; isBonus: boolean }> = [];
  const categoryCount = new Map<GodEyeCategoryCode, number>();

  const sortRemaining = () => {
    remaining.sort((a, b) => {
      const penA = (categoryCount.get(a.category) ?? 0) * 14;
      const penB = (categoryCount.get(b.category) ?? 0) * 14;
      const effA = a.baseScore - penA;
      const effB = b.baseScore - penB;
      if (effB !== effA) return effB - effA;
      if (b.potInBb !== a.potInBb) return b.potInBb - a.potInBb;
      return b.handNo - a.handNo;
    });
  };

  while (selected.length < 3 && remaining.length > 0) {
    sortRemaining();
    const picked = remaining.shift()!;
    selected.push({ candidate: picked, isBonus: false });
    categoryCount.set(picked.category, (categoryCount.get(picked.category) ?? 0) + 1);
  }

  // Evaluate 4th candidate strictly against Super-Special Bonus criteria
  if (selected.length === 3 && remaining.length > 0) {
    sortRemaining();
    const fourthCandidate = remaining[0];
    const thirdSelected = selected[2].candidate;
    if (qualifiesForBonusHighlight(fourthCandidate, thirdSelected)) {
      selected.push({ candidate: fourthCandidate, isBonus: true });
    }
  }

  const highlights: GodEyeHighlightFact[] = selected.map((item, idx) => ({
    highlight_id: `h${idx + 1}`,
    is_bonus: item.isBonus,
    ...item.candidate.factWithoutId,
  }));

  const sortedStandings = [...players]
    .sort((a, b) => {
      const ra = a.finish_rank ?? 999;
      const rb = b.finish_rank ?? 999;
      if (ra !== rb) return ra - rb;
      return a.seat_index - b.seat_index;
    })
    .map((p) => ({
      seat: p.seat_index,
      nickname: normalizeTelemetryNickname(p.nickname),
      is_bot: Boolean(p.is_bot),
      final_rank: p.finish_rank,
      lp_delta: matchType === 'ranked' ? p.lp_delta : null,
    }));

  return {
    match_summary: {
      room_id: roomId,
      match_type: matchType,
      total_hands: handLogs.length,
      valid_hands: validLogs.length,
      biggest_pot_hand_no: biggestPotHandNo,
      players: sortedStandings,
    },
    highlights,
  };
}
