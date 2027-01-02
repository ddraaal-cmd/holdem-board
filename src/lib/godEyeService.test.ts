import { describe, expect, it } from 'vitest';
import {
  buildPeelVisualGeometry,
  CARD_PEEL_THRESHOLD_PCT,
  computeWeightedPeelPct,
  resolveCardPeelDirection,
  type CardPeelDirection,
} from './cardPeelPhysics';
import {
  CARD_PEEL_REVEAL_THRESHOLD_PCT,
  INSUFFICIENT_HANDS_LABEL,
  computeCardPeelProgressPct,
  extractQuotaPatchFromResponse,
  formatRelativeTimeKo,
  getGodEyeCategoryMeta,
  isPeelTargetRevealed,
  makeCardPeelKey,
  resolveCardPeelBadgeKind,
  resolveGodEyeEntryState,
  type GodEyeCategoryCode,
  type GodEyeQuota,
} from './godEyeService';
import {
  SILENT_WAV_DATA_URI,
  getSharedGodEyeAudio,
  isAutoPlayBlockedError,
  shouldAutoPlayHighlightAudio,
  stopGodEyeAudio,
  unlockGodEyeAudio,
} from '../utils/godEyeAudio';
import {
  DEEP_REPORT_LOADING_INTERVAL_MS,
  DEEP_REPORT_LOADING_MESSAGES,
  DEEP_REPORT_WAIT_TIMEOUT_MS,
  buildHighlightTextSignature,
  buildInstantMatchFlashSummary,
  findMyMatchSummaryPlayer,
  formatMatchSummaryScoreDelta,
  makeGodEyeAudioCacheKey,
  resolveDeepReportViewState,
} from './godEyeText';

describe('Step 4-3: AI God Eye Frontend State, Card Peeling & Quota Helpers', () => {
  const fullQuota: GodEyeQuota = {
    daily_free_limit: 2,
    daily_free_used: 0,
    daily_free_remaining: 2,
    stored_tickets: 3,
    next_reset_at: '2026-12-31T15:00:00Z',
  };

  it('resolves entry button state in strict priority: unlocked -> <3 hands -> daily free -> stored tickets -> exhausted', () => {
    // 1. Already unlocked ALWAYS wins (even if 0 free & 0 tickets & 0 valid raw hands after 14 days!)
    const unlocked = resolveGodEyeEntryState({
      isUnlocked: true,
      canOpen: true,
      validHandCount: 0,
      quota: { ...fullQuota, daily_free_remaining: 0, stored_tickets: 0 },
    });
    expect(unlocked.statusKind).toBe('unlocked');
    expect(unlocked.badgeLabel).toBe('다시 보기 (무료)');
    expect(unlocked.disabled).toBe(false);

    // 2. Fewer than 3 valid hands -> disabled with exact Korean hint
    const shortMatch = resolveGodEyeEntryState({
      isUnlocked: false,
      canOpen: false,
      validHandCount: 2,
      quota: fullQuota,
    });
    expect(shortMatch.statusKind).toBe('insufficient_hands');
    expect(shortMatch.badgeLabel).toBe(INSUFFICIENT_HANDS_LABEL);
    expect(shortMatch.disabled).toBe(true);

    // 3. Daily free remaining > 0 -> prioritizes daily free over stored tickets
    const freeFirst = resolveGodEyeEntryState({
      isUnlocked: false,
      canOpen: true,
      validHandCount: 8,
      quota: fullQuota,
    });
    expect(freeFirst.statusKind).toBe('daily_free');
    expect(freeFirst.badgeLabel).toBe('오늘 무료 2/2 사용');
    expect(freeFirst.disabled).toBe(false);

    // 4. Daily free exhausted & stored tickets > 0 -> uses 1 stored ticket
    const ticketUse = resolveGodEyeEntryState({
      isUnlocked: false,
      canOpen: true,
      validHandCount: 8,
      quota: { ...fullQuota, daily_free_used: 2, daily_free_remaining: 0, stored_tickets: 3 },
    });
    expect(ticketUse.statusKind).toBe('ticket');
    expect(ticketUse.badgeLabel).toBe('우승 티켓 1장 사용 (보유 3장)');

    // 5. Both daily free & tickets exhausted -> shows toast on click
    const exhausted = resolveGodEyeEntryState({
      isUnlocked: false,
      canOpen: true,
      validHandCount: 8,
      quota: { ...fullQuota, daily_free_used: 2, daily_free_remaining: 0, stored_tickets: 0 },
    });
    expect(exhausted.statusKind).toBe('exhausted');
    expect(exhausted.showExhaustedToastOnClick).toBe(true);
    expect(exhausted.disabled).toBe(false);
  });

  it('computes weighted card peel progress (0..100%) crossing the 70% threshold and resolves all 8 directions', () => {
    expect(CARD_PEEL_REVEAL_THRESHOLD_PCT).toBe(70);
    expect(CARD_PEEL_THRESHOLD_PCT).toBe(70);
    expect(computeCardPeelProgressPct(0, 0, 162)).toBe(0);
    // Early resistance: 60px drag stays well under 45% tension band
    expect(computeCardPeelProgressPct(60, 0, 162)).toBeLessThan(40);
    // Under threshold (< 120px) stays below 70%
    expect(computeCardPeelProgressPct(0, 110, 162)).toBeLessThan(CARD_PEEL_REVEAL_THRESHOLD_PCT);
    // Past ~126px crosses 70% reveal threshold cleanly
    expect(computeCardPeelProgressPct(0, 130, 162)).toBeGreaterThanOrEqual(
      CARD_PEEL_REVEAL_THRESHOLD_PCT,
    );
    expect(computeCardPeelProgressPct(200, 200, 162)).toBe(100);

    // 4 cardinal edge peels
    expect(resolveCardPeelDirection(0.5, 0.85, 0, -35)).toBe('bottom');
    expect(resolveCardPeelDirection(0.5, 0.15, 0, 35)).toBe('top');
    expect(resolveCardPeelDirection(0.85, 0.5, -35, 0)).toBe('right');
    expect(resolveCardPeelDirection(0.15, 0.5, 35, 0)).toBe('left');

    // 4 diagonal corner peels
    expect(resolveCardPeelDirection(0.15, 0.85, 28, -24)).toBe('bottom-left');
    expect(resolveCardPeelDirection(0.85, 0.85, -28, -24)).toBe('bottom-right');
    expect(resolveCardPeelDirection(0.15, 0.15, 28, 24)).toBe('top-left');
    expect(resolveCardPeelDirection(0.85, 0.15, -28, 24)).toBe('top-right');

    // Weighted axis projection & geometry generation across all 8 directions
    const allDirs: CardPeelDirection[] = [
      'bottom',
      'top',
      'left',
      'right',
      'bottom-left',
      'bottom-right',
      'top-left',
      'top-right',
    ];
    for (const dir of allDirs) {
      const geo = buildPeelVisualGeometry(45, dir);
      expect(geo.coverClipPath).toContain('polygon(');
      expect(geo.flapClipPath).toContain('polygon(');
      expect(geo.shadowClipPath).toContain('polygon(');
    }
    // Reverse drag along chosen direction never goes negative
    expect(computeWeightedPeelPct(0, 40, 'bottom', 162)).toBe(0);
    expect(computeWeightedPeelPct(0, -130, 'bottom', 162)).toBeGreaterThanOrEqual(70);
  });

  it('formats relative Korean timestamps, category badges, and quota patches cleanly', () => {
    const now = Date.parse('2026-12-31T02:00:00Z');
    expect(formatRelativeTimeKo('2026-12-31T01:59:40Z', now)).toBe('방금 전');
    expect(formatRelativeTimeKo('2026-12-31T01:45:00Z', now)).toBe('15분 전');
    expect(formatRelativeTimeKo('2026-12-30T23:00:00Z', now)).toBe('3시간 전');
    expect(formatRelativeTimeKo('2026-12-26T02:00:00Z', now)).toBe('5일 전');

    const codes: GodEyeCategoryCode[] = [
      'BLUFF_SHOCK',
      'HERO_FOLD',
      'ICE_HEART_SNIPE',
      'ALLIN_CLASH',
      'COOLER_REVERSAL',
      'BIG_POT',
    ];
    for (const c of codes) {
      const meta = getGodEyeCategoryMeta(c);
      expect(meta.label.length).toBeGreaterThan(1);
      expect(meta.label).not.toMatch(/AI|봇|Bot/i);
    }

    const patch = extractQuotaPatchFromResponse({
      ok: true,
      access: {
        ok: true,
        charged: true,
        source: 'daily_free',
        daily_free_limit: 2,
        daily_free_used: 1,
        daily_free_remaining: 1,
        stored_tickets: 2,
      },
    });
    expect(patch).toEqual({
      daily_free_limit: 2,
      daily_free_used: 1,
      daily_free_remaining: 1,
      stored_tickets: 2,
    });
  });

  it('Step 4-4: enforces strict card-peel audio autoplay timing and ships a valid silent unlock WAV', () => {
    // 1. Validate silent unlock WAV data URI decodes to a proper RIFF/WAVE PCM header
    const b64 = SILENT_WAV_DATA_URI.replace('data:audio/wav;base64,', '');
    const raw = atob(b64);
    expect(raw.slice(0, 4)).toBe('RIFF');
    expect(raw.slice(8, 12)).toBe('WAVE');
    expect(raw.slice(12, 16)).toBe('fmt ');
    expect(raw.slice(36, 40)).toBe('data');

    const played = new Set<string>();

    // 2. STRICT RULE 1: 2 hidden cards with 1 revealed (unpeeledHiddenCount = 1) -> NEVER auto-play!
    expect(
      shouldAutoPlayHighlightAudio({
        highlightId: 'h1',
        isGeneratingText: false,
        unpeeledHiddenCount: 1,
        voiceEnabled: true,
        hasAudioSource: true,
        alreadyPlayedIds: played,
      }),
    ).toBe(false);

    // 3. STRICT RULE 2: All hidden cards revealed (unpeeledHiddenCount = 0) -> auto-play IMMEDIATELY!
    expect(
      shouldAutoPlayHighlightAudio({
        highlightId: 'h1',
        isGeneratingText: false,
        unpeeledHiddenCount: 0,
        voiceEnabled: true,
        hasAudioSource: true,
        alreadyPlayedIds: played,
      }),
    ).toBe(true);

    // 4. STRICT RULE 3: Once tracked in `playedHighlightIds`, revisiting tab NEVER auto-plays again!
    played.add('h1');
    expect(
      shouldAutoPlayHighlightAudio({
        highlightId: 'h1',
        isGeneratingText: false,
        unpeeledHiddenCount: 0,
        voiceEnabled: true,
        hasAudioSource: true,
        alreadyPlayedIds: played,
      }),
    ).toBe(false);

    // 5. Pure showdown tab (h2, 0 hidden cards) auto-plays cleanly on first visit
    expect(
      shouldAutoPlayHighlightAudio({
        highlightId: 'h2',
        isGeneratingText: false,
        unpeeledHiddenCount: 0,
        voiceEnabled: true,
        hasAudioSource: true,
        alreadyPlayedIds: played,
      }),
    ).toBe(true);

    // 6. Respects mute toggle, pending audio, and generating text
    expect(
      shouldAutoPlayHighlightAudio({
        highlightId: 'h2',
        isGeneratingText: false,
        unpeeledHiddenCount: 0,
        voiceEnabled: false,
        hasAudioSource: true,
        alreadyPlayedIds: played,
      }),
    ).toBe(false);

    expect(
      shouldAutoPlayHighlightAudio({
        highlightId: 'h2',
        isGeneratingText: false,
        unpeeledHiddenCount: 0,
        voiceEnabled: true,
        hasAudioSource: false,
        alreadyPlayedIds: played,
      }),
    ).toBe(false);

    expect(
      shouldAutoPlayHighlightAudio({
        highlightId: 'h2',
        isGeneratingText: true,
        unpeeledHiddenCount: 0,
        voiceEnabled: true,
        hasAudioSource: true,
        alreadyPlayedIds: played,
      }),
    ).toBe(false);

    // 7. Browser autoplay rejection classification
    const notAllowed = new Error('play() failed because the user did not interact');
    notAllowed.name = 'NotAllowedError';
    expect(isAutoPlayBlockedError(notAllowed)).toBe(true);
    expect(isAutoPlayBlockedError(new Error('Network error'))).toBe(false);
  });

  it('Step 4-4.1: unifies per-card peel keys (`highlightId:seat:cardIndex`) and visibility badges', () => {
    expect(makeCardPeelKey('h1', 2, 0)).toBe('h1:2:0');
    expect(makeCardPeelKey('h1', 2, 1)).toBe('h1:2:1');

    const myHiddenTarget = {
      seat: 0,
      nickname: '주성이',
      hole_cards: ['As', 'Td'],
      was_hidden_in_game: true,
    };
    const oppShowdownTarget = {
      seat: 1,
      nickname: '한강샤크',
      hole_cards: ['Kd', 'Qs'],
      was_hidden_in_game: false,
    };
    const oppHiddenTarget = {
      seat: 2,
      nickname: '여의도직장인',
      hole_cards: ['8s', '4d'],
      was_hidden_in_game: true,
    };

    const emptyKeys = new Set<string>();

    // 1. Own cards are immediately revealed with `my_hand` badge (`내 패`)
    expect(isPeelTargetRevealed('h1', myHiddenTarget, emptyKeys, 0, '주성이')).toBe(true);
    expect(resolveCardPeelBadgeKind('h1', myHiddenTarget, emptyKeys, 0, '주성이')).toBe('my_hand');
    // Also matches by nickname when `mySeat` is null (e.g. RecentMatchesModal)
    expect(resolveCardPeelBadgeKind('h1', myHiddenTarget, emptyKeys, null, '주성이')).toBe('my_hand');

    // 2. Opponent showdown cards are immediately revealed with `showdown` badge (`쇼다운 공개`)
    expect(isPeelTargetRevealed('h1', oppShowdownTarget, emptyKeys, 0, '주성이')).toBe(true);
    expect(resolveCardPeelBadgeKind('h1', oppShowdownTarget, emptyKeys, 0, '주성이')).toBe('showdown');

    // 3. Opponent hidden cards start locked (`🔒 비공개 패 · 쪼이기`) until BOTH card keys are added
    expect(isPeelTargetRevealed('h1', oppHiddenTarget, emptyKeys, 0, '주성이')).toBe(false);
    expect(resolveCardPeelBadgeKind('h1', oppHiddenTarget, emptyKeys, 0, '주성이')).toBe(
      'hidden_locked',
    );

    const partialKeys = new Set<string>([makeCardPeelKey('h1', 2, 0)]);
    expect(isPeelTargetRevealed('h1', oppHiddenTarget, partialKeys, 0, '주성이')).toBe(false);

    const fullKeys = new Set<string>([makeCardPeelKey('h1', 2, 0), makeCardPeelKey('h1', 2, 1)]);
    expect(isPeelTargetRevealed('h1', oppHiddenTarget, fullKeys, 0, '주성이')).toBe(true);
    expect(resolveCardPeelBadgeKind('h1', oppHiddenTarget, fullKeys, 0, '주성이')).toBe(
      'hidden_revealed',
    );
  });

  it('hardens shared HTMLAudioElement unlock for iOS WebKit (webkit-playsinline, unmuted silent WAV, no load(), active-playback guard)', () => {
    const attrs = new Map<string, string>();
    let loadCalls = 0;
    let playCalls = 0;
    let pauseCalls = 0;

    class MockHtmlAudio {
      preload = '';
      muted = true;
      paused = true;
      src = '';
      currentTime = 0;
      setAttribute(name: string, value: string) {
        attrs.set(name, value);
      }
      load() {
        loadCalls += 1;
      }
      pause() {
        pauseCalls += 1;
        this.paused = true;
      }
      play() {
        playCalls += 1;
        this.paused = false;
        return Promise.resolve();
      }
    }

    const prevAudio = (globalThis as unknown as { Audio?: unknown }).Audio;
    Object.defineProperty(globalThis, 'Audio', {
      value: MockHtmlAudio,
      configurable: true,
      writable: true,
    });

    try {
      const audio = getSharedGodEyeAudio() as unknown as MockHtmlAudio;
      expect(audio).toBeTruthy();
      expect(attrs.get('playsinline')).toBe('true');
      expect(attrs.get('webkit-playsinline')).toBe('true');

      // Unlock plays silent WAV with muted = false and ZERO audio.load() calls
      unlockGodEyeAudio();
      expect(audio.muted).toBe(false);
      expect(audio.src).toBe(SILENT_WAV_DATA_URI);
      expect(loadCalls).toBe(0);
      expect(playCalls).toBe(1);

      // Simulate active real highlight MP3 playing -> unlockGodEyeAudio MUST NOT interrupt it
      audio.src = 'https://signed.example/h1.mp3';
      audio.paused = false;
      const pauseBefore = pauseCalls;
      const playBefore = playCalls;

      unlockGodEyeAudio();
      expect(audio.src).toBe('https://signed.example/h1.mp3');
      expect(pauseCalls).toBe(pauseBefore);
      expect(playCalls).toBe(playBefore);

      // stopGodEyeAudio with clearSource immediately pauses, rewinds, and clears src
      audio.currentTime = 4.2;
      stopGodEyeAudio(audio as unknown as HTMLAudioElement, { clearSource: true });
      expect(audio.paused).toBe(true);
      expect(audio.currentTime).toBe(0);
      expect(audio.src).toBe('');
    } finally {
      Object.defineProperty(globalThis, 'Audio', {
        value: prevAudio,
        configurable: true,
        writable: true,
      });
    }
  });

  it('keys audio cache strictly by roomId + highlightId + displayed text hash so switching replays never cross-plays another match', () => {
    const sigA = buildHighlightTextSignature({
      witty_title: '경기 A 명장면',
      commentary: 'ㅇㅇ#5235님이 간을 보는 베팅로 승리했습니다.',
    });
    const sigB = buildHighlightTextSignature({
      witty_title: '경기 B 명장면',
      commentary: '다른 경기의 해설입니다.',
    });

    const keyA = makeGodEyeAudioCacheKey('room-A', 'h1', sigA);
    const keyB = makeGodEyeAudioCacheKey('room-B', 'h1', sigB);
    const keySameSlotDiffText = makeGodEyeAudioCacheKey('room-A', 'h1', sigB);

    expect(keyA).toBeTruthy();
    expect(keyB).toBeTruthy();
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(keySameSlotDiffText);
    // Display signature keeps original nickname while applying batchim safety net
    expect(sigA).toContain('ㅇㅇ#5235님');
    expect(sigA).toContain('베팅으로');
  });

  it('implements two-section UX state machine, 30s timeout, 3.5s rotating loader & anti-spoiler instant flash summaries', () => {
    // 1. Timeout and 3.5s rotating message constants
    expect(DEEP_REPORT_WAIT_TIMEOUT_MS).toBe(30_000);
    expect(DEEP_REPORT_LOADING_INTERVAL_MS).toBe(3_500);
    expect(DEEP_REPORT_LOADING_MESSAGES).toEqual([
      '핸드 흐름을 복기하는 중...',
      '결정적 승부처를 분석하는 중...',
      'AI 심판이 중계 멘트를 정리하는 중...',
      '최종 리포트를 다듬는 중...',
    ]);

    const readyAi = {
      match_headline: '명승부',
      match_one_liner: '짜릿한 경기였습니다.',
      highlights: [
        {
          highlight_id: 'h1',
          witty_title: '대담한 블러프',
          spoiler_teaser: '과연 어떤 패였을까요?',
          commentary: '승부수를 던졌습니다.',
          mvp_reaction: '강심장 승부',
        },
      ],
    };

    // 2. Deep report view state transitions: loading -> ready, or silent hidden on fallback/timeout/error
    expect(
      resolveDeepReportViewState({
        status: 'generating',
        ai: null,
        hasActiveAiHighlight: false,
        timedOut: false,
        failed: false,
      }),
    ).toBe('loading');

    expect(
      resolveDeepReportViewState({
        status: 'ready',
        ai: readyAi,
        hasActiveAiHighlight: true,
        timedOut: false,
        failed: false,
      }),
    ).toBe('ready');

    expect(
      resolveDeepReportViewState({
        status: 'fallback',
        ai: { ...readyAi, is_fallback: true },
        hasActiveAiHighlight: true,
        timedOut: false,
        failed: false,
      }),
    ).toBe('hidden');

    expect(
      resolveDeepReportViewState({
        status: 'generating',
        ai: null,
        hasActiveAiHighlight: false,
        timedOut: true,
        failed: false,
      }),
    ).toBe('hidden');

    expect(
      resolveDeepReportViewState({
        status: 'generating',
        ai: null,
        hasActiveAiHighlight: false,
        timedOut: false,
        failed: true,
      }),
    ).toBe('hidden');

    // 3. Top match summary branches cleanly by viewer's final rank (1st / 2nd / 3rd+ / spectator)
    const sampleHighlight = {
      highlight_id: 'h1',
      hand_no: 4,
      category_code: 'BLUFF_SHOCK' as const,
      drama_score: 92,
      pot_size: 420,
      big_blind: 10,
      pot_in_bb: 42,
      is_showdown: false,
      board_cards: ['As', 'Kd', '9c', '4h', 'Jh'],
      hero: {
        seat: 0,
        nickname: 'ㅇㅇ#5235',
        is_bot: false,
        table_pos: 'BTN',
        hole_cards: ['7s', '2d'],
        final_hand_name: '하이카드 (A)',
        chip_delta: 210,
      },
      villain: null,
      peel_targets: [],
      key_actions: [],
      winners: [{ seat: 0, nickname: 'ㅇㅇ#5235' }],
      ice_heart_snipe_seats: [],
    };

    const rankedFacts = {
      match_summary: {
        room_id: 'room-1',
        match_type: 'ranked' as const,
        total_hands: 8,
        valid_hands: 7,
        biggest_pot_hand_no: 4,
        players: [
          { seat: 0, user_id: 'u-first', nickname: 'ㅇㅇ#5235', is_bot: false, final_rank: 1, lp_delta: 24 },
          { seat: 1, user_id: 'u-second', nickname: '한강샤크', is_bot: false, final_rank: 2, lp_delta: 0 },
          { seat: 2, user_id: 'u-third', nickname: '여의도직장인', is_bot: false, final_rank: 3, lp_delta: -15 },
        ],
      },
      highlights: [sampleHighlight],
    };

    // 1st place (winner)
    const firstSummary = buildInstantMatchFlashSummary(rankedFacts, { myUserId: 'u-first' });
    expect(firstSummary.mySeat).toBe(0);
    expect(firstSummary.myRank).toBe(1);
    expect(firstSummary.headline).toBe('최종 우승 달성! 손에 땀 쥔 공식 랭크전 명승부');
    expect(firstSummary.oneLiner).toBe(
      '치열한 7핸드 접전 끝에 최종 우승을 차지했습니다! 420칩이 걸린 Hand #4 승부가 결정적이었네요.',
    );

    // 2nd place (runner-up)
    const secondSummary = buildInstantMatchFlashSummary(rankedFacts, { myUserId: 'u-second' });
    expect(secondSummary.mySeat).toBe(1);
    expect(secondSummary.myRank).toBe(2);
    expect(secondSummary.headline).toBe('아쉬운 준우승! 마지막까지 팽팽했던 명승부');
    expect(secondSummary.oneLiner).toBe(
      '우승 문턱에서 아쉽게 2위로 마무리했습니다. ㅇㅇ#5235 님과의 마지막 승부가 팽팽했던 명승부였습니다.',
    );

    // 3rd place or lower
    const thirdSummary = buildInstantMatchFlashSummary(rankedFacts, { myUserId: 'u-third' });
    expect(thirdSummary.mySeat).toBe(2);
    expect(thirdSummary.myRank).toBe(3);
    expect(thirdSummary.headline).toBe('최종 3위 마무리 · 공식 랭크전 복기');
    expect(thirdSummary.oneLiner).toBe(
      '최종 3위로 경기를 마쳤습니다. 승부처였던 Hand #4(420칩) 흐름을 아래에서 복기해 보세요.',
    );

    // Spectator / unauthenticated / non-participant -> falls back to 1st-place winner tone
    const spectatorSummary = buildInstantMatchFlashSummary(rankedFacts, null);
    expect(spectatorSummary.mySeat).toBeNull();
    expect(spectatorSummary.headline).toBe('ㅇㅇ#5235 님 우승! 손에 땀 쥔 명승부');
    expect(spectatorSummary.oneLiner).toBe(
      'ㅇㅇ#5235 님이 치열한 7핸드 접전 끝에 최고의 자리에 앉았네요! 특히 420칩이 걸린 Hand #4 승부가 흐름을 가른 명승부였습니다.',
    );
    expect(findMyMatchSummaryPlayer(rankedFacts, { myUserId: 'u-not-in-match' })).toBeNull();

    // 4. Mode-specific score deltas (ranked LP & friendly chip net delta) + legacy fallback safety
    expect(formatMatchSummaryScoreDelta(rankedFacts.match_summary.players[0], 'ranked')).toEqual({
      value: 24,
      label: '+24 LP',
      tone: 'positive',
    });
    expect(formatMatchSummaryScoreDelta(rankedFacts.match_summary.players[1], 'ranked')).toEqual({
      value: 0,
      label: '0 LP',
      tone: 'neutral',
    });
    expect(formatMatchSummaryScoreDelta(rankedFacts.match_summary.players[2], 'ranked')).toEqual({
      value: -15,
      label: '-15 LP',
      tone: 'negative',
    });
    expect(
      formatMatchSummaryScoreDelta(
        { seat: 0, nickname: '구버전', is_bot: false, final_rank: 1, lp_delta: null },
        'ranked',
      ),
    ).toBeNull();

    // Friendly match: explicit chip_delta, starting/final chips derivation, and legacy missing-field safety
    expect(
      formatMatchSummaryScoreDelta(
        { seat: 0, nickname: '우승자', is_bot: false, final_rank: 1, lp_delta: null, chip_delta: 1200 },
        'friendly',
      ),
    ).toEqual({ value: 1200, label: '+1,200', tone: 'positive' });
    expect(
      formatMatchSummaryScoreDelta(
        { seat: 1, nickname: '준우승', is_bot: false, final_rank: 2, lp_delta: null, starting_chips: 1000, final_chips: 500 },
        'friendly',
      ),
    ).toEqual({ value: -500, label: '-500', tone: 'negative' });
    expect(
      formatMatchSummaryScoreDelta(
        { seat: 2, nickname: '본전', is_bot: false, final_rank: 3, lp_delta: null, startingChips: 1000, finalChips: 1000 },
        'friendly',
      ),
    ).toEqual({ value: 0, label: '0', tone: 'neutral' });
    expect(
      formatMatchSummaryScoreDelta(
        { seat: 3, nickname: '과거리플레이', is_bot: false, final_rank: 4, lp_delta: null },
        'friendly',
      ),
    ).toBeNull();
  });
});
