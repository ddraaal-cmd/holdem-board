import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  type HandActionEvent,
  type HandBadgeEvent,
  evaluateRankedHandBadgeEvents,
} from '../_shared/badges.ts';
import { corsHeaders } from '../_shared/cors.ts';
import {
  type EvaluatedHand,
  type PlayerContribution,
  type PotDistributionResult,
  distributePots,
  evaluateHand,
} from '../_shared/poker/index.ts';

interface DbRoom {
  id: string;
  game_mode: string;
  is_ranked: boolean;
  status: string;
  hand_number: number;
  street: string;
  pot: number;
  dealer_seat: number;
  community_cards: string[] | null;
  all_in_before_river: boolean;
}

interface DbPlayer {
  id: string;
  room_id: string;
  user_id: string | null;
  nickname: string;
  seat_index: number;
  chips: number;
  total_hand_bet: number;
  is_folded: boolean;
  is_all_in: boolean;
  is_eliminated: boolean;
  is_bot: boolean;
}

interface DbHoleCardRow {
  player_id: string;
  user_id: string | null;
  cards: string[];
  is_revealed: boolean;
}

interface ShowdownContenderSummary {
  playerId: string;
  userId: string;
  nickname: string;
  cards: string[];
  handRank: number;
  handName: string;
  bestFive: string[];
  score: number;
}

interface SettlementPotSummary {
  potIndex: number;
  potName: string;
  potAmount: number;
  eligibleUserIds: string[];
  winnerUserIds: string[];
  winningHandName: string | null;
  payouts: Record<string, number>;
  oddChipUserIds: string[];
}

interface MatchLpPlayerSettlement {
  player_id: string;
  user_id: string | null;
  nickname: string;
  is_bot: boolean;
  finish_rank: number | null;
  lp_before: number | null;
  base_delta: number | null;
  elo_delta: number | null;
  shield_applied: boolean;
  final_delta: number | null;
  lp_after: number | null;
  table_avg_lp: number | null;
}

interface HandSettlementPayload {
  settlementType: 'fold_win' | 'showdown';
  communityCards: string[];
  contenders: ShowdownContenderSummary[];
  potResults: SettlementPotSummary[];
  payouts: Record<string, number>;
  uncalledRefunds: Record<string, number>;
  totalReturns: Record<string, number>;
  summaryText: string;
  _handBadgeEvents?: HandBadgeEvent[];
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json',
    },
  });
}

/**
 * Computes seat order clockwise starting strictly to the left of `dealerSeat`,
 * ending with `dealerSeat` last (3+ players: SB->BB->...->BTN, Heads-up: BB->BTN(SB)).
 * Uses `players.id` so both human players and AI bots (user_id IS NULL) are uniquely identified.
 */
function getSeatOrderFromLeftOfButton(players: DbPlayer[], dealerSeat: number): string[] {
  const sorted = [...players].sort((a, b) => a.seat_index - b.seat_index);
  const afterDealer = sorted.filter((p) => p.seat_index > dealerSeat);
  const upToDealer = sorted.filter((p) => p.seat_index <= dealerSeat);
  return [...afterDealer, ...upToDealer].map((p) => p.id);
}

function mapPotResultsWithOddChips(dist: PotDistributionResult): SettlementPotSummary[] {
  return dist.potResults.map((pot) => {
    const winnerCount = pot.winnerUserIds.length;
    const oddChipUserIds: string[] = [];

    if (winnerCount > 1 && pot.potAmount % winnerCount > 0) {
      const baseShare = Math.floor(pot.potAmount / winnerCount);
      for (const uid of pot.winnerUserIds) {
        if ((pot.payouts[uid] ?? 0) > baseShare) {
          oddChipUserIds.push(uid);
        }
      }
    }

    return {
      potIndex: pot.potIndex,
      potName: pot.potName,
      potAmount: pot.potAmount,
      eligibleUserIds: pot.eligibleUserIds,
      winnerUserIds: pot.winnerUserIds,
      winningHandName: pot.winningHandName,
      payouts: pot.payouts,
      oddChipUserIds,
    };
  });
}

Deno.serve(async (req: Request): Promise<Response> => {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { status: 200, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
    const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

    if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceRoleKey) {
      return jsonResponse({ error: 'SERVER_CONFIG_ERROR' }, 500);
    }

    // ------------------------------------------------------------------------
    // Step 1 Auth: Verify caller JWT identity using user-scoped ANON client
    // ------------------------------------------------------------------------
    const authHeader = req.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return jsonResponse({ error: 'UNAUTHORIZED' }, 401);
    }

    const userClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: {
        headers: { Authorization: authHeader },
      },
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const {
      data: { user },
      error: authError,
    } = await userClient.auth.getUser();

    if (authError || !user) {
      return jsonResponse({ error: 'UNAUTHORIZED' }, 401);
    }

    // Parse request payload (ONLY roomId is accepted from client; never trust client math)
    let roomId = '';
    try {
      const body = (await req.json()) as { roomId?: unknown };
      if (typeof body?.roomId === 'string') {
        roomId = body.roomId.trim();
      }
    } catch {
      return jsonResponse({ error: 'INVALID_JSON_BODY' }, 400);
    }

    if (!UUID_REGEX.test(roomId)) {
      return jsonResponse({ error: 'INVALID_ROOM_ID' }, 400);
    }

    // ------------------------------------------------------------------------
    // Step 2 Auth: Verify room membership using service_role admin client
    // ------------------------------------------------------------------------
    const adminClient = createClient(supabaseUrl, supabaseServiceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const { data: membership, error: memberError } = await adminClient
      .from('players')
      .select('id')
      .eq('room_id', roomId)
      .eq('user_id', user.id)
      .limit(1)
      .maybeSingle();

    if (memberError) {
      console.error('[settle-hand] MEMBERSHIP_CHECK_FAILED:', {
        code: memberError.code,
        message: memberError.message,
        details: memberError.details,
        hint: memberError.hint,
        roomId,
        userId: user.id,
      });
      return jsonResponse({ error: 'MEMBERSHIP_CHECK_FAILED' }, 500);
    }
    if (!membership) {
      return jsonResponse({ error: 'NOT_ROOM_MEMBER' }, 403);
    }

    // ------------------------------------------------------------------------
    // Server-side Source of Truth Queries
    // ------------------------------------------------------------------------
    const { data: roomData, error: roomError } = await adminClient
      .from('rooms')
      .select(
        'id, game_mode, is_ranked, status, hand_number, street, pot, dealer_seat, community_cards, all_in_before_river',
      )
      .eq('id', roomId)
      .limit(1)
      .maybeSingle();

    if (roomError) {
      console.error('[settle-hand] ROOM_QUERY_FAILED:', {
        code: roomError.code,
        message: roomError.message,
        details: roomError.details,
        hint: roomError.hint,
        roomId,
      });
      return jsonResponse({ error: 'ROOM_QUERY_FAILED' }, 500);
    }
    if (!roomData) {
      return jsonResponse({ error: 'ROOM_NOT_FOUND' }, 404);
    }

    const room = roomData as DbRoom;

    if (room.game_mode !== 'online') {
      return jsonResponse({ error: 'OFFLINE_MODE_NOT_SUPPORTED' }, 400);
    }

    if (room.hand_number < 1) {
      return jsonResponse({ error: 'HAND_NOT_ACTIVE' }, 409);
    }

    // Idempotency check: if already settled for (room_id, hand_number), return 200 OK cleanly
    const { data: existingSettlement, error: existingErr } = await adminClient
      .from('hand_settlements')
      .select('result_json')
      .eq('room_id', roomId)
      .eq('hand_number', room.hand_number)
      .limit(1)
      .maybeSingle();

    if (existingErr) {
      console.error('[settle-hand] SETTLEMENT_LOOKUP_FAILED:', {
        code: existingErr.code,
        message: existingErr.message,
        details: existingErr.details,
        hint: existingErr.hint,
        roomId,
        handNumber: room.hand_number,
      });
      return jsonResponse({ error: 'SETTLEMENT_LOOKUP_FAILED' }, 500);
    }
    if (existingSettlement?.result_json) {
      return jsonResponse(
        { alreadySettled: true, settlement: existingSettlement.result_json },
        200,
      );
    }

    if (room.status !== 'playing' || room.street !== 'showdown') {
      return jsonResponse({ error: 'HAND_NOT_READY_FOR_SETTLEMENT' }, 409);
    }

    const { data: playersData, error: playersError } = await adminClient
      .from('players')
      .select(
        'id, room_id, user_id, nickname, seat_index, chips, total_hand_bet, is_folded, is_all_in, is_eliminated, is_bot',
      )
      .eq('room_id', roomId)
      .order('seat_index', { ascending: true });

    if (playersError || !playersData) {
      console.error('[settle-hand] PLAYERS_QUERY_FAILED:', {
        code: playersError?.code,
        message: playersError?.message,
        details: playersError?.details,
        hint: playersError?.hint,
        roomId,
      });
      return jsonResponse({ error: 'PLAYERS_QUERY_FAILED' }, 500);
    }

    const players = playersData as DbPlayer[];
    const totalHandBetSum = players.reduce((sum, p) => sum + p.total_hand_bet, 0);

    // Handle concurrent settlement race cleanly if pot was just cleared by another request
    if (room.pot <= 0 || totalHandBetSum !== room.pot) {
      const { data: racedSettlement } = await adminClient
        .from('hand_settlements')
        .select('result_json')
        .eq('room_id', roomId)
        .eq('hand_number', room.hand_number)
        .maybeSingle();

      if (racedSettlement?.result_json) {
        return jsonResponse(
          { alreadySettled: true, settlement: racedSettlement.result_json },
          200,
        );
      }

      return jsonResponse({ error: 'POT_NOT_SETTLEABLE' }, 409);
    }

    const contenders = players.filter((p) => !p.is_eliminated && !p.is_folded);
    if (contenders.length === 0) {
      return jsonResponse({ error: 'NO_ACTIVE_CONTENDERS' }, 409);
    }

    const contributions: PlayerContribution[] = players
      .filter((p) => !p.is_eliminated || p.total_hand_bet > 0)
      .map((p) => ({
        userId: p.id,
        totalContributed: p.total_hand_bet,
        isFolded: p.is_eliminated || p.is_folded,
      }));

    const seatOrderFromLeftOfButton = getSeatOrderFromLeftOfButton(players, room.dealer_seat);
    const communityCards = Array.isArray(room.community_cards) ? room.community_cards : [];
    const nickByPlayerId = new Map<string, string>(players.map((p) => [p.id, p.nickname]));

    let settlementType: 'fold_win' | 'showdown';
    let dist: PotDistributionResult;
    let resultPayload: HandSettlementPayload;
    const badgeHoleCardsByPlayerId = new Map<string, readonly string[]>();
    let badgeEvaluatedHands: Record<string, EvaluatedHand> = {};

    if (contenders.length === 1) {
      // ----------------------------------------------------------------------
      // Scenario A: Fold-Win (1 survivor -> NEVER reveal any hole cards)
      // ----------------------------------------------------------------------
      settlementType = 'fold_win';
      dist = distributePots({
        contributions,
        handsByUserId: {},
        seatOrderFromLeftOfButton,
      });

      const soleWinner = contenders[0];
      const wonPotAmount = dist.payouts[soleWinner.id] ?? 0;
      const uncalled = dist.uncalledRefunds[soleWinner.id] ?? 0;
      const summaryText =
        uncalled > 0
          ? `${soleWinner.nickname} 전원 폴드 승리 (팟 ${wonPotAmount.toLocaleString()} + 반환 ${uncalled.toLocaleString()})`
          : `${soleWinner.nickname} 전원 폴드 승리 (팟 ${wonPotAmount.toLocaleString()} 획득)`;

      resultPayload = {
        settlementType: 'fold_win',
        communityCards: [...communityCards],
        contenders: [],
        potResults: mapPotResultsWithOddChips(dist),
        payouts: dist.payouts,
        uncalledRefunds: dist.uncalledRefunds,
        totalReturns: dist.totalReturns,
        summaryText,
      };
    } else {
      // ----------------------------------------------------------------------
      // Scenario B: Showdown (2+ survivors & 5 community cards)
      // ----------------------------------------------------------------------
      if (communityCards.length !== 5) {
        return jsonResponse({ error: 'INCOMPLETE_COMMUNITY_CARDS' }, 409);
      }

      settlementType = 'showdown';
      const contenderPlayerIds = contenders.map((c) => c.id);

      // Reveal strictly non-folded contenders ONLY (folded humans & bots stay hidden forever)
      const { error: revealError } = await adminClient
        .from('player_hole_cards')
        .update({ is_revealed: true })
        .eq('room_id', roomId)
        .eq('hand_number', room.hand_number)
        .in('player_id', contenderPlayerIds);

      if (revealError) {
        console.error('[settle-hand] HOLE_CARD_REVEAL_FAILED:', {
          code: revealError.code,
          message: revealError.message,
          details: revealError.details,
          hint: revealError.hint,
          roomId,
          handNumber: room.hand_number,
        });
        return jsonResponse({ error: 'HOLE_CARD_REVEAL_FAILED' }, 500);
      }

      const { data: holeRowsData, error: holeError } = await adminClient
        .from('player_hole_cards')
        .select('player_id, user_id, cards, is_revealed')
        .eq('room_id', roomId)
        .eq('hand_number', room.hand_number)
        .in('player_id', contenderPlayerIds);

      if (holeError || !holeRowsData) {
        console.error('[settle-hand] HOLE_CARDS_QUERY_FAILED:', {
          code: holeError?.code,
          message: holeError?.message,
          details: holeError?.details,
          hint: holeError?.hint,
          roomId,
          handNumber: room.hand_number,
        });
        return jsonResponse({ error: 'HOLE_CARDS_QUERY_FAILED' }, 500);
      }

      const holeMap = new Map<string, DbHoleCardRow>();
      for (const row of holeRowsData as DbHoleCardRow[]) {
        holeMap.set(row.player_id, row);
        if (Array.isArray(row.cards) && row.cards.length === 2) {
          badgeHoleCardsByPlayerId.set(row.player_id, row.cards);
        }
      }

      const handsByUserId: Record<string, EvaluatedHand> = {};
      const contenderSummaries: ShowdownContenderSummary[] = [];

      for (const contender of contenders) {
        const holeRow = holeMap.get(contender.id);
        if (!holeRow || !Array.isArray(holeRow.cards) || holeRow.cards.length !== 2) {
          return jsonResponse({ error: 'HOLE_CARDS_MISSING' }, 409);
        }

        const evaluated = evaluateHand([...holeRow.cards, ...communityCards]);
        handsByUserId[contender.id] = evaluated;
        contenderSummaries.push({
          playerId: contender.id,
          userId: contender.id,
          nickname: contender.nickname,
          cards: [...holeRow.cards],
          handRank: evaluated.rank,
          handName: evaluated.name,
          bestFive: [...evaluated.bestFive],
          score: evaluated.score,
        });
      }

      badgeEvaluatedHands = handsByUserId;
      contenderSummaries.sort((a, b) => b.score - a.score);

      dist = distributePots({
        contributions,
        handsByUserId,
        seatOrderFromLeftOfButton,
      });

      const potResults = mapPotResultsWithOddChips(dist);
      const mainPot = potResults[0];
      let summaryText = '쇼다운 정산 완료';
      if (mainPot) {
        const winnerNames = mainPot.winnerUserIds
          .map((pid) => nickByPlayerId.get(pid) ?? '플레이어')
          .join(', ');
        const handSuffix = mainPot.winningHandName ? ` · ${mainPot.winningHandName}` : '';
        summaryText =
          potResults.length > 1
            ? `쇼다운 완료 (${mainPot.potName}: ${winnerNames}${handSuffix} 외 ${potResults.length - 1}개 사이드 팟)`
            : `${winnerNames} 쇼다운 승리 (${mainPot.potAmount.toLocaleString()}${handSuffix})`;
      }

      resultPayload = {
        settlementType: 'showdown',
        communityCards: [...communityCards],
        contenders: contenderSummaries,
        potResults,
        payouts: dist.payouts,
        uncalledRefunds: dist.uncalledRefunds,
        totalReturns: dist.totalReturns,
        summaryText,
      };
    }

    // Online Rooms (Official Ranked + Friendly Practice):
    // Compute Zero-Trust per-hand events & store strictly into sealed `room_match_stats`
    // (`settle_online_hand` strips `_handBadgeEvents` before saving `hand_settlements.result_json`).
    // - Official Ranked (`is_ranked = true`): humans only, flushed with Top-Half cut on match end.
    // - Friendly Online (`is_ranked = false`): all seated players (incl. bots/guests), flushed ONLY into
    //   ephemeral `rooms.session_awards` on match end (NEVER writes permanent badges/LP/profiles!).
    {
      let handActionEvents: HandActionEvent[] = [];

      // Fetch sealed Turn/River action events & full server-side hole cards (WITHOUT revealing any folded cards!)
      // needed for bluff_master (Turn/River), hero_call (River), hero_fold (River), and seven_two_curse (River)
      if (communityCards.length >= 4) {
        const [actionsRes, allHoleRes] = await Promise.all([
          adminClient
            .from('hand_action_events')
            .select(
              'id, street, actor_player_id, action_type, amount, pot_before, facing_aggressor_player_id, is_forced',
            )
            .eq('room_id', roomId)
            .eq('hand_number', room.hand_number)
            .order('id', { ascending: true }),
          adminClient
            .from('player_hole_cards')
            .select('player_id, cards')
            .eq('room_id', roomId)
            .eq('hand_number', room.hand_number),
        ]);

        if (!actionsRes.error && Array.isArray(actionsRes.data)) {
          handActionEvents = actionsRes.data as HandActionEvent[];
        }
        if (!allHoleRes.error && Array.isArray(allHoleRes.data)) {
          for (const row of allHoleRes.data as Array<{ player_id: string; cards: string[] }>) {
            if (Array.isArray(row.cards) && row.cards.length === 2) {
              badgeHoleCardsByPlayerId.set(row.player_id, row.cards);
            }
          }
        }
      }

      const handBadgeEvents = evaluateRankedHandBadgeEvents({
        handNumber: room.hand_number,
        settlementType,
        communityCards,
        allInBeforeRiver: Boolean(room.all_in_before_river),
        includeBots: !room.is_ranked,
        players,
        holeCardsByPlayerId: badgeHoleCardsByPlayerId,
        evaluatedHandsByPlayerId: badgeEvaluatedHands,
        handActionEvents,
        potResults: dist.potResults,
        payouts: dist.payouts,
        totalReturns: dist.totalReturns,
      });

      if (handBadgeEvents.length > 0) {
        resultPayload._handBadgeEvents = handBadgeEvents;
      }
    }

    // ------------------------------------------------------------------------
    // Atomic DB Settlement via service_role-only RPC (FOR UPDATE + Zero-Sum Guard)
    // ------------------------------------------------------------------------
    const { data: settledResult, error: settleErr } = await adminClient.rpc('settle_online_hand', {
      p_room_id: roomId,
      p_hand_number: room.hand_number,
      p_settlement_type: settlementType,
      p_total_returns: dist.totalReturns,
      p_result_json: resultPayload,
    });

    if (settleErr) {
      console.error('[settle-hand] SETTLE_RPC_FAILED:', {
        code: settleErr.code,
        message: settleErr.message,
        details: settleErr.details,
        hint: settleErr.hint,
        roomId,
        handNumber: room.hand_number,
      });

      // If another concurrent invocation just settled this hand, return the stored settlement cleanly
      const { data: fallbackSettlement } = await adminClient
        .from('hand_settlements')
        .select('result_json')
        .eq('room_id', roomId)
        .eq('hand_number', room.hand_number)
        .limit(1)
        .maybeSingle();

      if (fallbackSettlement?.result_json) {
        return jsonResponse(
          { alreadySettled: true, settlement: fallbackSettlement.result_json },
          200,
        );
      }

      return jsonResponse({ error: settleErr.message || 'SETTLE_RPC_FAILED' }, 409);
    }

    let newlyUnlockedBadges: string[] = [];
    let earnedGodEyeTicket = false;
    let sessionAwards: unknown = null;
    let matchLpSettlement: MatchLpPlayerSettlement[] | null = null;
    let myLpSettlement: MatchLpPlayerSettlement | null = null;

    if (room.is_ranked) {
      const [{ data: updatedRoomRow }, { data: settledPlayersData }] = await Promise.all([
        adminClient
          .from('rooms')
          .select('status, lp_settled')
          .eq('id', roomId)
          .limit(1)
          .maybeSingle(),
        adminClient
          .from('players')
          .select(
            'id, user_id, nickname, is_bot, finish_rank, lp_before, lp_base_delta, lp_elo_delta, lp_shield_applied, lp_table_avg, lp_delta, lp_after, newly_unlocked_badges, earned_god_eye_ticket',
          )
          .eq('room_id', roomId)
          .order('finish_rank', { ascending: true, nullsFirst: false }),
      ]);

      const settledRows = (settledPlayersData ?? []) as Array<{
        id: string;
        user_id: string | null;
        nickname: string;
        is_bot: boolean;
        finish_rank: number | null;
        lp_before: number | null;
        lp_base_delta: number | null;
        lp_elo_delta: number | null;
        lp_shield_applied: boolean | null;
        lp_table_avg: number | null;
        lp_delta: number | null;
        lp_after: number | null;
        newly_unlocked_badges: string[] | null;
        earned_god_eye_ticket: boolean | null;
      }>;

      const myRow = settledRows.find((r) => !r.is_bot && r.user_id === user.id);
      if (myRow) {
        newlyUnlockedBadges = Array.isArray(myRow.newly_unlocked_badges)
          ? myRow.newly_unlocked_badges
          : [];
        earnedGodEyeTicket = Boolean(myRow.earned_god_eye_ticket);
      }

      if (updatedRoomRow?.status === 'finished' && updatedRoomRow.lp_settled) {
        matchLpSettlement = settledRows.map((r) => ({
          player_id: r.id,
          user_id: r.user_id,
          nickname: r.nickname,
          is_bot: Boolean(r.is_bot),
          finish_rank: r.finish_rank,
          lp_before: r.lp_before,
          base_delta: r.lp_base_delta,
          elo_delta: r.lp_elo_delta,
          shield_applied: Boolean(r.lp_shield_applied),
          final_delta: r.lp_delta,
          lp_after: r.lp_after,
          table_avg_lp: r.lp_table_avg,
        }));
        myLpSettlement =
          matchLpSettlement.find((r) => !r.is_bot && r.user_id === user.id) ?? null;
      }
    } else {
      const { data: updatedRoomRow } = await adminClient
        .from('rooms')
        .select('status, session_awards')
        .eq('id', roomId)
        .limit(1)
        .maybeSingle();

      if (updatedRoomRow?.status === 'finished' && Array.isArray(updatedRoomRow.session_awards)) {
        sessionAwards = updatedRoomRow.session_awards;
      }
    }

    return jsonResponse(
      {
        alreadySettled: false,
        settlement: settledResult,
        newly_unlocked_badges: newlyUnlockedBadges,
        earned_god_eye_ticket: earnedGodEyeTicket,
        session_awards: sessionAwards,
        match_lp_settlement: matchLpSettlement,
        my_lp_settlement: myLpSettlement,
      },
      200,
    );
  } catch (err) {
    console.error('[settle-hand] UNHANDLED_ERROR:', err);
    const message = err instanceof Error ? err.message : 'INTERNAL_SERVER_ERROR';
    return jsonResponse({ error: message }, 500);
  }
});
