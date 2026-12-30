import { describe, expect, it } from 'vitest';
import {
  buildMatchHandLogPayload,
  computeTablePosByPlayerId,
  normalizeTelemetryNickname,
  type HandLogPlayerInput,
  type TelemetryEventRow,
} from '../../supabase/functions/_shared/matchHandLog.ts';
import { distributePots, evaluateHand } from './poker';

function makeHandPlayer(overrides: Partial<HandLogPlayerInput> & { id: string; seat_index: number }): HandLogPlayerInput {
  return {
    id: overrides.id,
    user_id: overrides.user_id !== undefined ? overrides.user_id : `user-${overrides.id}`,
    nickname: overrides.nickname ?? `Player${overrides.seat_index}`,
    seat_index: overrides.seat_index,
    chips: overrides.chips ?? 1000,
    hand_start_chips: overrides.hand_start_chips ?? 1000,
    total_hand_bet: overrides.total_hand_bet ?? 0,
    is_folded: overrides.is_folded ?? false,
    is_all_in: overrides.is_all_in ?? false,
    has_acted: overrides.has_acted ?? false,
    is_eliminated: overrides.is_eliminated ?? false,
    is_bot: overrides.is_bot ?? false,
  };
}

describe('Step 4-1: match_hand_logs Precision Telemetry Builder', () => {
  it('normalizes nicknames cleanly up to 12 Unicode chars and computes 2~6-max table_pos', () => {
    expect(normalizeTelemetryNickname('  아주긴한글닉네임열두글자초과테스트  ')).toBe('아주긴한글닉네임열두글자');
    expect(normalizeTelemetryNickname('')).toBe('플레이어');

    const sixPlayers = [0, 1, 2, 3, 4, 5].map((s) => makeHandPlayer({ id: `p${s}`, seat_index: s }));
    const posMap6 = computeTablePosByPlayerId(sixPlayers, 2);
    expect(posMap6.get('p2')).toBe('BTN');
    expect(posMap6.get('p3')).toBe('SB');
    expect(posMap6.get('p4')).toBe('BB');
    expect(posMap6.get('p5')).toBe('UTG');
    expect(posMap6.get('p0')).toBe('MP');
    expect(posMap6.get('p1')).toBe('CO');

    const huPlayers = [
      makeHandPlayer({ id: 'a', seat_index: 1 }),
      makeHandPlayer({ id: 'b', seat_index: 4 }),
    ];
    const posMap2 = computeTablePosByPlayerId(huPlayers, 4);
    expect(posMap2.get('b')).toBe('BTN');
    expect(posMap2.get('a')).toBe('BB');
  });

  it('serializes a multi-street showdown with hidden folded cards, folded_street, zero-sum chip deltas, and ice_heart_snipe_seats', () => {
    const p0 = makeHandPlayer({
      id: 'p0',
      seat_index: 0,
      user_id: 'u-human',
      nickname: '포커마스터열두글자넘는닉네임',
      is_bot: false,
      hand_start_chips: 1000,
      chips: 700,
      total_hand_bet: 300,
      is_folded: false,
      has_acted: true,
    });
    const p1 = makeHandPlayer({
      id: 'p1',
      seat_index: 1,
      user_id: null,
      nickname: '한강샤크',
      is_bot: true,
      hand_start_chips: 1000,
      chips: 700,
      total_hand_bet: 300,
      is_folded: false,
      has_acted: true,
    });
    const p2 = makeHandPlayer({
      id: 'p2',
      seat_index: 2,
      user_id: null,
      nickname: '폴드봇',
      is_bot: true,
      hand_start_chips: 1000,
      chips: 960,
      total_hand_bet: 40,
      is_folded: true,
      has_acted: true,
    });

    const board = ['Ah', 'Kh', 'Qd', '2c', '7s'];
    const holeCards = new Map<string, readonly string[]>([
      ['p0', ['As', 'Ac']],
      ['p1', ['Kd', 'Qs']],
      ['p2', ['Jh', 'Th']], // Folded flop with hidden royal flush draw!
    ]);

    const h0 = evaluateHand([...holeCards.get('p0')!, ...board]);
    const h1 = evaluateHand([...holeCards.get('p1')!, ...board]);

    const dist = distributePots({
      contributions: [
        { userId: 'p0', totalContributed: 300, isFolded: false },
        { userId: 'p1', totalContributed: 300, isFolded: false },
        { userId: 'p2', totalContributed: 40, isFolded: true },
      ],
      handsByUserId: { p0: h0, p1: h1 },
      seatOrderFromLeftOfButton: ['p1', 'p2', 'p0'],
    });

    const telemetryEvents: TelemetryEventRow[] = [
      { id: 1, street: 'preflop', actor_player_id: 'p0', seat: 0, action: 'raise', amount: 40, pot_before: 15, pot_ratio_pct: 267, is_all_in: false, is_forced: false },
      { id: 2, street: 'preflop', actor_player_id: 'p1', seat: 1, action: 'call', amount: 35, pot_before: 55, pot_ratio_pct: 64, is_all_in: false, is_forced: false },
      { id: 3, street: 'preflop', actor_player_id: 'p2', seat: 2, action: 'call', amount: 30, pot_before: 90, pot_ratio_pct: 33, is_all_in: false, is_forced: false },
      { id: 4, street: 'flop', actor_player_id: 'p1', seat: 1, action: 'check', amount: 0, pot_before: 120, pot_ratio_pct: 0, is_all_in: false, is_forced: false },
      { id: 5, street: 'flop', actor_player_id: 'p2', seat: 2, action: 'fold', amount: 0, pot_before: 220, pot_ratio_pct: 0, is_all_in: false, is_forced: false },
      { id: 6, street: 'river', actor_player_id: 'p0', seat: 0, action: 'bet', amount: 260, pot_before: 380, pot_ratio_pct: 68, is_all_in: false, is_forced: false },
      { id: 7, street: 'river', actor_player_id: 'p1', seat: 1, action: 'call', amount: 260, pot_before: 640, pot_ratio_pct: 41, is_all_in: false, is_forced: false },
    ];

    const payload = buildMatchHandLogPayload({
      roomId: '11111111-1111-1111-1111-111111111111',
      handNo: 9, // Blind level 2 -> 10/20
      dealerSeat: 0,
      settlementType: 'showdown',
      communityCards: board,
      players: [p0, p1, p2],
      holeCardsByPlayerId: holeCards,
      evaluatedHandsByPlayerId: { p0: h0, p1: h1 },
      telemetryEvents,
      potResults: dist.potResults,
      payouts: dist.payouts,
      uncalledRefunds: dist.uncalledRefunds,
      totalReturns: dist.totalReturns,
      iceHeartSnipeSeats: [0],
      preflopVpipPlayerIds: new Set(['p0']),
    });

    expect(payload.hand_no).toBe(9);
    expect(payload.small_blind).toBe(10);
    expect(payload.big_blind).toBe(20);
    expect(payload.is_bb_walk).toBe(false);
    expect(payload.is_showdown).toBe(true);
    expect(payload.has_human_participation).toBe(true);
    expect(payload.pot_size).toBe(640);
    expect(payload.ice_heart_snipe_seats).toEqual([0]);
    expect(payload.winners).toHaveLength(1);
    expect(payload.winners[0]).toMatchObject({
      seat: 0,
      user_id: 'u-human',
      nickname: '포커마스터열두글자넘는닉',
      amount_won: 640,
    });

    // Zero-sum chip deltas across all seated players
    const deltaSum = payload.players_snapshot.reduce((sum, s) => sum + s.chip_delta, 0);
    expect(deltaSum).toBe(0);

    const snap0 = payload.players_snapshot.find((s) => s.seat === 0)!;
    expect(snap0.table_pos).toBe('BTN');
    expect(snap0.ending_chips).toBe(1340);
    expect(snap0.chip_delta).toBe(340);
    expect(snap0.folded_street).toBeNull();
    expect(snap0.is_winner).toBe(true);
    expect(snap0.final_hand_rank).toBe(h0.rank);

    const snap2 = payload.players_snapshot.find((s) => s.seat === 2)!;
    expect(snap2.table_pos).toBe('BB');
    expect(snap2.hole_cards).toEqual(['Jh', 'Th']);
    expect(snap2.folded_street).toBe('flop');
    expect(snap2.chip_delta).toBe(-40);
    expect(snap2.is_winner).toBe(false);

    expect(payload.actions_timeline).toHaveLength(7);
    expect(payload.actions_timeline[0]).toEqual({
      street: 'preflop',
      seat: 0,
      action: 'raise',
      amount: 40,
      pot_before: 15,
      pot_ratio_pct: 267,
      is_all_in: false,
    });
  });

  it('accurately marks pure BB Walk and bot-only hands with human preflop fold', () => {
    // Case A: Pure BB Walk (everyone folded preflop to human BB who never acted)
    const walkHumanBb = makeHandPlayer({
      id: 'hb',
      seat_index: 2,
      is_bot: false,
      chips: 990,
      hand_start_chips: 1000,
      total_hand_bet: 10,
      is_folded: false,
      has_acted: false,
    });
    const walkBotSb = makeHandPlayer({
      id: 'bs',
      seat_index: 1,
      user_id: null,
      is_bot: true,
      chips: 995,
      hand_start_chips: 1000,
      total_hand_bet: 5,
      is_folded: true,
      has_acted: true,
    });

    const walkDist = distributePots({
      contributions: [
        { userId: 'hb', totalContributed: 10, isFolded: false },
        { userId: 'bs', totalContributed: 5, isFolded: true },
      ],
      handsByUserId: {},
      seatOrderFromLeftOfButton: ['bs', 'hb'],
    });

    const walkPayload = buildMatchHandLogPayload({
      roomId: '22222222-2222-2222-2222-222222222222',
      handNo: 1,
      dealerSeat: 1,
      settlementType: 'fold_win',
      communityCards: [],
      players: [walkBotSb, walkHumanBb],
      holeCardsByPlayerId: new Map([
        ['hb', ['7c', '2d']],
        ['bs', ['9s', '4h']],
      ]),
      evaluatedHandsByPlayerId: {},
      telemetryEvents: [
        { id: 1, street: 'preflop', actor_player_id: 'bs', seat: 1, action: 'fold', amount: 0, pot_before: 15, pot_ratio_pct: 0, is_all_in: false, is_forced: false },
      ],
      potResults: walkDist.potResults,
      payouts: walkDist.payouts,
      uncalledRefunds: walkDist.uncalledRefunds,
      totalReturns: walkDist.totalReturns,
      iceHeartSnipeSeats: [],
    });

    expect(walkPayload.is_bb_walk).toBe(true);
    expect(walkPayload.has_human_participation).toBe(false);
    expect(walkPayload.pot_size).toBe(10); // 5 SB + 5 matched BB (5 uncalled returned)

    // Case B: Human folded preflop cleanly; 2 bots played showdown -> has_human_participation = false
    const humanFolded = makeHandPlayer({
      id: 'hf',
      seat_index: 0,
      is_bot: false,
      chips: 1000,
      hand_start_chips: 1000,
      total_hand_bet: 0,
      is_folded: true,
      has_acted: true,
    });
    const botA = makeHandPlayer({
      id: 'ba',
      seat_index: 1,
      user_id: null,
      is_bot: true,
      chips: 900,
      hand_start_chips: 1000,
      total_hand_bet: 100,
      is_folded: false,
      has_acted: true,
    });
    const botB = makeHandPlayer({
      id: 'bb',
      seat_index: 2,
      user_id: null,
      is_bot: true,
      chips: 900,
      hand_start_chips: 1000,
      total_hand_bet: 100,
      is_folded: false,
      has_acted: true,
    });
    const board = ['2c', '5d', '9h', 'Js', 'Kd'];
    const ha = evaluateHand(['As', 'Ad', ...board]);
    const hb = evaluateHand(['Qc', 'Qd', ...board]);
    const botDist = distributePots({
      contributions: [
        { userId: 'ba', totalContributed: 100, isFolded: false },
        { userId: 'bb', totalContributed: 100, isFolded: false },
      ],
      handsByUserId: { ba: ha, bb: hb },
      seatOrderFromLeftOfButton: ['ba', 'bb', 'hf'],
    });

    const botOnlyPayload = buildMatchHandLogPayload({
      roomId: '33333333-3333-3333-3333-333333333333',
      handNo: 2,
      dealerSeat: 0,
      settlementType: 'showdown',
      communityCards: board,
      players: [humanFolded, botA, botB],
      holeCardsByPlayerId: new Map([
        ['hf', ['8c', '3d']],
        ['ba', ['As', 'Ad']],
        ['bb', ['Qc', 'Qd']],
      ]),
      evaluatedHandsByPlayerId: { ba: ha, bb: hb },
      telemetryEvents: [
        { id: 1, street: 'preflop', actor_player_id: 'hf', seat: 0, action: 'fold', amount: 0, pot_before: 15, pot_ratio_pct: 0, is_all_in: false, is_forced: false },
        { id: 2, street: 'preflop', actor_player_id: 'ba', seat: 1, action: 'raise', amount: 95, pot_before: 15, pot_ratio_pct: 633, is_all_in: false, is_forced: false },
        { id: 3, street: 'preflop', actor_player_id: 'bb', seat: 2, action: 'call', amount: 90, pot_before: 110, pot_ratio_pct: 82, is_all_in: false, is_forced: false },
      ],
      potResults: botDist.potResults,
      payouts: botDist.payouts,
      uncalledRefunds: botDist.uncalledRefunds,
      totalReturns: botDist.totalReturns,
      iceHeartSnipeSeats: [],
    });

    expect(botOnlyPayload.is_bb_walk).toBe(false);
    expect(botOnlyPayload.is_showdown).toBe(true);
    expect(botOnlyPayload.has_human_participation).toBe(false);
  });

  it('records high-level Final Turbo blinds (80/160 and MAX 200/400) accurately without altering match_hand_logs schema', () => {
    const p0 = makeHandPlayer({
      id: 'hu0',
      seat_index: 0,
      user_id: 'u-hu0',
      nickname: '결승진출자',
      chips: 1600,
      hand_start_chips: 2000,
      total_hand_bet: 400,
      has_acted: true,
    });
    const p1 = makeHandPlayer({
      id: 'hu1',
      seat_index: 1,
      user_id: null,
      is_bot: true,
      nickname: '샤크봇',
      chips: 3600,
      hand_start_chips: 4000,
      total_hand_bet: 400,
      has_acted: true,
    });
    const board = ['As', 'Ks', 'Qs', '2d', '7c'];
    const h0 = evaluateHand(['Js', 'Ts', ...board]);
    const h1 = evaluateHand(['Ah', 'Kd', ...board]);
    const dist = distributePots({
      contributions: [
        { userId: 'hu0', totalContributed: 400, isFolded: false },
        { userId: 'hu1', totalContributed: 400, isFolded: false },
      ],
      handsByUserId: { hu0: h0, hu1: h1 },
      seatOrderFromLeftOfButton: ['hu1', 'hu0'],
    });

    const maxBlindPayload = buildMatchHandLogPayload({
      roomId: '44444444-4444-4444-4444-444444444444',
      handNo: 26, // Reached level 8 early via elimination blind-ups + Final Turbo!
      smallBlind: 200,
      bigBlind: 400,
      dealerSeat: 0,
      settlementType: 'showdown',
      communityCards: board,
      players: [p0, p1],
      holeCardsByPlayerId: new Map([
        ['hu0', ['Js', 'Ts']],
        ['hu1', ['Ah', 'Kd']],
      ]),
      evaluatedHandsByPlayerId: { hu0: h0, hu1: h1 },
      telemetryEvents: [],
      potResults: dist.potResults,
      payouts: dist.payouts,
      uncalledRefunds: dist.uncalledRefunds,
      totalReturns: dist.totalReturns,
      iceHeartSnipeSeats: [],
      preflopVpipPlayerIds: new Set(['hu0', 'hu1']),
    });

    expect(maxBlindPayload.small_blind).toBe(200);
    expect(maxBlindPayload.big_blind).toBe(400);
    expect(maxBlindPayload.pot_size).toBe(800);
    expect(maxBlindPayload.winners[0]).toMatchObject({ seat: 0, amount_won: 800 });
  });
});
