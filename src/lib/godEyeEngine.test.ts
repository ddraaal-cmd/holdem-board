import { describe, expect, it } from 'vitest';
import {
  formatBetSizeKoreanSpeech,
  formatHandNameKoreanSpeech,
  formatHoleCardsKoreanSpeech,
  formatTablePosKoreanSpeech,
} from '../../supabase/functions/analyze-god-eye/cardSpeech.ts';
import { buildRuleBasedFallbackAiJson } from '../../supabase/functions/analyze-god-eye/fallback.ts';
import {
  GeminiCommentaryError,
  SYSTEM_INSTRUCTION,
  buildGeminiPromptPayload,
  buildGeminiUserPromptText,
  buildThinkingConfigForModel,
  generateGeminiGodEyeCommentary,
  validateAndNormalizeAiJson,
} from '../../supabase/functions/analyze-god-eye/gemini.ts';
import { buildGodEyeFactsJson } from '../../supabase/functions/analyze-god-eye/scoring.ts';
import {
  DEFAULT_TTS_VOICE,
  MONTHLY_FREE_TTS_REPORT_LIMIT,
  TTS_BUCKET_NAME,
  buildGoogleTtsRequestBody,
  buildHighlightNarrationText,
  decodeBase64ToUint8Array,
  fixPokerBatchimParticles,
  formatGodEyeDisplayText,
  getUtcMonthStartIso,
  hashGodEyeText,
  mergeShortTtsChunks,
  normalizeTextForKoreanTTS,
  normalizeTextForTTS,
  numberToKoreanSino,
  preprocessNicknameForTTS,
  synthesizeAndCacheReportAudio,
  type TtsAdminClientLike,
} from '../../supabase/functions/analyze-god-eye/tts.ts';
import {
  formatGodEyeDisplayText as clientFormatGodEyeDisplayText,
  hashGodEyeText as clientHashGodEyeText,
  makeGodEyeAudioCacheKey,
} from './godEyeText';
import type {
  GodEyeAiJson,
  MatchHandLogDbRow,
  RoomPlayerStandingInput,
} from '../../supabase/functions/analyze-god-eye/types.ts';

const ROOM_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const STANDINGS: RoomPlayerStandingInput[] = [
  { seat_index: 0, nickname: '주성이', is_bot: false, finish_rank: 1, lp_delta: 28 },
  { seat_index: 1, nickname: '한강샤크', is_bot: true, finish_rank: 2, lp_delta: null },
  { seat_index: 2, nickname: '여의도직장인', is_bot: true, finish_rank: 3, lp_delta: null },
];

function makeSampleHandLogs(): MatchHandLogDbRow[] {
  return [
    // Hand 1: Pure BB Walk (MUST be excluded)
    {
      room_id: ROOM_ID,
      hand_no: 1,
      is_bb_walk: true,
      is_showdown: false,
      has_human_participation: false,
      pot_size: 10,
      small_blind: 5,
      big_blind: 10,
      board_cards: [],
      winners: [{ seat: 2, user_id: null, nickname: '여의도직장인', is_bot: true, amount_won: 10, uncalled_refund: 5, total_return: 15 }],
      ice_heart_snipe_seats: [],
      players_snapshot: [
        { seat: 0, user_id: 'u-1', nickname: '주성이', is_bot: false, table_pos: 'BTN', starting_chips: 1000, ending_chips: 1000, chip_delta: 0, hole_cards: ['4c', '9d'], folded_street: 'preflop', final_hand_rank: null, final_hand_name: null, is_winner: false },
        { seat: 1, user_id: null, nickname: '한강샤크', is_bot: true, table_pos: 'SB', starting_chips: 1000, ending_chips: 995, chip_delta: -5, hole_cards: ['2s', '8h'], folded_street: 'preflop', final_hand_rank: null, final_hand_name: null, is_winner: false },
        { seat: 2, user_id: null, nickname: '여의도직장인', is_bot: true, table_pos: 'BB', starting_chips: 1000, ending_chips: 1005, chip_delta: 5, hole_cards: ['Jc', '3d'], folded_street: null, final_hand_rank: null, final_hand_name: null, is_winner: true },
      ],
      actions_timeline: [
        { street: 'preflop', seat: 0, action: 'fold', amount: 0, pot_before: 15, pot_ratio_pct: 0, is_all_in: false },
        { street: 'preflop', seat: 1, action: 'fold', amount: 0, pot_before: 15, pot_ratio_pct: 0, is_all_in: false },
      ],
    },
    // Hand 2: BLUFF_SHOCK (human bluffs river with 7-2o high card, villain folds Two Pair -> BOTH hidden!)
    {
      room_id: ROOM_ID,
      hand_no: 2,
      is_bb_walk: false,
      is_showdown: false,
      has_human_participation: true,
      pot_size: 420,
      small_blind: 5,
      big_blind: 10,
      board_cards: ['As', 'Kd', '9c', '4h', 'Jh'],
      winners: [{ seat: 0, user_id: 'u-1', nickname: '주성이', is_bot: false, amount_won: 420, uncalled_refund: 240, total_return: 660 }],
      ice_heart_snipe_seats: [],
      players_snapshot: [
        { seat: 0, user_id: 'u-1', nickname: '주성이', is_bot: false, table_pos: 'BTN', starting_chips: 1000, ending_chips: 1210, chip_delta: 210, hole_cards: ['7s', '2d'], folded_street: null, final_hand_rank: 0, final_hand_name: '하이카드 (A)', is_winner: true },
        { seat: 1, user_id: null, nickname: '한강샤크', is_bot: true, table_pos: 'BB', starting_chips: 1000, ending_chips: 790, chip_delta: -210, hole_cards: ['Ad', '9h'], folded_street: 'river', final_hand_rank: 2, final_hand_name: '투페어 (A, 9)', is_winner: false },
      ],
      actions_timeline: [
        { street: 'flop', seat: 0, action: 'bet', amount: 80, pot_before: 100, pot_ratio_pct: 80, is_all_in: false },
        { street: 'flop', seat: 1, action: 'call', amount: 80, pot_before: 180, pot_ratio_pct: 44, is_all_in: false },
        { street: 'river', seat: 0, action: 'bet', amount: 240, pot_before: 260, pot_ratio_pct: 92, is_all_in: false },
        { street: 'river', seat: 1, action: 'fold', amount: 0, pot_before: 500, pot_ratio_pct: 0, is_all_in: false },
      ],
    },
    // Hand 3: ICE_HEART_SNIPE (human snipes after 3 consecutive preflop folds)
    {
      room_id: ROOM_ID,
      hand_no: 3,
      is_bb_walk: false,
      is_showdown: true,
      has_human_participation: true,
      pot_size: 320,
      small_blind: 5,
      big_blind: 10,
      board_cards: ['Qh', '8s', '3d', '2c', 'Kd'],
      winners: [{ seat: 0, user_id: 'u-1', nickname: '주성이', is_bot: false, amount_won: 320, uncalled_refund: 0, total_return: 320 }],
      ice_heart_snipe_seats: [0],
      players_snapshot: [
        { seat: 0, user_id: 'u-1', nickname: '주성이', is_bot: false, table_pos: 'CO', starting_chips: 1210, ending_chips: 1370, chip_delta: 160, hole_cards: ['As', 'Ah'], folded_street: null, final_hand_rank: 1, final_hand_name: '원페어 (A)', is_winner: true },
        { seat: 2, user_id: null, nickname: '여의도직장인', is_bot: true, table_pos: 'BB', starting_chips: 1005, ending_chips: 845, chip_delta: -160, hole_cards: ['Qc', 'Js'], folded_street: null, final_hand_rank: 1, final_hand_name: '원페어 (Q)', is_winner: false },
      ],
      actions_timeline: [
        { street: 'preflop', seat: 0, action: 'raise', amount: 40, pot_before: 15, pot_ratio_pct: 267, is_all_in: false },
        { street: 'river', seat: 0, action: 'bet', amount: 120, pot_before: 200, pot_ratio_pct: 60, is_all_in: false },
        { street: 'river', seat: 2, action: 'call', amount: 120, pot_before: 320, pot_ratio_pct: 38, is_all_in: false },
      ],
    },
    // Hand 4: COOLER_REVERSAL (River comeback: villain led on turn with KK, hero spiked River Ace for set!)
    {
      room_id: ROOM_ID,
      hand_no: 4,
      is_bb_walk: false,
      is_showdown: true,
      has_human_participation: true,
      pot_size: 900,
      small_blind: 10,
      big_blind: 20,
      board_cards: ['Kh', '9s', '5d', '2c', 'Ad'],
      winners: [{ seat: 0, user_id: 'u-1', nickname: '주성이', is_bot: false, amount_won: 900, uncalled_refund: 0, total_return: 900 }],
      ice_heart_snipe_seats: [],
      players_snapshot: [
        { seat: 0, user_id: 'u-1', nickname: '주성이', is_bot: false, table_pos: 'BTN', starting_chips: 1370, ending_chips: 1820, chip_delta: 450, hole_cards: ['As', 'Ac'], folded_street: null, final_hand_rank: 3, final_hand_name: '트리플 (A)', is_winner: true },
        { seat: 1, user_id: null, nickname: '한강샤크', is_bot: true, table_pos: 'BB', starting_chips: 790, ending_chips: 340, chip_delta: -450, hole_cards: ['Kd', 'Ks'], folded_street: null, final_hand_rank: 3, final_hand_name: '트리플 (K)', is_winner: false },
      ],
      actions_timeline: [
        { street: 'turn', seat: 1, action: 'bet', amount: 200, pot_before: 300, pot_ratio_pct: 67, is_all_in: false },
        { street: 'turn', seat: 0, action: 'call', amount: 200, pot_before: 500, pot_ratio_pct: 40, is_all_in: false },
        { street: 'river', seat: 0, action: 'bet', amount: 200, pot_before: 700, pot_ratio_pct: 29, is_all_in: false },
        { street: 'river', seat: 1, action: 'call', amount: 200, pot_before: 900, pot_ratio_pct: 22, is_all_in: false },
      ],
    },
    // Hand 5: ALLIN_CLASH + Elimination (human busts villain all-in)
    {
      room_id: ROOM_ID,
      hand_no: 5,
      is_bb_walk: false,
      is_showdown: true,
      has_human_participation: true,
      pot_size: 680,
      small_blind: 10,
      big_blind: 20,
      board_cards: ['Tc', '8d', '4s', '2h', '9c'],
      winners: [{ seat: 0, user_id: 'u-1', nickname: '주성이', is_bot: false, amount_won: 680, uncalled_refund: 0, total_return: 680 }],
      ice_heart_snipe_seats: [],
      players_snapshot: [
        { seat: 0, user_id: 'u-1', nickname: '주성이', is_bot: false, table_pos: 'BTN', starting_chips: 1820, ending_chips: 2160, chip_delta: 340, hole_cards: ['Qd', 'Qs'], folded_street: null, final_hand_rank: 1, final_hand_name: '원페어 (Q)', is_winner: true },
        { seat: 1, user_id: null, nickname: '한강샤크', is_bot: true, table_pos: 'BB', starting_chips: 340, ending_chips: 0, chip_delta: -340, hole_cards: ['Ah', 'Js'], folded_street: null, final_hand_rank: 0, final_hand_name: '하이카드 (A)', is_winner: false },
      ],
      actions_timeline: [
        { street: 'preflop', seat: 1, action: 'all_in', amount: 340, pot_before: 30, pot_ratio_pct: 1133, is_all_in: true },
        { street: 'preflop', seat: 0, action: 'call', amount: 340, pot_before: 370, pot_ratio_pct: 92, is_all_in: false },
      ],
    },
    // Hand 6: Bot-only medium pot (MUST rank below human highlights)
    {
      room_id: ROOM_ID,
      hand_no: 6,
      is_bb_walk: false,
      is_showdown: true,
      has_human_participation: false,
      pot_size: 200,
      small_blind: 10,
      big_blind: 20,
      board_cards: ['3c', '6d', '9s', 'Jc', '2h'],
      winners: [{ seat: 2, user_id: null, nickname: '여의도직장인', is_bot: true, amount_won: 200, uncalled_refund: 0, total_return: 200 }],
      ice_heart_snipe_seats: [],
      players_snapshot: [
        { seat: 0, user_id: 'u-1', nickname: '주성이', is_bot: false, table_pos: 'BTN', starting_chips: 2160, ending_chips: 2160, chip_delta: 0, hole_cards: ['5c', '2d'], folded_street: 'preflop', final_hand_rank: null, final_hand_name: null, is_winner: false },
        { seat: 1, user_id: null, nickname: '한강샤크', is_bot: true, table_pos: 'SB', starting_chips: 400, ending_chips: 300, chip_delta: -100, hole_cards: ['Kc', '7d'], folded_street: null, final_hand_rank: 0, final_hand_name: '하이카드 (K)', is_winner: false },
        { seat: 2, user_id: null, nickname: '여의도직장인', is_bot: true, table_pos: 'BB', starting_chips: 845, ending_chips: 945, chip_delta: 100, hole_cards: ['Jd', '8s'], folded_street: null, final_hand_rank: 1, final_hand_name: '원페어 (J)', is_winner: true },
      ],
      actions_timeline: [
        { street: 'preflop', seat: 0, action: 'fold', amount: 0, pot_before: 30, pot_ratio_pct: 0, is_all_in: false },
        { street: 'flop', seat: 2, action: 'bet', amount: 80, pot_before: 40, pot_ratio_pct: 200, is_all_in: false },
        { street: 'flop', seat: 1, action: 'call', amount: 80, pot_before: 120, pot_ratio_pct: 67, is_all_in: false },
      ],
    },
  ];
}

describe('Step 4-2: Deterministic Highlight Scoring, Rule-Based Fallback & Gemini Engine', () => {
  it('scores hands deterministically, filters BB walks, tags hidden peel targets, and picks diverse top 4 human highlights', () => {
    const logs = makeSampleHandLogs();
    const factsA = buildGodEyeFactsJson({
      roomId: ROOM_ID,
      matchType: 'ranked',
      handLogs: logs,
      players: STANDINGS,
    });
    const factsB = buildGodEyeFactsJson({
      roomId: ROOM_ID,
      matchType: 'ranked',
      handLogs: logs,
      players: STANDINGS,
    });

    // Strictly deterministic
    expect(factsA).toEqual(factsB);

    // Match summary excludes BB walk in `valid_hands`
    expect(factsA.match_summary.total_hands).toBe(6);
    expect(factsA.match_summary.valid_hands).toBe(5);
    expect(factsA.match_summary.biggest_pot_hand_no).toBe(4);
    expect(factsA.match_summary.players[0]).toMatchObject({
      nickname: '주성이',
      final_rank: 1,
      lp_delta: 28,
      starting_chips: 1000,
      final_chips: 2160,
      chip_delta: 1160,
    });
    expect(factsA.match_summary.players[1]).toMatchObject({
      nickname: '한강샤크',
      final_rank: 2,
      starting_chips: 1000,
      final_chips: 300,
      chip_delta: -700,
    });

    // Selects base 3 (`is_bonus: false`) + 4th super-special bonus (`is_bonus: true`)
    expect(factsA.highlights).toHaveLength(4);
    expect(factsA.highlights.map((h) => h.highlight_id)).toEqual(['h1', 'h2', 'h3', 'h4']);
    expect(factsA.highlights.map((h) => h.is_bonus)).toEqual([false, false, false, true]);
    const selectedHandNos = factsA.highlights.map((h) => h.hand_no).sort((a, b) => a - b);
    expect(selectedHandNos).toEqual([2, 3, 4, 5]);

    const categories = new Set(factsA.highlights.map((h) => h.category_code));
    expect(categories.has('BLUFF_SHOCK')).toBe(true);
    expect(categories.has('ICE_HEART_SNIPE')).toBe(true);
    expect(categories.has('COOLER_REVERSAL')).toBe(true);
    expect(categories.has('ALLIN_CLASH')).toBe(true);

    // Non-showdown bluff hand (#2): BOTH hero and villain peel targets MUST be `was_hidden_in_game: true`
    const bluff = factsA.highlights.find((h) => h.hand_no === 2)!;
    expect(bluff.peel_targets.length).toBeGreaterThanOrEqual(2);
    expect(bluff.peel_targets.every((pt) => pt.was_hidden_in_game === true)).toBe(true);

    // Showdown hand (#4): contenders were revealed in-game -> `was_hidden_in_game: false`
    const cooler = factsA.highlights.find((h) => h.hand_no === 4)!;
    expect(cooler.peel_targets.every((pt) => pt.was_hidden_in_game === false)).toBe(true);

    // Throws INSUFFICIENT_HANDS when fewer than 3 non-BB-walk hands exist
    expect(() =>
      buildGodEyeFactsJson({
        roomId: ROOM_ID,
        matchType: 'friendly',
        handLogs: logs.slice(0, 3), // 1 BB walk + 2 valid = only 2 valid
        players: STANDINGS,
      }),
    ).toThrow('INSUFFICIENT_HANDS');
  });

  it('builds rule-based fallback commentary in Korean caster speech with zero symbols, zero abbreviations, zero bots & spoiler-free teasers', () => {
    // 1. Direct unit tests for Korean card/hand/pos/bet narration helper
    expect(formatHoleCardsKoreanSpeech(['As', 'Ad'])).toBe('에이스 포켓');
    expect(formatHoleCardsKoreanSpeech(['Ks', 'Kd'])).toBe('킹 포켓');
    expect(formatHoleCardsKoreanSpeech(['Qc', 'Qh'])).toBe('퀸 포켓');
    expect(formatHoleCardsKoreanSpeech(['Js', 'Jd'])).toBe('잭 포켓');
    expect(formatHoleCardsKoreanSpeech(['Ts', 'Td'])).toBe('텐 포켓');
    expect(formatHoleCardsKoreanSpeech(['9s', '9d'])).toBe('9 포켓');
    expect(formatHoleCardsKoreanSpeech(['2c', '2h'])).toBe('2 포켓');
    expect(formatHoleCardsKoreanSpeech(['Ks', 'As'])).toBe('같은 무늬 에이스-킹');
    expect(formatHoleCardsKoreanSpeech(['Kd', 'As'])).toBe('에이스-킹');
    expect(formatHoleCardsKoreanSpeech(['7s', '2d'])).toBe('최악의 패 7-2');
    expect(formatHoleCardsKoreanSpeech(['7s', '2s'])).toBe('같은 무늬 7-2');

    expect(formatHandNameKoreanSpeech('원페어 (A)')).toBe('에이스 원페어');
    expect(formatHandNameKoreanSpeech('투페어 (A, 9)')).toBe('에이스와 9 투페어');
    expect(formatHandNameKoreanSpeech('트리플 (K)')).toBe('킹 트리플');
    expect(formatHandNameKoreanSpeech('스트레이트 (J 하이)')).toBe('잭 하이 스트레이트');
    expect(formatTablePosKoreanSpeech('UTG')).toBe('맨 앞자리');
    expect(formatTablePosKoreanSpeech('BTN')).toBe('가장 유리한 마지막 차례');
    expect(formatTablePosKoreanSpeech('BB')).toBe('기본 판돈을 낸 자리');
    expect(formatBetSizeKoreanSpeech(120, false)).toBe('판돈보다 훨씬 큰 승부수');
    expect(formatBetSizeKoreanSpeech(40, true)).toBe('남은 칩을 전부 건 올인');

    const facts = buildGodEyeFactsJson({
      roomId: ROOM_ID,
      matchType: 'ranked',
      handLogs: makeSampleHandLogs(),
      players: STANDINGS,
    });

    // 2. Prompt payload sent to Gemini strips `is_bot` and raw position abbreviations
    const promptJson = JSON.stringify(buildGeminiPromptPayload(facts));
    expect(promptJson).not.toContain('is_bot');
    expect(promptJson).not.toMatch(/"(UTG|BTN|SB|BB|CO|MP)"/);
    expect(promptJson).toContain('최악의 패 7-2');
    expect(promptJson).toContain('킹 포켓');

    // 3. System prompt enforces all caster/voice-actor narration principles & forbids hole-card hyphens
    expect(SYSTEM_INSTRUCTION).toContain('킹 포켓');
    expect(SYSTEM_INSTRUCTION).toContain('포지션 약어 금지');
    expect(SYSTEM_INSTRUCTION).toContain('봇 언급 금지');
    expect(SYSTEM_INSTRUCTION).toContain('spoiler_teaser');
    expect(SYSTEM_INSTRUCTION).toContain('에잇 포 패');
    expect(SYSTEM_INSTRUCTION).toContain('에이스 텐');
    expect(SYSTEM_INSTRUCTION).toContain('한국어 받침 조사 정확성');
    expect(SYSTEM_INSTRUCTION).toContain('단독 감탄사');

    // 4. Rule-based fallback commentary passes strict caster-speech audit
    const fb = buildRuleBasedFallbackAiJson(facts, 'RATE_LIMITED');
    expect(fb.is_fallback).toBe(true);
    expect(fb.fallback_reason).toBe('RATE_LIMITED');
    expect(fb.match_headline.length).toBeGreaterThan(5);
    expect(fb.match_one_liner.length).toBeGreaterThan(10);
    expect(fb.highlights).toHaveLength(facts.highlights.length);

    // Passes the exact same strict validator as real Gemini responses
    const normalized = validateAndNormalizeAiJson(fb, facts);
    expect(normalized.highlights.map((h) => h.highlight_id)).toEqual(['h1', 'h2', 'h3', 'h4']);

    const allText = [
      fb.match_headline,
      fb.match_one_liner,
      ...fb.highlights.flatMap((h) => [h.witty_title, h.spoiler_teaser, h.commentary, h.mvp_reaction]),
    ].join(' ');

    // Zero poker jargon, zero card symbols/codes, zero position abbreviations, zero prose punctuation, zero bot mentions!
    expect(allText).not.toMatch(
      /\b(GTO|EV|3-Bet|4-Bet|C-Bet|ICM|VPIP|UTG|HJ|CO|BTN|SB|BB|AI|vs)\b|에쿼티|레인지|팟 오즈|스퀴즈|블로커|폴라라이즈드|넛 어드밴티지|봇|컴퓨터/i,
    );
    expect(allText).not.toMatch(/[♠♥♦♣()\/]|->|\d+\.\d+|\b[2-9TJQKA][shdc]\b|\b(AKs|72o)\b/);

    // Contains natural Korean caster card speech
    expect(allText).toContain('최악의 패 7-2');
    expect(allText).toContain('에이스 포켓');
    expect(allText).toContain('킹 포켓');
    expect(allText).toContain('퀸 포켓');

    // Spoiler-free teasers: never leak hole card names or suits before peeling
    for (const h of fb.highlights) {
      expect(h.spoiler_teaser).not.toMatch(/[♠♥♦♣]|포켓|7-2|에이스-|킹-|퀸-|원페어|투페어|트리플/);
    }
  });

  it('selects strictly one thinking parameter per model family and handles Gemini 429, thought parts & timeouts cleanly', async () => {
    // Never send thinkingLevel and thinkingBudget together!
    const gemini3Cfg = buildThinkingConfigForModel('gemini-3-flash-preview');
    expect(gemini3Cfg).toEqual({ thinkingLevel: 'HIGH' });
    expect('thinkingBudget' in gemini3Cfg).toBe(false);

    const gemini25Cfg = buildThinkingConfigForModel('gemini-2.5-flash');
    expect(gemini25Cfg).toEqual({ thinkingBudget: 8192 });
    expect('thinkingLevel' in gemini25Cfg).toBe(false);

    const facts = buildGodEyeFactsJson({
      roomId: ROOM_ID,
      matchType: 'ranked',
      handLogs: makeSampleHandLogs(),
      players: STANDINGS,
    });

    // 1. Filters out internal `{ thought: true }` parts and parses clean JSON
    const validResponseJson = {
      match_headline: '주성이의 강심장 대역전 우승!',
      match_one_liner: '뻥카부터 얼음심장 저격까지 쉴 틈 없는 명승부였네요.',
      highlights: facts.highlights.map((h) => ({
        highlight_id: h.highlight_id,
        witty_title: `${h.hand_no}핸드 명장면`,
        spoiler_teaser: '과연 숨겨진 패는 무엇이었을까요?',
        commentary: `${h.hero.nickname}의 과감한 승부가 통했습니다.`,
        mvp_reaction: '명장면 탄생',
      })),
    };

    const okResult = await generateGeminiGodEyeCommentary(facts, {
      apiKey: 'test-key',
      model: 'gemini-3-flash-preview',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { thought: true, text: 'Internal chain of thought...' },
                    { text: JSON.stringify(validResponseJson) },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
    });
    expect(okResult.modelUsed).toBe('gemini-3-flash-preview');
    expect(okResult.aiJson.highlights).toHaveLength(4);

    // 2. HTTP 429 classifies strictly as RATE_LIMITED
    await expect(
      generateGeminiGodEyeCommentary(facts, {
        apiKey: 'test-key',
        fetchImpl: (async () => new Response('quota exceeded', { status: 429 })) as typeof fetch,
      }),
    ).rejects.toMatchObject({
      name: 'GeminiCommentaryError',
      fallbackReason: 'RATE_LIMITED',
      httpStatus: 429,
    });

    // 3. AbortError classifies strictly as TIMEOUT
    await expect(
      generateGeminiGodEyeCommentary(facts, {
        apiKey: 'test-key',
        fetchImpl: (async () => {
          const abortErr = new Error('aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        }) as typeof fetch,
      }),
    ).rejects.toMatchObject({
      name: 'GeminiCommentaryError',
      fallbackReason: 'TIMEOUT',
    });

    // 4. Missing API key classifies cleanly as UNAVAILABLE
    await expect(
      generateGeminiGodEyeCommentary(facts, { apiKey: '' }),
    ).rejects.toBeInstanceOf(GeminiCommentaryError);
  });

  it('Step 4-4: returns strictly 3 base highlights unless 4th candidate satisfies super-special bonus criteria', () => {
    const baseLogs = makeSampleHandLogs();

    // Replace Hand #5 (big all-in bust) with a routine small-pot showdown (no bonus trigger!)
    const ordinaryLogs: MatchHandLogDbRow[] = baseLogs.map((h) =>
      h.hand_no === 5
        ? {
            ...h,
            pot_size: 160,
            small_blind: 10,
            big_blind: 20,
            players_snapshot: [
              { seat: 0, user_id: 'u-1', nickname: '주성이', is_bot: false, table_pos: 'BTN', starting_chips: 1820, ending_chips: 1900, chip_delta: 80, hole_cards: ['Qd', 'Js'], folded_street: null, final_hand_rank: 1, final_hand_name: '원페어 (Q)', is_winner: true },
              { seat: 1, user_id: null, nickname: '한강샤크', is_bot: true, table_pos: 'BB', starting_chips: 400, ending_chips: 320, chip_delta: -80, hole_cards: ['Ah', '9s'], folded_street: null, final_hand_rank: 0, final_hand_name: '하이카드 (A)', is_winner: false },
            ],
            actions_timeline: [
              { street: 'flop', seat: 0, action: 'bet', amount: 60, pot_before: 40, pot_ratio_pct: 150, is_all_in: false },
              { street: 'flop', seat: 1, action: 'call', amount: 60, pot_before: 100, pot_ratio_pct: 60, is_all_in: false },
            ],
          }
        : h,
    );

    const threeOnly = buildGodEyeFactsJson({
      roomId: ROOM_ID,
      matchType: 'ranked',
      handLogs: ordinaryLogs,
      players: STANDINGS,
    });

    expect(threeOnly.highlights).toHaveLength(3);
    expect(threeOnly.highlights.map((h) => h.highlight_id)).toEqual(['h1', 'h2', 'h3']);
    expect(threeOnly.highlights.every((h) => h.is_bonus === false)).toBe(true);

    // Upgrade Hand #5 to a 3-way all-in with 2 simultaneous busts -> MUST unlock 4th bonus highlight!
    const multiAllInLogs: MatchHandLogDbRow[] = ordinaryLogs.map((h) =>
      h.hand_no === 5
        ? {
            ...h,
            pot_size: 420,
            players_snapshot: [
              { seat: 0, user_id: 'u-1', nickname: '주성이', is_bot: false, table_pos: 'BTN', starting_chips: 1000, ending_chips: 1280, chip_delta: 280, hole_cards: ['Kd', 'Ks'], folded_street: null, final_hand_rank: 6, final_hand_name: '풀하우스 (K)', is_winner: true },
              { seat: 1, user_id: null, nickname: '한강샤크', is_bot: true, table_pos: 'SB', starting_chips: 140, ending_chips: 0, chip_delta: -140, hole_cards: ['Ah', 'Qs'], folded_street: null, final_hand_rank: 1, final_hand_name: '원페어 (A)', is_winner: false },
              { seat: 2, user_id: null, nickname: '여의도직장인', is_bot: true, table_pos: 'BB', starting_chips: 140, ending_chips: 0, chip_delta: -140, hole_cards: ['Jh', 'Jd'], folded_street: null, final_hand_rank: 1, final_hand_name: '원페어 (J)', is_winner: false },
            ],
            actions_timeline: [
              { street: 'preflop', seat: 1, action: 'all_in', amount: 140, pot_before: 30, pot_ratio_pct: 467, is_all_in: true },
              { street: 'preflop', seat: 2, action: 'all_in', amount: 140, pot_before: 170, pot_ratio_pct: 82, is_all_in: true },
              { street: 'preflop', seat: 0, action: 'all_in', amount: 140, pot_before: 310, pot_ratio_pct: 45, is_all_in: true },
            ],
          }
        : h,
    );

    const fourWithBonus = buildGodEyeFactsJson({
      roomId: ROOM_ID,
      matchType: 'ranked',
      handLogs: multiAllInLogs,
      players: STANDINGS,
    });

    expect(fourWithBonus.highlights).toHaveLength(4);
    expect(fourWithBonus.highlights.map((h) => h.is_bonus)).toEqual([false, false, false, true]);
  });

  it('Step 4-4: builds Chirp 3 HD Leda TTS payload strictly without pitch, caches MP3s in parallel, and handles missing key/partial errors cleanly', async () => {
    // 1. Plain narration text joins title + commentary and normalizes into pure spoken Korean
    expect(
      buildHighlightNarrationText({
        witty_title: '🔥 7-2 배짱 뻥카',
        commentary: '주성이가 판돈 2,040칩을 끝까지 밀어붙여 가져갔습니다.',
      }),
    ).toBe('세븐 투 배짱 뻥카. 주성이가 판돈 이천사십 칩을 끝까지 밀어붙여 가져갔습니다.');

    // 2. Request body strictly omits `pitch` and uses plain `input.text` + Leda voice
    const reqBody = buildGoogleTtsRequestBody('테스트 대본입니다.');
    expect(reqBody).toEqual({
      input: { text: '테스트 대본입니다.' },
      voice: { languageCode: 'ko-KR', name: DEFAULT_TTS_VOICE },
      audioConfig: { audioEncoding: 'MP3' },
    });
    expect('pitch' in reqBody.audioConfig).toBe(false);
    expect('ssml' in reqBody.input).toBe(false);

    // 3. Base64 decode produces exact bytes
    const decoded = decodeBase64ToUint8Array(btoa('ID3-MP3-TEST'));
    expect(new TextDecoder().decode(decoded)).toBe('ID3-MP3-TEST');

    const sampleAiJson: GodEyeAiJson = {
      match_headline: '명승부 요약',
      match_one_liner: '끝까지 손에 땀을 쥔 한 판이었네요.',
      highlights: [
        { highlight_id: 'h1', witty_title: '첫 장면', spoiler_teaser: '티저 1', commentary: '첫 번째 해설입니다.', mvp_reaction: '최고' },
        { highlight_id: 'h2', witty_title: '둘째 장면', spoiler_teaser: '티저 2', commentary: '두 번째 해설입니다.', mvp_reaction: '대박' },
        { highlight_id: 'h3', witty_title: '셋째 장면', spoiler_teaser: '티저 3', commentary: '세 번째 해설입니다.', mvp_reaction: '짜릿' },
      ],
    };

    const makeMockAdmin = (monthlyReadyCount = 0) => {
      const uploaded: Array<{ bucket: string; path: string; bytesLen: number; contentType?: string; upsert?: boolean }> = [];
      const dbUpdates: Array<Record<string, unknown>> = [];
      const countFilters: Array<{ op: string; col: string; val: unknown }> = [];

      const client: TtsAdminClientLike = {
        from: () => ({
          select: () => {
            const chain = {
              eq: (col: string, val: unknown) => {
                countFilters.push({ op: 'eq', col, val });
                return chain;
              },
              gte: (col: string, val: unknown) => {
                countFilters.push({ op: 'gte', col, val });
                return chain;
              },
              then: (resolve: (v: { count: number; error: null }) => void) =>
                resolve({ count: monthlyReadyCount, error: null }),
            };
            return chain;
          },
          update: (payload: Record<string, unknown>) => {
            dbUpdates.push(payload);
            const chain = {
              eq: () => chain,
              then: (resolve: (v: { error: null }) => void) => resolve({ error: null }),
            };
            return chain;
          },
        }),
        storage: {
          from: (bucketId: string) => ({
            upload: async (path: string, bytes: Uint8Array, opts?: { upsert?: boolean; contentType?: string }) => {
              uploaded.push({
                bucket: bucketId,
                path,
                bytesLen: bytes.byteLength,
                contentType: opts?.contentType,
                upsert: opts?.upsert,
              });
              return { data: { path }, error: null };
            },
          }),
        },
      };

      return { client, uploaded, dbUpdates, countFilters };
    };

    // 4. Missing API key immediately marks `unavailable` with 0 fetch/upload calls
    const missingMock = makeMockAdmin(0);
    const missingRes = await synthesizeAndCacheReportAudio(missingMock.client, ROOM_ID, sampleAiJson, {
      apiKey: '',
    });
    expect(missingRes).toEqual({ audio_status: 'unavailable', audio_paths: null });
    expect(missingMock.uploaded).toHaveLength(0);
    expect(missingMock.dbUpdates[0]?.audio_status).toBe('unavailable');

    // 5. Monthly 0-KRW free-tier cap (>= 1,200 ready reports in current UTC month):
    //    blocks Google TTS API completely and immediately sets `audio_status = 'unavailable'`
    const fixedNow = new Date('2026-12-30T18:05:00.000Z');
    expect(getUtcMonthStartIso(fixedNow)).toBe('2026-12-01T00:00:00.000Z');
    expect(MONTHLY_FREE_TTS_REPORT_LIMIT).toBe(1200);

    const cappedMock = makeMockAdmin(1200);
    let cappedFetchCalls = 0;
    const cappedRes = await synthesizeAndCacheReportAudio(cappedMock.client, ROOM_ID, sampleAiJson, {
      apiKey: 'fake-tts-key',
      now: fixedNow,
      fetchImpl: (async () => {
        cappedFetchCalls += 1;
        return new Response(JSON.stringify({ audioContent: btoa('SHOULD_NOT_RUN') }), { status: 200 });
      }) as typeof fetch,
    });
    expect(cappedRes).toEqual({ audio_status: 'unavailable', audio_paths: null });
    expect(cappedFetchCalls).toBe(0);
    expect(cappedMock.uploaded).toHaveLength(0);
    expect(cappedMock.dbUpdates[0]?.audio_status).toBe('unavailable');
    expect(cappedMock.countFilters).toEqual([
      { op: 'eq', col: 'audio_status', val: 'ready' },
      { op: 'gte', col: 'updated_at', val: '2026-12-01T00:00:00.000Z' },
    ]);

    // 6. Below monthly cap (1,199 < 1,200): allows TTS synthesis; partial failure still saves successful MP3s
    const partialMock = makeMockAdmin(1199);
    const capturedBodies: Array<Record<string, unknown>> = [];
    let callIdx = 0;
    const partialRes = await synthesizeAndCacheReportAudio(partialMock.client, ROOM_ID, sampleAiJson, {
      apiKey: 'fake-tts-key',
      now: fixedNow,
      fetchImpl: (async (_url, init) => {
        callIdx += 1;
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        capturedBodies.push(parsed);
        if (callIdx === 2) {
          return new Response('rate limit', { status: 429 });
        }
        return new Response(JSON.stringify({ audioContent: btoa('FAKE_MP3_BYTES') }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });

    const expectedH1Hash = hashGodEyeText(buildHighlightNarrationText(sampleAiJson.highlights[0]));
    const expectedH3Hash = hashGodEyeText(buildHighlightNarrationText(sampleAiJson.highlights[2]));
    expect(partialRes.audio_status).toBe('ready');
    expect(partialRes.audio_paths).toEqual({
      h1: `${ROOM_ID}/h1_${expectedH1Hash}.mp3`,
      h3: `${ROOM_ID}/h3_${expectedH3Hash}.mp3`,
    });
    expect(partialMock.uploaded).toHaveLength(2);
    expect(partialMock.uploaded.every((u) => u.bucket === TTS_BUCKET_NAME && u.upsert === true && u.contentType === 'audio/mpeg')).toBe(true);
    // Double-check NONE of the actual HTTP request bodies included `pitch`
    expect(capturedBodies.every((b) => !('pitch' in ((b.audioConfig as Record<string, unknown>) ?? {})))).toBe(true);
  });

  it('Step 4-4.2: runs Step 0 -> Step 7 deterministic Korean TTS pipeline across all 10 mandatory sentences & edge cases', () => {
    // 1. Sino-Korean numeral converter
    expect(numberToKoreanSino(0)).toBe('영');
    expect(numberToKoreanSino(1040)).toBe('천사십');
    expect(numberToKoreanSino(2040)).toBe('이천사십');
    expect(numberToKoreanSino(2735)).toBe('이천칠백삼십오');
    expect(numberToKoreanSino(10500)).toBe('만 오백');
    expect(numberToKoreanSino(120000)).toBe('십이만');

    // 2. All 10 mandatory end-to-end verification sentences (with unified English poker card ranks)
    expect(
      normalizeTextForKoreanTTS('주성이2 님이 10-9로 10과 9 투페어를 맞추며 사고를 쳤습니다!'),
    ).toBe('주성이2 님이 텐 나인 패로, 텐과 구 투페어를 맞추며 사고를 쳤습니다!');

    expect(normalizeTextForKoreanTTS('패 8-4로 판돈 2,040칩을 가져갑니다!')).toBe(
      '패 에이트 포로, 판돈 이천사십 칩을 가져갑니다!',
    );

    expect(normalizeTextForKoreanTTS('8-3으로 체크-레이즈 올-인을 밀어붙였습니다!')).toBe(
      '에이트 쓰리 패로, 체크 레이즈 올인을 밀어붙였습니다!',
    );

    expect(normalizeTextForKoreanTTS('플랍 10-9-4 보드에서 2/3 팟을 베팅합니다.')).toBe(
      '플랍 텐 나인 포 보드에서 삼 분의 이 팟을 베팅합니다.',
    );

    expect(
      normalizeTextForKoreanTTS('블라인드 50/100, 1:1 헤즈-업 상황에서 2,735칩을 걸었습니다.'),
    ).toBe('블라인드 오십 대 백, 일 대 일 헤즈업 상황에서 이천칠백삼십오 칩을 걸었습니다.');

    expect(normalizeTextForKoreanTTS('포커왕99 님이 99 포켓으로 3-벳 12배를 때렸습니다.')).toBe(
      '포커왕99 님이 나인 나인 포켓으로 쓰리벳 십이배를 때렸습니다.',
    );

    expect(normalizeTextForKoreanTTS('72o로 500칩 → 2,000칩 역전극을 만들었네요!')).toBe(
      '세븐 투 오프수딧으로 오백 칩에서 이천 칩으로 역전극을 만들었네요!',
    );

    expect(normalizeTextForKoreanTTS('에이스-10과 잭-8의 맞대결, 남은 카드는 2장!')).toBe(
      '에이스 텐과 잭 에이트의 맞대결, 남은 카드는 두장!',
    );

    expect(normalizeTextForKoreanTTS('3번 핸드에서 2.5배 레이즈, 3명이 콜했습니다.')).toBe(
      '삼번 핸드에서 이점오배 레이즈, 세명이 콜했습니다.',
    );

    expect(normalizeTextForKoreanTTS('K-7 님이 K-7-2 보드에서 C-벳을 던집니다.')).toBe(
      'K-7 님이 킹 세븐 투 보드에서 씨벳을 던집니다.',
    );

    // 3. Additional edge cases: pockets, shorthands, arrow dedup, batchim harmony, stray hyphens -> space
    expect(normalizeTextForKoreanTTS('AA로 진입하고 KK 포켓과 88로 올인, 99을 들고')).toBe(
      '에이스 포켓으로 진입하고 킹 킹 포켓과 에이트 에이트로 올인, 나인 나인을 들고',
    );
    expect(normalizeTextForKoreanTTS('AKs T9s J8o A-K-Q-J 10-9을 끝.')).toBe(
      '에이스 킹 수딧 텐 나인 수딧 잭 에이트 오프수딧 에이스 킹 퀸 잭 텐 나인 패를, 끝.',
    );
    expect(normalizeTextForKoreanTTS('500칩 → 2,000칩으로 1/2 팟 3/4 지분 200/400 2:1')).toBe(
      '오백 칩에서 이천 칩으로 이 분의 일 팟 사 분의 삼 지분 이백 대 사백 이 대 일',
    );
    expect(
      normalizeTextForKoreanTTS('🔥 **3x** 레이즈 50% (20BB vs 100LP) MVP - AI~'),
    ).toBe('세배 레이즈 오십 퍼센트, 이십 비비 대 백 엘피, 엠브이피 에이아이');

    // 4. Gemini prompt explicitly forbids hyphens/slashes/colons in card/board/blind/matchup text
    expect(SYSTEM_INSTRUCTION).toContain('텐 나인 패');
    expect(SYSTEM_INSTRUCTION).toContain('킹 세븐 투 보드');
    expect(SYSTEM_INSTRUCTION).toContain('오십 대 백 블라인드');
    expect(SYSTEM_INSTRUCTION).toContain('일 대 일 대결');
  });

  it('Step 4-6: guarantees >= 2 requester highlights in BOTH solo and multiplayer, embeds Focus Player hard rule, post-validates Gemini output & isolates per-user audio paths', async () => {
    const multiStandings: RoomPlayerStandingInput[] = [
      { user_id: 'u-alice', seat_index: 0, nickname: '앨리스', is_bot: false, finish_rank: 1, lp_delta: 28 },
      { user_id: 'u-bob', seat_index: 1, nickname: '밥', is_bot: false, finish_rank: 2, lp_delta: 14 },
      { user_id: null, seat_index: 2, nickname: '샤크봇', is_bot: true, finish_rank: 3, lp_delta: null },
      { user_id: null, seat_index: 3, nickname: '루키봇', is_bot: true, finish_rank: 4, lp_delta: null },
    ];

    const makeBotMonsterHand = (handNo: number, potSize: number): MatchHandLogDbRow => ({
      room_id: ROOM_ID,
      hand_no: handNo,
      is_bb_walk: false,
      is_showdown: true,
      has_human_participation: false,
      pot_size: potSize,
      small_blind: 10,
      big_blind: 20,
      board_cards: ['Kh', 'Kd', '9s', '2c', 'Ah'],
      winners: [{ seat: 2, user_id: null, nickname: '샤크봇', is_bot: true, amount_won: potSize, uncalled_refund: 0, total_return: potSize }],
      ice_heart_snipe_seats: [],
      players_snapshot: [
        { seat: 0, user_id: 'u-alice', nickname: '앨리스', is_bot: false, table_pos: 'UTG', starting_chips: 1000, ending_chips: 1000, chip_delta: 0, hole_cards: ['7c', '3d'], folded_street: 'preflop', final_hand_rank: null, final_hand_name: null, is_winner: false },
        { seat: 1, user_id: 'u-bob', nickname: '밥', is_bot: false, table_pos: 'CO', starting_chips: 1000, ending_chips: 1000, chip_delta: 0, hole_cards: ['8c', '4d'], folded_street: 'preflop', final_hand_rank: null, final_hand_name: null, is_winner: false },
        { seat: 2, user_id: null, nickname: '샤크봇', is_bot: true, table_pos: 'BTN', starting_chips: 1200, ending_chips: 1200 + potSize / 2, chip_delta: potSize / 2, hole_cards: ['As', 'Ac'], folded_street: null, final_hand_rank: 6, final_hand_name: '풀하우스 (A)', is_winner: true },
        { seat: 3, user_id: null, nickname: '루키봇', is_bot: true, table_pos: 'BB', starting_chips: 1200, ending_chips: 1200 - potSize / 2, chip_delta: -potSize / 2, hole_cards: ['Ks', '9c'], folded_street: null, final_hand_rank: 6, final_hand_name: '풀하우스 (K)', is_winner: false },
      ],
      actions_timeline: [
        { street: 'preflop', seat: 0, action: 'fold', amount: 0, pot_before: 30, pot_ratio_pct: 0, is_all_in: false },
        { street: 'preflop', seat: 1, action: 'fold', amount: 0, pot_before: 30, pot_ratio_pct: 0, is_all_in: false },
        { street: 'river', seat: 2, action: 'all_in', amount: potSize / 2, pot_before: potSize / 2, pot_ratio_pct: 100, is_all_in: true },
        { street: 'river', seat: 3, action: 'call', amount: potSize / 2, pot_before: potSize, pot_ratio_pct: 50, is_all_in: true },
      ],
    });

    const makeHumanModestHand = (
      handNo: number,
      humanSeat: 0 | 1,
      humanUid: string,
      humanNick: string,
    ): MatchHandLogDbRow => ({
      room_id: ROOM_ID,
      hand_no: handNo,
      is_bb_walk: false,
      is_showdown: true,
      has_human_participation: true,
      pot_size: 160,
      small_blind: 10,
      big_blind: 20,
      board_cards: ['Qh', '7d', '4s', '2c', '9h'],
      winners: [{ seat: humanSeat, user_id: humanUid, nickname: humanNick, is_bot: false, amount_won: 160, uncalled_refund: 0, total_return: 160 }],
      ice_heart_snipe_seats: [],
      players_snapshot: [
        {
          seat: 0,
          user_id: 'u-alice',
          nickname: '앨리스',
          is_bot: false,
          table_pos: 'BTN',
          starting_chips: 1000,
          ending_chips: humanSeat === 0 ? 1080 : 1000,
          chip_delta: humanSeat === 0 ? 80 : 0,
          hole_cards: ['Qs', 'Jd'],
          folded_street: humanSeat === 0 ? null : 'preflop',
          final_hand_rank: humanSeat === 0 ? 1 : null,
          final_hand_name: humanSeat === 0 ? '원페어 (Q)' : null,
          is_winner: humanSeat === 0,
        },
        {
          seat: 1,
          user_id: 'u-bob',
          nickname: '밥',
          is_bot: false,
          table_pos: 'CO',
          starting_chips: 1000,
          ending_chips: humanSeat === 1 ? 1080 : 1000,
          chip_delta: humanSeat === 1 ? 80 : 0,
          hole_cards: ['Qd', 'Ts'],
          folded_street: humanSeat === 1 ? null : 'preflop',
          final_hand_rank: humanSeat === 1 ? 1 : null,
          final_hand_name: humanSeat === 1 ? '원페어 (Q)' : null,
          is_winner: humanSeat === 1,
        },
        {
          seat: 2,
          user_id: null,
          nickname: '샤크봇',
          is_bot: true,
          table_pos: 'BB',
          starting_chips: 1000,
          ending_chips: 920,
          chip_delta: -80,
          hole_cards: ['9c', '8d'],
          folded_street: null,
          final_hand_rank: 1,
          final_hand_name: '원페어 (9)',
          is_winner: false,
        },
      ],
      actions_timeline: [
        { street: 'flop', seat: humanSeat, action: 'bet', amount: 60, pot_before: 40, pot_ratio_pct: 150, is_all_in: false },
        { street: 'flop', seat: 2, action: 'call', amount: 60, pot_before: 100, pot_ratio_pct: 60, is_all_in: false },
      ],
    });

    // 3 huge bot-vs-bot monster coolers + 2 modest Alice hands + 2 modest Bob hands
    const logs: MatchHandLogDbRow[] = [
      makeBotMonsterHand(1, 1800),
      makeBotMonsterHand(2, 2000),
      makeBotMonsterHand(3, 2200),
      makeHumanModestHand(4, 0, 'u-alice', '앨리스'),
      makeHumanModestHand(5, 0, 'u-alice', '앨리스'),
      makeHumanModestHand(6, 1, 'u-bob', '밥'),
      makeHumanModestHand(7, 1, 'u-bob', '밥'),
    ];

    // 1. Multiplayer requester = Alice -> Base 3 MUST contain >= 2 Alice hands even against 2,200-chip bot coolers!
    const aliceFacts = buildGodEyeFactsJson({
      roomId: ROOM_ID,
      matchType: 'ranked',
      handLogs: logs,
      players: multiStandings,
      requesterUserId: 'u-alice',
    });
    expect(aliceFacts.match_summary.focus_player).toEqual({ seat: 0, nickname: '앨리스' });
    const aliceBase3ReqCount = aliceFacts.highlights
      .slice(0, 3)
      .filter((h) => h.requester_participated).length;
    expect(aliceBase3ReqCount).toBeGreaterThanOrEqual(2);
    expect(aliceFacts.highlights.slice(0, 3).map((h) => h.hand_no)).toEqual(
      expect.arrayContaining([4, 5]),
    );

    // 2. Multiplayer requester = Bob in the SAME room -> Base 3 MUST contain >= 2 Bob hands!
    const bobFacts = buildGodEyeFactsJson({
      roomId: ROOM_ID,
      matchType: 'ranked',
      handLogs: logs,
      players: multiStandings,
      requesterUserId: 'u-bob',
    });
    expect(bobFacts.match_summary.focus_player).toEqual({ seat: 1, nickname: '밥' });
    const bobBase3ReqCount = bobFacts.highlights
      .slice(0, 3)
      .filter((h) => h.requester_participated).length;
    expect(bobBase3ReqCount).toBeGreaterThanOrEqual(2);
    expect(bobFacts.highlights.slice(0, 3).map((h) => h.hand_no)).toEqual(
      expect.arrayContaining([6, 7]),
    );

    // 3. Exception case: requester participated in only 1 hand -> includes that 1 + 2 best table scenes
    const aliceOneHandFacts = buildGodEyeFactsJson({
      roomId: ROOM_ID,
      matchType: 'ranked',
      handLogs: [makeBotMonsterHand(1, 1800), makeBotMonsterHand(2, 2000), makeHumanModestHand(4, 0, 'u-alice', '앨리스')],
      players: multiStandings,
      requesterUserId: 'u-alice',
    });
    expect(aliceOneHandFacts.highlights.slice(0, 3).filter((h) => h.requester_participated)).toHaveLength(1);
    expect(aliceOneHandFacts.highlights.map((h) => h.hand_no)).toContain(4);

    // 4. Gemini prompt embeds Focus Player hard rule cleanly
    const promptText = buildGeminiUserPromptText(aliceFacts);
    expect(promptText).toContain('Focus Player(쿠폰 사용 요청자): 앨리스');
    expect(promptText).toContain('최소 2개 이상');

    // 5. Server post-validation repairs dropped requester highlight if Gemini omitted a requester slot
    const nonReqIds = aliceFacts.highlights
      .filter((h) => !h.requester_participated)
      .map((h) => h.highlight_id);
    const partialGeminiResponse = {
      match_headline: '앨리스의 짜릿한 승리!',
      match_one_liner: '치열한 테이블 승부였네요.',
      highlights: nonReqIds.map((id) => ({
        highlight_id: id,
        witty_title: '빅팟 승부',
        spoiler_teaser: '과연 승자는?',
        commentary: '치열한 대결이 펼쳐졌습니다.',
        mvp_reaction: '빅팟 격돌',
      })),
    };
    const repaired = validateAndNormalizeAiJson(partialGeminiResponse, aliceFacts);
    expect(repaired.highlights).toHaveLength(aliceFacts.highlights.length);
    const repairedBase3ReqCount = aliceFacts.highlights
      .slice(0, 3)
      .filter(
        (fact) =>
          fact.requester_participated &&
          repaired.highlights.some((h) => h.highlight_id === fact.highlight_id),
      ).length;
    expect(repairedBase3ReqCount).toBeGreaterThanOrEqual(2);

    // 6. Per-user Private Storage path `{roomId}/{userId}/{highlightId}.mp3`
    const uploadedPaths: string[] = [];
    const perUserMock: TtsAdminClientLike = {
      from: () => ({
        select: () => {
          const chain = {
            eq: () => chain,
            gte: () => chain,
            then: (resolve: (v: { count: number; error: null }) => void) => resolve({ count: 0, error: null }),
          };
          return chain;
        },
        update: () => {
          const chain = {
            eq: () => chain,
            then: (resolve: (v: { error: null }) => void) => resolve({ error: null }),
          };
          return chain;
        },
      }),
      storage: {
        from: () => ({
          upload: async (path: string) => {
            uploadedPaths.push(path);
            return { data: { path }, error: null };
          },
        }),
      },
    };
    const ttsRes = await synthesizeAndCacheReportAudio(perUserMock, ROOM_ID, repaired, {
      apiKey: 'fake-key',
      requesterUserId: 'u-alice',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ audioContent: btoa('MP3_OK') }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    expect(ttsRes.audio_status).toBe('ready');
    const aliceH1Hash = hashGodEyeText(buildHighlightNarrationText(repaired.highlights[0]));
    expect(uploadedPaths[0]).toBe(`${ROOM_ID}/u-alice/h1_${aliceH1Hash}.mp3`);
  });

  it('Step 4-6: normalizes compound Korean poker hand names (풀 하우스, 포 카드, 로열/스트레이트 플러시) while keeping masked nicknames untouched', () => {
    expect(normalizeTextForKoreanTTS('텐 풀하우스를 완성했습니다!')).toBe(
      '텐 풀 하우스를 완성했습니다!',
    );
    expect(normalizeTextForKoreanTTS('10 풀하우스로 완벽하게 역전했습니다!')).toBe(
      '텐 풀 하우스로 완벽하게 역전했습니다!',
    );
    expect(normalizeTextForKoreanTTS('풀하우스가 떴고 이미 띄운 풀 하우스도 깔끔합니다.')).toBe(
      '풀 하우스가 떴고 이미 띄운 풀 하우스도 깔끔합니다.',
    );
    expect(normalizeTextForKoreanTTS('풀하우스왕 님이 풀하우스로 승리했습니다!')).toBe(
      '풀하우스왕 님이 풀 하우스로 승리했습니다!',
    );
    expect(
      normalizeTextForKoreanTTS(
        '킹 포카드로 올인! 로열플러시와 스트레이트플러시, 로열스트레이트플러시까지!',
      ),
    ).toBe('킹 포 카드로 올인! 로열 플러시와 스트레이트 플러시, 로열 스트레이트 플러시까지!');
  });

  it('separates displayText vs ttsText: nickname tags/jamo/symbols, batchim safety net, exclamation strip, poker pronunciation & text-hash audio cache keys', () => {
    // 1. User sample inputs: side-by-side displayText vs ttsText
    expect(formatGodEyeDisplayText('ㅇㅇ#5235')).toBe('ㅇㅇ#5235');
    expect(normalizeTextForKoreanTTS('ㅇㅇ#5235')).toBe('이응이응');

    expect(formatGodEyeDisplayText('ㅇㅇ#5235님이 간을 보는 베팅로 압박했습니다.')).toBe(
      'ㅇㅇ#5235님이 간을 보는 베팅으로 압박했습니다.',
    );
    expect(normalizeTextForKoreanTTS('ㅇㅇ#5235님이 간을 보는 베팅로 압박했습니다.')).toBe(
      '이응이응님이 간을 보는 베팅으로 압박했습니다.',
    );

    expect(formatGodEyeDisplayText('베팅로')).toBe('베팅으로');
    expect(normalizeTextForKoreanTTS('베팅로')).toBe('베팅으로');

    expect(formatGodEyeDisplayText('와!')).toBe('와!');
    expect(normalizeTextForKoreanTTS('와!')).toBe('');
    expect(normalizeTextForKoreanTTS('와! 대단한 승부네요!!')).toBe('대단한 승부네요');

    expect(formatGodEyeDisplayText('10-9패로')).toBe('10-9패로');
    expect(normalizeTextForKoreanTTS('10-9패로')).toBe('텐 나인 패로');
    expect(normalizeTextForKoreanTTS('10-9패로 올인했습니다.')).toBe('텐 나인 패로 올인했습니다.');

    expect(formatGodEyeDisplayText('BB')).toBe('BB');
    expect(normalizeTextForKoreanTTS('BB')).toBe('비비');

    // 2. Nickname TTS preprocessing edge cases (tags, jamo, symbols)
    expect(preprocessNicknameForTTS('ㅇㅇ#5235')).toBe('이응이응');
    expect(preprocessNicknameForTTS('ㅋㅋ#9999')).toBe('키읔키읔');
    expect(preprocessNicknameForTTS('ㄱㄱ')).toBe('기역기역');
    expect(preprocessNicknameForTTS('ㅎㅇ')).toBe('히읗이응');
    expect(preprocessNicknameForTTS('***#1234')).toBe('플레이어');
    expect(preprocessNicknameForTTS('?!')).toBe('플레이어');
    expect(normalizeTextForKoreanTTS('ㅋㅋ#1234 님과 ㄱㄱ님, ㅎㅇ 님, ***#9999 님이 맞붙었습니다.')).toBe(
      '키읔키읔 님과 기역기역님, 히읗이응 님, 플레이어 님이 맞붙었습니다.',
    );
    // Does NOT strip Hand #3 (space before `#3`)
    expect(normalizeTextForKoreanTTS('Hand #3에서 승부가 갈렸습니다.')).toBe(
      'Hand 삼에서 승부가 갈렸습니다.',
    );

    // 3. Batchim safety net across all 12 requested poker terms + zero false positives
    expect(
      fixPokerBatchimParticles(
        '베팅로 올인로 턴로 프리플랍로 플랍로 팟로 칩로 스택로 블러핑로 쇼다운로 액션로 포지션로 마무리.',
      ),
    ).toBe(
      '베팅으로 올인으로 턴으로 프리플랍으로 플랍으로 팟으로 칩으로 스택으로 블러핑으로 쇼다운으로 액션으로 포지션으로 마무리.',
    );
    expect(fixPokerBatchimParticles('베팅로직과 액션로그, 프로 선수, 솔로 플레이, 칩로 님')).toBe(
      '베팅로직과 액션로그, 프로 선수, 솔로 플레이, 칩로 님',
    );
    // Fallback commentary must NEVER emit `간을 보는 베팅로` or leading `와, `
    const smallBetLogs = makeSampleHandLogs().map((h) =>
      h.hand_no === 2
        ? {
            ...h,
            actions_timeline: [
              { street: 'river' as const, seat: 0, action: 'bet' as const, amount: 20, pot_before: 200, pot_ratio_pct: 10, is_all_in: false },
              { street: 'river' as const, seat: 1, action: 'fold' as const, amount: 0, pot_before: 220, pot_ratio_pct: 0, is_all_in: false },
            ],
          }
        : h,
    );
    const smallBetFacts = buildGodEyeFactsJson({
      roomId: ROOM_ID,
      matchType: 'ranked',
      handLogs: smallBetLogs,
      players: STANDINGS,
    });
    const smallBetFb = buildRuleBasedFallbackAiJson(smallBetFacts, 'UNAVAILABLE');
    const bluffFact = smallBetFacts.highlights.find((h) => h.category_code === 'BLUFF_SHOCK')!;
    const bluffFb = smallBetFb.highlights.find((h) => h.highlight_id === bluffFact.highlight_id)!;
    expect(bluffFb.commentary).not.toContain('베팅로');
    expect(bluffFb.commentary).not.toMatch(/^와[,!]/);
    expect(bluffFb.commentary).toContain('간을 보는 베팅으로');

    // 4. Exclamation stripping, `~`/`!!`/`...` normalization, <10-char chunk merge & poker dictionary
    expect(normalizeTextForKoreanTTS('우와! 헉! 믿기지 않는 역전승...~ 정말 대단합니다!!')).toBe(
      '믿기지 않는 역전승, 정말 대단합니다',
    );
    expect(normalizeTextForKoreanTTS('와중에 오늘 아쉽게 크게 졌지만 다음 판을 노립니다.')).toBe(
      '와중에 오늘 아쉽게 크게 졌지만 다음 판을 노립니다.',
    );
    expect(mergeShortTtsChunks(['대박!', '주성이가 완벽하게 역전했습니다.'])).toEqual([
      '대박, 주성이가 완벽하게 역전했습니다.',
    ]);
    expect(
      buildHighlightNarrationText({
        witty_title: '올인 승부!',
        commentary: '남은 칩을 전부 걸어 판돈을 챙겼습니다.',
      }),
    ).toBe('올인 승부, 남은 칩을 전부 걸어 판돈을 챙겼습니다.');

    expect(normalizeTextForKoreanTTS('A-K와 10-9, A-K패로 맞붙었습니다.')).toBe(
      '에이스 킹과 텐 나인, 에이스 킹 패로 맞붙었습니다.',
    );
    expect(
      normalizeTextForKoreanTTS('UTG에서 3-bet, BTN이 C-bet 후 SB와 BB가 All-in! Pot이 200LP로 커졌습니다.'),
    ).toBe('유티지에서 쓰리벳, 버튼이 씨벳 후 에스비와 비비가 올인! 팟이 이백 엘피로 커졌습니다.');
    // Word-boundary safety: ordinary English words containing BB/SB/Pot/LP must NOT be corrupted
    expect(normalizeTextForKoreanTTS('Spot Potato USB HELP HOBBY')).toBe(
      'Spot Potato USB HELP HOBBY',
    );

    // 5. Client/server text hash & display formatter parity + collision-free cache key
    expect(clientHashGodEyeText('같은 해설 텍스트')).toBe(hashGodEyeText('같은 해설 텍스트'));
    expect(clientFormatGodEyeDisplayText('ㅇㅇ#5235님이 베팅로 압박')).toBe(
      formatGodEyeDisplayText('ㅇㅇ#5235님이 베팅로 압박'),
    );
    const keyA = makeGodEyeAudioCacheKey('room-A', 'h1', '첫 번째 경기 해설');
    const keyB = makeGodEyeAudioCacheKey('room-B', 'h1', '두 번째 경기 해설');
    const keyARetry = makeGodEyeAudioCacheKey('room-A', 'h1', '재시도된 첫 번째 경기 해설');
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(keyARetry);
  });

  it('prevents Korean TTS phonological slurring, unintended tensification, symbol/ratio/range/unit misreads while preserving UI displayText untouched', () => {
    expect(normalizeTextForTTS).toBe(normalizeTextForKoreanTTS);

    // 1. Emojis, decorative brackets/quotes, suit symbols, ellipses, action slashes
    expect(normalizeTextForTTS('🔥 [명장면] "A♠ K♥" 체크/콜... 👑')).toBe(
      '명장면 스페이드 에이스 하트 킹 체크, 콜',
    );
    expect(normalizeTextForTTS('♦와 ♣가 깔린 보드에서 첵/콜 선택!')).toBe(
      '다이아몬드와 클로버가 깔린 보드에서 체크, 콜 선택!',
    );

    // 2. Poker abbreviations, bet terms, signed EV, slang spellings
    expect(normalizeTextForTTS('UTG, HJ, CO, BTN에서 3벳·4벳·5벳과 C벳 대응')).toBe(
      '유티지, 하이잭, 컷오프, 버튼에서 쓰리벳·포벳·파이브벳과 씨벳 대응',
    );
    expect(normalizeTextForTTS('GTO 기준 +EV 콜이지만 -EV 배드빗을 당했습니다.')).toBe(
      '지티오 기준 플러스 이브이 콜이지만 마이너스 이브이 배드비트를 당했습니다.',
    );

    // 3. Card rank batchim-drop prevention + existing hyphen hand rhythm preserved
    expect(normalizeTextForTTS('에잇 식스 스리 조합, 8-6과 10-9패로 A-K를 꺾었습니다.')).toBe(
      '에이트 씩쓰 쓰리 조합, 에이트 씩쓰 패와 텐 나인 패로 에이스 킹을, 꺾었습니다.',
    );
    expect(normalizeTextForTTS('10-9패로 올인 승부!')).toBe('텐 나인 패로 올인 승부!');
    expect(normalizeTextForTTS('에잇으로 콜하고 스리슬쩍 빠져나갔습니다.')).toBe(
      '에이트로 콜하고 스리슬쩍 빠져나갔습니다.',
    );

    // 4. Ratios, decimals, percentages, numeric ranges (`~` -> `에서 `)
    expect(normalizeTextForTTS('팟 오즈 3:1, 승률 70:30 상황에서 2.5배 78.4% 승부!')).toBe(
      '팟 오즈 삼 대 일, 승률 칠십 대 삼십 상황에서 이점오배 칠십팔점사 퍼센트 승부!',
    );
    expect(normalizeTextForTTS('2~3배 레이즈로 30~40% 승률을 노렸습니다.')).toBe(
      '이에서 세배 레이즈로 삼십에서 사십 퍼센트 승률을 노렸습니다.',
    );

    // 5. Numbers + Korean counters attached without pause (native 1..10 vs Sino 11+)
    expect(normalizeTextForTTS('아웃 4개, 남은 카드 2장, 참가자 3명, 칩 2302개, 1,500개 획득!')).toBe(
      '아웃 네개, 남은 카드 두장, 참가자 세명, 칩 이천삼백이개, 천오백개 획득!',
    );

    // 6. Korean diphthong slurring & unintended tensification exception dictionary (TTS-only!)
    expect(normalizeTextForTTS('환상의 호흡으로 남은 칩을 전부 건 올인, 모두 건 승부!')).toBe(
      '환상적인 호흡으로 남은 칩을 전부 다 건 올인, 모두 다 건 승부!',
    );
    expect(
      normalizeTextForTTS(
        '같은 무늬 A-K로 진짜 간 큰 한 방, 손에 땀 쥔 명승부라 타격감이 배로 짜릿했습니다!',
      ),
    ).toBe(
      '같은 문양 에이스 킹으로, 진짜 간이 큰 한 방, 손에 땀을 쥔 명승부라 타격감이 두배로 짜릿했습니다!',
    );
    // False-positive safety: `전부 건네줬습니다` must NOT become `전부 다 건네줬습니다`
    expect(normalizeTextForTTS('칩을 전부 건네줬습니다.')).toBe('칩을 전부 건네줬습니다.');

    // UI displayText MUST stay 100% original (no TTS-only rewrites leaked into subtitles!)
    const rawDisplay = '환상의 승부! 남은 칩을 전부 건 올인, 10-9패로 아웃 4개 2.5배 (3:1)';
    expect(formatGodEyeDisplayText(rawDisplay)).toBe(rawDisplay);
    expect(clientFormatGodEyeDisplayText(rawDisplay)).toBe(rawDisplay);
  });
});
