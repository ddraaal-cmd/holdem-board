import type { HandSettlementRecord, Player, SettlementType } from '../types/game';
import { evaluateHand } from './poker';

export type ShowdownStage = 'idle' | 'runout' | 'revealing' | 'suspense' | 'settled';

export type ShowdownRevealMode = 'fold_win' | 'pre_revealed' | 'heads_up' | 'multiway';

/** Pre-flip visual settle pause after final call/check before opening first hidden hand */
export const SHOWDOWN_INITIAL_DELAY_MS = 400;

/** Sequential reveal cadence per face-down opponent seat in 3+ multiway showdowns */
export const MULTIWAY_REVEAL_INTERVAL_MS = 1000;

/** Highlight duration on the seat whose cards just flipped open during multiway reveal */
export const REVEAL_FOCUS_DURATION_MS = 900;

/** Unified suspense pause after all showdown cards are open before declaring winner(s) */
export const SHOWDOWN_SUSPENSE_MS = 1200;
export const HEADS_UP_SUSPENSE_MS = SHOWDOWN_SUSPENSE_MS;
export const MULTIWAY_SUSPENSE_MS = SHOWDOWN_SUSPENSE_MS;

/** Post-settled automatic next-hand countdown durations (applied identically to Ranked & Friendly) */
export const FOLD_WIN_AUTO_NEXT_MS = 5000;
export const SHOWDOWN_AUTO_NEXT_MS = 8000;

/** Extra safety buffer beyond animation + post-settled countdown before treating a settlement as stale */
export const SHOWDOWN_STALE_SAFETY_MARGIN_MS = 4000;

/** Non-host failover grace period after local countdown ends (exceeds max 1.0s single-seat diff + jitter) */
export const NON_HOST_AUTO_NEXT_FAILOVER_MS = 2500;

export interface ShowdownRevealPlan {
  mode: ShowdownRevealMode;
  /** All surviving showdown contenders (`players.id`) in official Hold'em reveal order */
  allContenderIds: string[];
  /** Contenders whose hole cards are already face-up (my seat + pre-revealed all-in seats) */
  alreadyVisibleIds: string[];
  /** Only face-down opponent seats needing flip animation, card-flip SFX, and sequential timing */
  revealQueueIds: string[];
  /** Backward-compatible alias of `allContenderIds` */
  revealOrderIds: string[];
  /** Initial pause before opening first hidden opponent seat (`400ms` for heads-up & multiway, `0` otherwise) */
  initialDelayMs: number;
  /** Sequential reveal interval per face-down seat (`1000ms` for multiway, `0` otherwise) */
  revealIntervalMs: number;
  /** Unified suspense pause before winner highlight (`1200ms` for all showdowns, `0` for fold-win) */
  suspenseMs: number;
  /** Post-settled auto-next-hand countdown duration (`5000ms` fold-win, `8000ms` showdown) */
  autoNextDelayMs: number;
  /** Total estimated visual choreography time before entering `settled` */
  estimatedRevealDurationMs: number;
  /** Dynamic stale-reconnect threshold (`estimatedRevealDurationMs + autoNextDelayMs + 4000ms`) */
  staleSkipThresholdMs: number;
}

export interface ShowdownHighlightState {
  isActive: boolean;
  winnerIds: Set<string>;
  /** Community board cards used in any winner's best 5-card hand */
  boardBestFive: Set<string>;
  /** Per-winner exact 5-card hand sets keyed by both playerId and userId */
  bestFiveByPlayerId: Map<string, Set<string>>;
}

export interface ShowdownSummaryLine {
  headline: string;
  isSplitPot: boolean;
  uncalledText: string | null;
}

/**
 * Returns the post-settled automatic next-hand delay in milliseconds:
 * - Fold win: 5,000ms (5s)
 * - Showdown: 8,000ms (8s, identical across Ranked & Friendly)
 */
export function getAutoNextHandDelayMs(settlementType: SettlementType): number {
  return settlementType === 'fold_win' ? FOLD_WIN_AUTO_NEXT_MS : SHOWDOWN_AUTO_NEXT_MS;
}

/**
 * Computes official Texas Hold'em showdown reveal order (no muck — all survivors reveal):
 * - If there was a bet/raise on the river (`riverLastAggressorSeat !== null` and that player
 *   is among the showdown contenders): starts with the last river aggressor, then clockwise.
 * - If the river was checked around (`riverLastAggressorSeat === null`, or fallback):
 *   starts with the first surviving contender clockwise strictly to the left of `dealerSeat`,
 *   ending with `dealerSeat` last.
 */
export function computeShowdownRevealOrder(
  contenders: readonly Pick<Player, 'id' | 'seat_index'>[],
  dealerSeat: number,
  riverLastAggressorSeat: number | null,
): string[] {
  if (contenders.length === 0) return [];

  const sorted = [...contenders].sort((a, b) => a.seat_index - b.seat_index);

  if (riverLastAggressorSeat !== null) {
    const aggressorIdx = sorted.findIndex((p) => p.seat_index === riverLastAggressorSeat);
    if (aggressorIdx >= 0) {
      return [...sorted.slice(aggressorIdx), ...sorted.slice(0, aggressorIdx)].map((p) => p.id);
    }
  }

  // Checked around on river: start strictly clockwise after dealerSeat
  const afterDealer = sorted.filter((p) => p.seat_index > dealerSeat);
  const upToDealer = sorted.filter((p) => p.seat_index <= dealerSeat);
  return [...afterDealer, ...upToDealer].map((p) => p.id);
}

/**
 * Produces the deterministic client-side showdown reveal & suspense plan (Option A pacing):
 * - Fold win: immediate settled (0ms) -> 5s countdown
 * - Pre-river all-in (all cards open before river): skip reveal -> 1.2s suspense -> 8s countdown
 * - 2-way heads-up: 0.4s initial pause -> simultaneous open -> 1.2s suspense -> 8s countdown
 * - 3+ multiway: 0.4s initial pause -> 1.0s per face-down opponent seat (with 0.9s focus glow)
 *   -> 1.2s suspense -> 8s countdown
 * - Branching (`heads_up` vs `multiway`) strictly uses TOTAL showdown survivors (`allContenderIds.length`).
 * - My own seat and pre-revealed all-in seats are excluded from `revealQueueIds` (no flip SFX / wait).
 * - `staleSkipThresholdMs` dynamically equals `estimatedRevealDurationMs + autoNextDelayMs + 4000ms`
 *   (18.6s for 6-way contender / 19.6s for 6-way spectator).
 */
export function buildShowdownRevealPlan(params: {
  settlement: HandSettlementRecord;
  players: readonly Pick<Player, 'id' | 'user_id' | 'seat_index' | 'is_eliminated' | 'is_folded'>[];
  dealerSeat: number;
  riverLastAggressorSeat: number | null;
  wasPreRiverAllInReveal: boolean;
  myPlayerId?: string | null;
  preRevealedPlayerIds?: ReadonlySet<string>;
}): ShowdownRevealPlan {
  const {
    settlement,
    players,
    dealerSeat,
    riverLastAggressorSeat,
    wasPreRiverAllInReveal,
    myPlayerId = null,
    preRevealedPlayerIds,
  } = params;

  const autoNextDelayMs = getAutoNextHandDelayMs(settlement.settlement_type);

  if (settlement.settlement_type === 'fold_win') {
    return {
      mode: 'fold_win',
      allContenderIds: [],
      alreadyVisibleIds: [],
      revealQueueIds: [],
      revealOrderIds: [],
      initialDelayMs: 0,
      revealIntervalMs: 0,
      suspenseMs: 0,
      autoNextDelayMs,
      estimatedRevealDurationMs: 0,
      staleSkipThresholdMs: autoNextDelayMs + SHOWDOWN_STALE_SAFETY_MARGIN_MS,
    };
  }

  // Resolve surviving showdown contenders from authoritative settlement list (mapped to players.id)
  const matchedContenders: Pick<Player, 'id' | 'seat_index'>[] = [];
  const seenIds = new Set<string>();

  for (const c of settlement.result_json.contenders) {
    const match = players.find(
      (p) =>
        (c.playerId && p.id === c.playerId) ||
        p.id === c.userId ||
        (p.user_id !== null && p.user_id === c.userId),
    );
    if (match && !seenIds.has(match.id)) {
      seenIds.add(match.id);
      matchedContenders.push(match);
    }
  }

  // Fallback if players array differs
  if (matchedContenders.length === 0) {
    for (const p of players) {
      if (!p.is_eliminated && !p.is_folded && !seenIds.has(p.id)) {
        seenIds.add(p.id);
        matchedContenders.push(p);
      }
    }
  }

  const allContenderIds = computeShowdownRevealOrder(
    matchedContenders,
    dealerSeat,
    riverLastAggressorSeat,
  );
  // 2-way simultaneous vs 3+ multiway sequential branching ALWAYS uses total showdown survivors
  const isMultiway = allContenderIds.length >= 3;
  const suspenseMs = SHOWDOWN_SUSPENSE_MS;

  const alreadyVisibleIds: string[] = [];
  const revealQueueIds: string[] = [];

  for (const id of allContenderIds) {
    const isAlreadyOpen =
      wasPreRiverAllInReveal ||
      (myPlayerId !== null && id === myPlayerId) ||
      Boolean(preRevealedPlayerIds?.has(id));
    if (isAlreadyOpen) {
      alreadyVisibleIds.push(id);
    } else {
      revealQueueIds.push(id);
    }
  }

  if (revealQueueIds.length === 0) {
    const estimatedRevealDurationMs = suspenseMs;
    return {
      mode: 'pre_revealed',
      allContenderIds,
      alreadyVisibleIds,
      revealQueueIds: [],
      revealOrderIds: allContenderIds,
      initialDelayMs: 0,
      revealIntervalMs: 0,
      suspenseMs,
      autoNextDelayMs,
      estimatedRevealDurationMs,
      staleSkipThresholdMs:
        estimatedRevealDurationMs + autoNextDelayMs + SHOWDOWN_STALE_SAFETY_MARGIN_MS,
    };
  }

  const initialDelayMs = SHOWDOWN_INITIAL_DELAY_MS;

  if (!isMultiway) {
    const estimatedRevealDurationMs = initialDelayMs + suspenseMs;
    return {
      mode: 'heads_up',
      allContenderIds,
      alreadyVisibleIds,
      revealQueueIds,
      revealOrderIds: allContenderIds,
      initialDelayMs,
      revealIntervalMs: 0,
      suspenseMs,
      autoNextDelayMs,
      estimatedRevealDurationMs,
      staleSkipThresholdMs:
        estimatedRevealDurationMs + autoNextDelayMs + SHOWDOWN_STALE_SAFETY_MARGIN_MS,
    };
  }

  const revealIntervalMs = MULTIWAY_REVEAL_INTERVAL_MS;
  // Each queued face-down opponent receives its full 1.0s reveal & focus beat before suspense begins
  const estimatedRevealDurationMs =
    initialDelayMs + revealQueueIds.length * revealIntervalMs + suspenseMs;

  return {
    mode: 'multiway',
    allContenderIds,
    alreadyVisibleIds,
    revealQueueIds,
    revealOrderIds: allContenderIds,
    initialDelayMs,
    revealIntervalMs,
    suspenseMs,
    autoNextDelayMs,
    estimatedRevealDurationMs,
    staleSkipThresholdMs:
      estimatedRevealDurationMs + autoNextDelayMs + SHOWDOWN_STALE_SAFETY_MARGIN_MS,
  };
}

/**
 * Formats verbose Korean hand names from `evaluateHand` / server settlement into compact
 * poker table badges and single-line summaries:
 * - "투페어 (A, K)" -> "A·K 투페어"
 * - "원페어 (K)" -> "K 원페어"
 * - "하이카드 (A)" -> "A 하이"
 * - "풀하우스 (K, 7)" -> "K·7 풀하우스"
 * - "스트레이트 (10 하이)" -> "10 스트레이트"
 * - "플러시 (A 하이)" -> "A 플러시"
 * - "트리플 (Q)" -> "Q 트리플"
 * - "포카드 (J)" -> "J 포카드"
 * - "스트레이트 플러시 (9 하이)" -> "9 스트레이트 플러시"
 * - "로얄 스트레이트 플러시" -> "로얄 플러시"
 */
export function formatCompactHandName(rawName: string | null | undefined): string {
  if (!rawName) return '';
  const trimmed = rawName.trim();
  if (!trimmed) return '';

  if (trimmed === '로얄 스트레이트 플러시') {
    return '로얄 플러시';
  }

  const pairMatch = trimmed.match(/^(.+?)\s*\(([^)]+)\)$/);
  if (!pairMatch) {
    return trimmed;
  }

  const category = pairMatch[1].trim();
  const detail = pairMatch[2].trim();

  if (category === '하이카드') {
    return `${detail} 하이`;
  }

  if (category === '원페어' || category === '트리플' || category === '포카드') {
    return `${detail} ${category}`;
  }

  if (category === '투페어' || category === '풀하우스') {
    const ranks = detail
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .join('·');
    return ranks ? `${ranks} ${category}` : category;
  }

  if (
    category === '스트레이트' ||
    category === '플러시' ||
    category === '스트레이트 플러시'
  ) {
    const high = detail.replace(/\s*하이$/, '').trim();
    return high ? `${high} ${category}` : category;
  }

  return trimmed;
}

/**
 * Computes best-5 winning card highlights ONLY when `stage === 'settled'`.
 * Supports single winners and split pots accurately:
 * - `boardBestFive`: union of winning 5-card combos so board cards used by any winner glow & lift
 * - `bestFiveByPlayerId`: per-winner exact 5-card set so only that winner's participating hole card(s) lift
 *   and unused cards dim cleanly to `opacity-40`.
 * Falls back to `evaluateHand([...contender.cards, ...communityCards]).bestFive` if `bestFive` is absent.
 */
export function buildShowdownHighlightState(
  settlement: HandSettlementRecord | null,
  selectedPotIndex: number,
  communityCards: readonly string[],
  stage: ShowdownStage,
): ShowdownHighlightState {
  const empty: ShowdownHighlightState = {
    isActive: false,
    winnerIds: new Set<string>(),
    boardBestFive: new Set<string>(),
    bestFiveByPlayerId: new Map<string, Set<string>>(),
  };

  if (
    stage !== 'settled' ||
    !settlement ||
    settlement.settlement_type !== 'showdown' ||
    settlement.result_json.potResults.length === 0
  ) {
    return empty;
  }

  const result = settlement.result_json;
  const pot = result.potResults[selectedPotIndex] ?? result.potResults[0];
  if (!pot || pot.winnerUserIds.length === 0) {
    return empty;
  }

  const winnerIds = new Set<string>(pot.winnerUserIds);
  const boardBestFive = new Set<string>();
  const bestFiveByPlayerId = new Map<string, Set<string>>();
  const boardCards =
    result.communityCards && result.communityCards.length >= 5
      ? result.communityCards
      : communityCards;

  for (const c of result.contenders) {
    const contenderKey = c.playerId ?? c.userId;
    const isWinner = winnerIds.has(contenderKey) || winnerIds.has(c.userId);
    if (!isWinner) continue;

    let bestFive = Array.isArray(c.bestFive) && c.bestFive.length === 5 ? c.bestFive : [];
    if (bestFive.length !== 5 && c.cards.length === 2 && boardCards.length >= 3) {
      try {
        bestFive = evaluateHand([...c.cards, ...boardCards]).bestFive;
      } catch {
        bestFive = [];
      }
    }

    if (bestFive.length > 0) {
      const winnerSet = new Set<string>(bestFive);
      if (c.playerId) bestFiveByPlayerId.set(c.playerId, winnerSet);
      bestFiveByPlayerId.set(c.userId, winnerSet);
      for (const code of bestFive) {
        boardBestFive.add(code);
      }
    }
  }

  return {
    isActive: boardBestFive.size > 0,
    winnerIds,
    boardBestFive,
    bestFiveByPlayerId,
  };
}

/**
 * Formats a compact, single-line winner summary for the bottom action bar:
 * - Single showdown winner: `닉네임 · A·K 투페어 (+1,200)`
 * - Split pot (equal shares): `스플릿 · 철수, 영희 · A 원페어 (+600)`
 * - Split pot (odd chip): `스플릿 · 철수 (+601), 영희 (+600) · A 원페어`
 * - Fold win: `닉네임 · 전원 폴드 승리 (+340)`
 */
export function formatShowdownResultSummary(
  settlement: HandSettlementRecord,
  players: readonly Pick<Player, 'id' | 'user_id' | 'nickname'>[],
  selectedPotIndex: number,
): ShowdownSummaryLine {
  const data = settlement.result_json;
  const nickById = new Map<string, string>();
  for (const p of players) {
    nickById.set(p.id, p.nickname);
    if (p.user_id) nickById.set(p.user_id, p.nickname);
  }
  for (const c of data.contenders) {
    if (c.playerId) nickById.set(c.playerId, c.nickname);
    nickById.set(c.userId, c.nickname);
  }

  const uncalledEntries = Object.entries(data.uncalledRefunds ?? {}).filter(([, amt]) => amt > 0);
  const uncalledText =
    uncalledEntries.length > 0
      ? uncalledEntries
          .map(([uid, amt]) => `${nickById.get(uid) ?? '플레이어'} 반환 +${amt.toLocaleString()}`)
          .join(', ')
      : null;

  const activePot = data.potResults[selectedPotIndex] ?? data.potResults[0] ?? null;
  if (!activePot || activePot.winnerUserIds.length === 0) {
    return {
      headline: data.summaryText || '정산 완료',
      isSplitPot: false,
      uncalledText,
    };
  }

  const winners = activePot.winnerUserIds.map((uid) => ({
    uid,
    name: nickById.get(uid) ?? '플레이어',
    amount: activePot.payouts[uid] ?? 0,
  }));

  const isSplitPot = winners.length > 1;
  const compactHand =
    data.settlementType === 'fold_win'
      ? '전원 폴드 승리'
      : formatCompactHandName(activePot.winningHandName) || '쇼다운 승리';

  if (!isSplitPot) {
    const w = winners[0];
    return {
      headline: `${w.name} · ${compactHand} (+${w.amount.toLocaleString()})`,
      isSplitPot: false,
      uncalledText,
    };
  }

  const allSameAmount = winners.every((w) => w.amount === winners[0].amount);
  if (allSameAmount) {
    const names = winners.map((w) => w.name).join(', ');
    return {
      headline: `스플릿 · ${names} · ${compactHand} (+${winners[0].amount.toLocaleString()})`,
      isSplitPot: true,
      uncalledText,
    };
  }

  const perWinner = winners
    .map((w) => `${w.name} (+${w.amount.toLocaleString()})`)
    .join(', ');
  return {
    headline: `스플릿 · ${perWinner} · ${compactHand}`,
    isSplitPot: true,
    uncalledText,
  };
}
