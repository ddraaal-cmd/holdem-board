import type { CommunityStreet, HandSettlementPayload, Room } from '../types/game';
import {
  type SettleHandEdgeResult,
  dealCommunityCards,
  dealOnlineHand,
  invokeSettleHandEdgeFunctionDetailed,
  revealShowdownCards,
} from './roomService';

/**
 * Zero-Trust Online Showdown & Runout Service (Step 3-0).
 *
 * All hand evaluation, side-pot calculation, odd-chip distribution, and atomic
 * chip settlement are executed exclusively on the server inside the `settle-hand`
 * Supabase Edge Function (`service_role`). The client NEVER computes payouts
 * or calls `settle_online_hand` directly — it passes only `{ roomId }`.
 */

export function getNextRunoutStreet(communityCardsCount: number): CommunityStreet | null {
  if (communityCardsCount === 0) return 'flop';
  if (communityCardsCount === 3) return 'turn';
  if (communityCardsCount === 4) return 'river';
  return null;
}

/**
 * Scenario A (fold_win) & Scenario B (showdown):
 * Delegates 100% of settlement calculation & DB commit to the `settle-hand` Edge Function.
 * Returns both settlement payload and caller's updated personal Ice Heart status snapshot.
 */
export async function executeOnlineServerSettlementDetailed(
  room: Room,
): Promise<SettleHandEdgeResult> {
  if (room.game_mode !== 'online') {
    throw new Error('오프라인 보드 모드에서는 온라인 정산 서버를 호출할 수 없습니다.');
  }

  return invokeSettleHandEdgeFunctionDetailed(room.id);
}

/**
 * Scenario A (fold_win) & Scenario B (showdown):
 * Delegates 100% of settlement calculation & DB commit to the `settle-hand` Edge Function.
 * Never invoked in offline mode.
 */
export async function executeOnlineServerSettlement(room: Room): Promise<HandSettlementPayload> {
  const { settlement } = await executeOnlineServerSettlementDetailed(room);
  return settlement;
}

/**
 * Scenario C step 1: ensure deck exists (idempotent) & reveal non-folded cards before runout begins.
 */
export async function prepareAllInRunoutReveal(room: Room): Promise<boolean> {
  if (room.game_mode !== 'online') return false;
  if ((room.community_cards ?? []).length === 0) {
    await dealOnlineHand(room.id);
  }
  return revealShowdownCards(room.id);
}

/**
 * Scenario C step 2: open the next single street during all-in runout (idempotent via community_cards.length).
 */
export async function dealNextRunoutStreet(room: Room): Promise<string[]> {
  if (room.game_mode !== 'online') return [];
  const nextStreet = getNextRunoutStreet((room.community_cards ?? []).length);
  if (!nextStreet) return room.community_cards ?? [];
  return dealCommunityCards(room.id, nextStreet);
}
