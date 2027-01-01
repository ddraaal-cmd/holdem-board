import { describe, expect, it } from 'vitest';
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
  unlockGodEyeAudio,
} from '../utils/godEyeAudio';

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

  it('computes smooth card peel progress (0..100%) crossing the 55% reveal threshold cleanly', () => {
    expect(computeCardPeelProgressPct(0, 0, 120)).toBe(0);
    expect(computeCardPeelProgressPct(20, 20, 120)).toBeLessThan(CARD_PEEL_REVEAL_THRESHOLD_PCT);
    expect(computeCardPeelProgressPct(60, 60, 120)).toBeGreaterThanOrEqual(
      CARD_PEEL_REVEAL_THRESHOLD_PCT,
    );
    expect(computeCardPeelProgressPct(0, 95, 120)).toBeGreaterThanOrEqual(
      CARD_PEEL_REVEAL_THRESHOLD_PCT,
    );
    expect(computeCardPeelProgressPct(240, 240, 120)).toBe(100);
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
    } finally {
      Object.defineProperty(globalThis, 'Audio', {
        value: prevAudio,
        configurable: true,
        writable: true,
      });
    }
  });
});
