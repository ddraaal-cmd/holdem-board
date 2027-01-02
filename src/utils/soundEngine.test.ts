import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __getAudioDiagnosticsForTest,
  __resetSoundStoreForTest,
  ACTION_SOUND_THROTTLE_MS,
  ACTION_SOUND_VARIATION_PCT,
  CARD_FRICTION_CLARITY_HZ,
  CAROUSEL_TICK_COOLDOWN_MS,
  CHIP_OUTPUT_LOWPASS_HZ,
  classifyActionSound,
  ensureAudioRunning,
  installAudioUnlockListeners,
  isSoundEnabled,
  isSoundMuted,
  playActionSoundByText,
  playAllIn,
  playBadgeUnlock,
  playCardCarouselTick,
  playCardFlip,
  playChatPop,
  playCheck,
  playChipBet,
  playChipCall,
  playChipRaise,
  playDealHoleCards,
  playFold,
  playPotWin,
  playTimerWarningBeep,
  primeAudioOnGesture,
  setSoundEnabled,
  SILENT_UNLOCK_WAV_DATA_URI,
  SOUND_ENABLED_STORAGE_KEY,
  toggleSoundEnabled,
} from './soundEngine';

type EventHandler = (event?: unknown) => void;

class MockAudioParam {
  setValueAtTime = vi.fn();
  exponentialRampToValueAtTime = vi.fn();
}

class MockAudioContext {
  static instances: MockAudioContext[] = [];
  static nextInitialState: string = 'running';
  static nextResumeSucceeds = true;
  static nextResumeKeepsSuspended = false;

  readonly id: number;
  state: string;
  currentTime = 0.05;
  sampleRate = 44100;
  destination = {};
  onstatechange: (() => void) | null = null;
  closed = false;
  oscillatorCount = 0;
  bufferSourceCount = 0;
  createdBufferSources: Array<{
    buffer: unknown;
    playbackRate: MockAudioParam;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    onended: (() => void) | null;
  }> = [];
  createdFilters: Array<{
    type: string;
    frequency: MockAudioParam;
    Q: MockAudioParam;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];
  createdOscillators: Array<{
    type: string;
    frequency: MockAudioParam;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    onended: (() => void) | null;
  }> = [];
  createdGains: Array<{
    gain: MockAudioParam;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];
  resumeCalls = 0;
  closeCalls = 0;
  private readonly resumeSucceeds: boolean;
  private readonly resumeKeepsSuspended: boolean;

  constructor() {
    this.id = MockAudioContext.instances.length + 1;
    this.state = MockAudioContext.nextInitialState;
    this.resumeSucceeds = MockAudioContext.nextResumeSucceeds;
    this.resumeKeepsSuspended = MockAudioContext.nextResumeKeepsSuspended;
    MockAudioContext.instances.push(this);
  }

  resume = vi.fn(async () => {
    this.resumeCalls += 1;
    if (!this.resumeSucceeds) {
      throw new Error('iOS resume failed');
    }
    if (!this.resumeKeepsSuspended && this.state !== 'closed') {
      this.state = 'running';
    }
  });

  close = vi.fn(async () => {
    this.closeCalls += 1;
    this.closed = true;
    this.state = 'closed';
  });

  createBuffer = vi.fn((_channels: number, length: number, sampleRate: number) => ({
    sampleRate,
    length,
    getChannelData: () => new Float32Array(length),
  }));

  createBufferSource = vi.fn(() => {
    this.bufferSourceCount += 1;
    const node = {
      buffer: null as unknown,
      playbackRate: new MockAudioParam(),
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null as (() => void) | null,
    };
    this.createdBufferSources.push(node);
    return node;
  });

  createBiquadFilter = vi.fn(() => {
    const node = {
      type: 'bandpass',
      frequency: new MockAudioParam(),
      Q: new MockAudioParam(),
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    this.createdFilters.push(node);
    return node;
  });

  createGain = vi.fn(() => {
    const node = {
      gain: new MockAudioParam(),
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    this.createdGains.push(node);
    return node;
  });

  createOscillator = vi.fn(() => {
    this.oscillatorCount += 1;
    const node = {
      type: 'sine',
      frequency: new MockAudioParam(),
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null as (() => void) | null,
    };
    this.createdOscillators.push(node);
    return node;
  });
}

interface MockBrowserEnv {
  storage: Storage;
  audioSession: { type: string };
  setVisibilityState: (state: 'visible' | 'hidden') => void;
  dispatchWindow: (type: string, event?: unknown) => void;
  dispatchDocument: (type: string, event?: unknown) => void;
}

function installMockBrowserEnv(): MockBrowserEnv {
  MockAudioContext.instances = [];
  MockAudioContext.nextInitialState = 'running';
  MockAudioContext.nextResumeSucceeds = true;
  MockAudioContext.nextResumeKeepsSuspended = false;

  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };

  const windowListeners = new Map<string, Set<EventHandler>>();
  const docListeners = new Map<string, Set<EventHandler>>();
  let visibilityState: 'visible' | 'hidden' = 'visible';
  const audioSession = { type: 'auto' };

  const mockWindow = {
    localStorage: mockStorage,
    AudioContext: MockAudioContext,
    addEventListener(type: string, fn: EventHandler) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventHandler) {
      windowListeners.get(type)?.delete(fn);
    },
  };

  const mockDocument = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener(type: string, fn: EventHandler) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventHandler) {
      docListeners.get(type)?.delete(fn);
    },
  };

  Object.defineProperty(globalThis, 'window', {
    value: mockWindow,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'document', {
    value: mockDocument,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'navigator', {
    value: { audioSession },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockStorage,
    configurable: true,
    writable: true,
  });

  return {
    storage: mockStorage,
    audioSession,
    setVisibilityState(next) {
      visibilityState = next;
    },
    dispatchWindow(type, event = {}) {
      for (const fn of [...(windowListeners.get(type) ?? [])]) {
        fn(event);
      }
    },
    dispatchDocument(type, event = {}) {
      for (const fn of [...(docListeners.get(type) ?? [])]) {
        fn(event);
      }
    },
  };
}

describe('Unified Global Sound Store, iOS AudioContext Recovery & Action Sound Classification', () => {
  let env: MockBrowserEnv;

  beforeEach(() => {
    vi.useFakeTimers();
    env = installMockBrowserEnv();
    __resetSoundStoreForTest();
  });

  afterEach(() => {
    __resetSoundStoreForTest();
    vi.useRealTimers();
  });

  it('defaults global sound to true and persists toggle under pocket_arena_sound_enabled', () => {
    expect(isSoundEnabled()).toBe(true);
    expect(isSoundMuted()).toBe(false);

    expect(toggleSoundEnabled()).toBe(false);
    expect(isSoundEnabled()).toBe(false);
    expect(isSoundMuted()).toBe(true);
    expect(env.storage.getItem(SOUND_ENABLED_STORAGE_KEY)).toBe('false');

    setSoundEnabled(true);
    expect(isSoundEnabled()).toBe(true);
    expect(env.storage.getItem(SOUND_ENABLED_STORAGE_KEY)).toBe('true');
  });

  it('migrates legacy holdem_ui_prefs.timerSoundEnabled=false cleanly on first read', () => {
    env.storage.setItem(
      'holdem_ui_prefs',
      JSON.stringify({ deckColorMode: '4color', timerSoundEnabled: false }),
    );
    __resetSoundStoreForTest();

    expect(isSoundEnabled()).toBe(false);
    expect(env.storage.getItem(SOUND_ENABLED_STORAGE_KEY)).toBe('false');
  });

  it('classifies Korean poker action texts cleanly across all action types', () => {
    expect(classifyActionSound('철수 올인! (1,000) · 올인 런아웃 진행 중...')).toBe('allin');
    expect(classifyActionSound('영희 올인 콜 (420)')).toBe('allin');
    expect(classifyActionSound('민수 폴드 · 플랍 진행')).toBe('fold');
    expect(classifyActionSound('민수 시간 초과 자동 폴드')).toBe('fold');
    expect(classifyActionSound('지수 체크 · 턴 진행')).toBe('check');
    expect(classifyActionSound('현우 레이즈 120')).toBe('raise');
    expect(classifyActionSound('현우 벳 60')).toBe('raise');
    expect(classifyActionSound('수진 콜 (40)')).toBe('bet');
    expect(classifyActionSound('핸드 #2 시작 (블라인드 5/10)')).toBeNull();
  });

  it('configures navigator.audioSession.type = playback and recovers across repeated visibilitychange & pageshow transitions', () => {
    installAudioUnlockListeners();
    expect(env.audioSession.type).toBe('playback');

    // First tap creates AudioContext #1
    env.dispatchWindow('touchstart');
    expect(MockAudioContext.instances).toHaveLength(1);
    const ctx1 = MockAudioContext.instances[0];
    ctx1.currentTime = 1.0;

    // App goes to background and returns -> sets needsAudioRecovery = true
    env.setVisibilityState('hidden');
    env.dispatchDocument('visibilitychange');
    expect(__getAudioDiagnosticsForTest().needsAudioRecovery).toBe(true);

    env.setVisibilityState('visible');
    env.dispatchDocument('visibilitychange');
    expect(__getAudioDiagnosticsForTest().needsAudioRecovery).toBe(true);

    // Next touchstart synchronously closes ctx1 and recreates ctx2 (persistent listener!)
    env.dispatchWindow('touchstart');
    expect(ctx1.closeCalls).toBe(1);
    expect(MockAudioContext.instances).toHaveLength(2);
    const ctx2 = MockAudioContext.instances[1];
    expect(__getAudioDiagnosticsForTest().needsAudioRecovery).toBe(false);

    // Playing SFX now routes to ctx2
    playChipBet();
    expect(ctx2.oscillatorCount).toBeGreaterThan(0);

    // Second round: pageshow (BFCache restore) -> pointerdown closes ctx2 and creates ctx3
    env.dispatchWindow('pageshow', { persisted: true });
    expect(__getAudioDiagnosticsForTest().needsAudioRecovery).toBe(true);

    env.dispatchWindow('pointerdown');
    expect(ctx2.closeCalls).toBe(1);
    expect(MockAudioContext.instances).toHaveLength(3);
  });

  it('flags recovery on iOS interrupted state via onstatechange and recreates AudioContext on next click', () => {
    installAudioUnlockListeners();
    env.dispatchWindow('click');
    const ctx1 = MockAudioContext.instances[0];

    // Simulate iOS WebKit switching state to 'interrupted' on phone call / app switch
    ctx1.state = 'interrupted';
    ctx1.onstatechange?.();
    expect(__getAudioDiagnosticsForTest().needsAudioRecovery).toBe(true);

    // Next user click closes interrupted ctx1 and replaces it with fresh running ctx2
    env.dispatchWindow('click');
    expect(ctx1.closeCalls).toBe(1);
    expect(MockAudioContext.instances).toHaveLength(2);
    expect(__getAudioDiagnosticsForTest().contextState).toBe('running');
  });

  it('recreates zombie AudioContext when currentTime freezes or resume() fails to reach running', async () => {
    // Case A: Healthy clock advances (0.05 -> 2.5) then freezes while still reporting 'running'
    const ctx1 = ensureAudioRunning({ fromUserGesture: true }) as unknown as MockAudioContext;
    expect(ctx1).toBeTruthy();
    ctx1.currentTime = 2.5;
    // Post-resume health check at 160ms observes 2.5 > 0.05 and keeps ctx1 alive
    vi.advanceTimersByTime(200);
    expect(ctx1.closeCalls).toBe(0);

    // Now freeze ctx1.currentTime at 2.5 for >= 250ms of wall clock -> detected as zombie!
    vi.advanceTimersByTime(300);

    const ctx2 = ensureAudioRunning({ fromUserGesture: true }) as unknown as MockAudioContext;
    expect(ctx1.closeCalls).toBe(1);
    expect(ctx2.id).toBe(2);

    // Case B1: Existing context transitions to 'suspended' and resume() still leaves it 'suspended'
    // -> ensureAudioRunning() immediately closes and recreates it after resume() settles
    __resetSoundStoreForTest();
    MockAudioContext.instances = [];
    MockAudioContext.nextInitialState = 'running';
    MockAudioContext.nextResumeKeepsSuspended = true;

    const existingCtx = ensureAudioRunning({ fromUserGesture: true }) as unknown as MockAudioContext;
    existingCtx.currentTime = 1.0;
    vi.advanceTimersByTime(200);
    existingCtx.state = 'suspended';

    // Replacement context created on fallback will start running cleanly
    MockAudioContext.nextInitialState = 'running';
    MockAudioContext.nextResumeKeepsSuspended = false;

    ensureAudioRunning({ fromUserGesture: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(existingCtx.closeCalls).toBe(1);
    expect(MockAudioContext.instances).toHaveLength(2);
    expect(__getAudioDiagnosticsForTest().contextState).toBe('running');

    // Case B2: Brand-new context stays 'suspended' after resume() -> arms needsAudioRecovery (no loop)
    // and next tap replaces it cleanly
    __resetSoundStoreForTest();
    MockAudioContext.instances = [];
    MockAudioContext.nextInitialState = 'suspended';
    MockAudioContext.nextResumeKeepsSuspended = true;

    const stuckNewCtx = ensureAudioRunning({ fromUserGesture: true }) as unknown as MockAudioContext;
    await vi.advanceTimersByTimeAsync(10);
    expect(__getAudioDiagnosticsForTest().needsAudioRecovery).toBe(true);

    MockAudioContext.nextInitialState = 'running';
    MockAudioContext.nextResumeKeepsSuspended = false;

    ensureAudioRunning({ fromUserGesture: true });
    expect(stuckNewCtx.closeCalls).toBe(1);
    expect(MockAudioContext.instances).toHaveLength(2);
    expect(__getAudioDiagnosticsForTest().contextState).toBe('running');
  });

  it('enforces SSOT mute across all SFX functions and runs recovery + 1 confirm click when toggled OFF -> ON', () => {
    installAudioUnlockListeners();
    env.dispatchWindow('touchstart');
    const ctx1 = MockAudioContext.instances[0];
    const oscBeforeMute = ctx1.oscillatorCount;
    const bufBeforeMute = ctx1.bufferSourceCount;

    // Mute globally
    setSoundEnabled(false);

    // Every single SFX call must immediately no-op while muted
    playChipBet();
    playDealHoleCards();
    playAllIn();
    playTimerWarningBeep(1);
    playPotWin();
    playBadgeUnlock();
    playChatPop();
    playActionSoundByText('철수 올인!');

    expect(ctx1.oscillatorCount).toBe(oscBeforeMute);
    expect(ctx1.bufferSourceCount).toBe(bufBeforeMute);

    // Simulate iOS background return while muted -> tapping screen must NOT unmute or play sound
    env.setVisibilityState('hidden');
    env.dispatchDocument('visibilitychange');
    env.setVisibilityState('visible');
    env.dispatchDocument('visibilitychange');
    env.dispatchWindow('touchstart');
    expect(MockAudioContext.instances).toHaveLength(1);
    expect(__getAudioDiagnosticsForTest().needsAudioRecovery).toBe(true);

    // Now user clicks sound toggle ON -> recreates AudioContext and plays 1 confirmation tone
    expect(toggleSoundEnabled()).toBe(true);
    expect(ctx1.closeCalls).toBe(1);
    expect(MockAudioContext.instances).toHaveLength(2);
    const ctx2 = MockAudioContext.instances[1];
    expect(ctx2.oscillatorCount).toBe(1);
  });

  it('never pre-creates AudioContext before first gesture, recovers Android suspended via touchend, and force-recreates on OFF -> ON toggle', () => {
    installAudioUnlockListeners();

    // Non-gesture call before first tap must NOT create a locked AudioContext
    expect(ensureAudioRunning({ fromUserGesture: false })).toBeNull();
    expect(MockAudioContext.instances).toHaveLength(0);

    // First tap via touchend creates AudioContext #1
    env.dispatchWindow('touchend');
    expect(MockAudioContext.instances).toHaveLength(1);
    const ctx1 = MockAudioContext.instances[0];

    // Android audio focus loss transitions context to 'suspended' -> flags recovery
    ctx1.state = 'suspended';
    ctx1.onstatechange?.();
    expect(__getAudioDiagnosticsForTest().needsAudioRecovery).toBe(true);

    // touchend recovers cleanly by closing ctx1 and creating ctx2
    env.dispatchWindow('touchend');
    expect(ctx1.closeCalls).toBe(1);
    expect(MockAudioContext.instances).toHaveLength(2);
    const ctx2 = MockAudioContext.instances[1];
    expect(__getAudioDiagnosticsForTest().needsAudioRecovery).toBe(false);

    // OFF -> ON speaker toggle acts as a guaranteed hard-reset escape hatch (forceRecreate)
    setSoundEnabled(false);
    setSoundEnabled(true);
    expect(ctx2.closeCalls).toBe(1);
    expect(MockAudioContext.instances).toHaveLength(3);
  });

  it('plays soft Web Audio chat pop when global sound is enabled and stays silent when muted', () => {
    installAudioUnlockListeners();
    env.dispatchWindow('click');
    const ctx = MockAudioContext.instances[0];
    const oscBefore = ctx.oscillatorCount;

    playChatPop();
    expect(ctx.oscillatorCount).toBe(oscBefore + 2);

    const oscAfterPlay = ctx.oscillatorCount;
    setSoundEnabled(false);
    playChatPop();
    expect(ctx.oscillatorCount).toBe(oscAfterPlay);
  });

  it('synthesizes single-hit dry clay chip sounds for Call and Bet/Raise with ±5% variation, 2.6kHz low-pass cut, 80ms throttle, and node cleanup', () => {
    expect(ACTION_SOUND_THROTTLE_MS).toBe(80);
    expect(ACTION_SOUND_VARIATION_PCT).toBe(0.05);
    expect(CHIP_OUTPUT_LOWPASS_HZ).toBeGreaterThanOrEqual(2500);
    expect(CHIP_OUTPUT_LOWPASS_HZ).toBeLessThanOrEqual(2800);

    installAudioUnlockListeners();
    env.dispatchWindow('click');
    const ctx = MockAudioContext.instances[0];
    ctx.currentTime = 1.0;

    // Reset inspection arrays after initial 1-sample kick
    const kickBufCount = ctx.bufferSourceCount;
    const kickCreateBufCalls = ctx.createBuffer.mock.calls.length;
    ctx.createdBufferSources.length = 0;
    ctx.createdFilters.length = 0;
    ctx.createdOscillators.length = 0;
    ctx.createdGains.length = 0;

    // 1. Call (`playChipCall` / `playChipBet`): strictly single hit (1 noise + 1 micro <=20ms low body thump)
    playChipCall();
    expect(ctx.bufferSourceCount - kickBufCount).toBe(1);
    expect(ctx.createdBufferSources).toHaveLength(1);
    expect(ctx.createdOscillators).toHaveLength(1);

    const callNoise = ctx.createdBufferSources[0];
    const callBandpass = ctx.createdFilters.find((f) => f.type === 'bandpass')!;
    const callLowpass = ctx.createdFilters.find((f) => f.type === 'lowpass')!;
    const callBodyOsc = ctx.createdOscillators[0];

    const callBandFreq = callBandpass.frequency.setValueAtTime.mock.calls[0][0] as number;
    expect(callBandFreq).toBeGreaterThanOrEqual(1400 * 0.95);
    expect(callBandFreq).toBeLessThanOrEqual(1700 * 1.05);
    expect(callLowpass.frequency.setValueAtTime.mock.calls[0][0]).toBe(CHIP_OUTPUT_LOWPASS_HZ);

    const callPlaybackRate = callNoise.playbackRate.setValueAtTime.mock.calls[0][0] as number;
    expect(callPlaybackRate).toBeGreaterThanOrEqual(0.95);
    expect(callPlaybackRate).toBeLessThanOrEqual(1.05);

    // Body thump is low-frequency (<220Hz) & ultra-short (16ms <= 20ms) — zero electronic "beep"
    const callBodyFreq = callBodyOsc.frequency.setValueAtTime.mock.calls[0][0] as number;
    expect(callBodyFreq).toBeLessThan(220);

    // Trigger onended -> verifies clean node disconnection (zero memory leak)
    callNoise.onended?.();
    expect(callNoise.disconnect).toHaveBeenCalledTimes(1);
    expect(callBandpass.disconnect).toHaveBeenCalledTimes(1);
    expect(callLowpass.disconnect).toHaveBeenCalledTimes(1);

    // 2. 80ms per-sound-type throttle blocks immediate duplicate Call (within 50ms)
    vi.advanceTimersByTime(50);
    playChipBet(); // shares `'call'` throttle key with playChipCall
    expect(ctx.createdBufferSources).toHaveLength(1);

    // Different sound type (Bet/Raise) is NOT blocked by Call's throttle!
    ctx.createdBufferSources.length = 0;
    ctx.createdFilters.length = 0;
    ctx.createdOscillators.length = 0;

    playChipRaise();
    expect(ctx.createdBufferSources).toHaveLength(1); // strictly 1 hit (no 2-hit / 4-hit!)
    expect(ctx.createdOscillators).toHaveLength(1);

    const raiseBandpass = ctx.createdFilters.find((f) => f.type === 'bandpass')!;
    const raiseLowpass = ctx.createdFilters.find((f) => f.type === 'lowpass')!;
    const raiseBandFreq = raiseBandpass.frequency.setValueAtTime.mock.calls[0][0] as number;
    expect(raiseBandFreq).toBeGreaterThanOrEqual(950 * 0.95);
    expect(raiseBandFreq).toBeLessThanOrEqual(1200 * 1.05);
    expect(raiseBandFreq).toBeLessThan(callBandFreq); // Raise is lower & weightier than Call
    expect(raiseLowpass.frequency.setValueAtTime.mock.calls[0][0]).toBe(CHIP_OUTPUT_LOWPASS_HZ);

    // After >= 80ms, Call plays cleanly again
    vi.advanceTimersByTime(40); // total 90ms since first Call
    const countBeforeSecondCall = ctx.createdBufferSources.length;
    playChipCall();
    expect(ctx.createdBufferSources.length).toBe(countBeforeSecondCall + 1);

    // 3. Check is a single soft felt tap (1 noise + 1 low body thump, NOT 2-hit), Fold is pure noise
    ctx.createdBufferSources.length = 0;
    ctx.createdOscillators.length = 0;
    playCheck();
    expect(ctx.createdBufferSources).toHaveLength(1);
    expect(ctx.createdOscillators).toHaveLength(1);

    ctx.createdBufferSources.length = 0;
    ctx.createdOscillators.length = 0;
    playFold();
    expect(ctx.createdBufferSources).toHaveLength(1);
    expect(ctx.createdOscillators).toHaveLength(0);

    // 4. All-In keeps dramatic multi-chip clay cascade without any high-pitched >2.8kHz oscillator
    ctx.createdBufferSources.length = 0;
    ctx.createdOscillators.length = 0;
    playAllIn();
    expect(ctx.createdBufferSources.length).toBeGreaterThanOrEqual(4);
    for (const osc of ctx.createdOscillators) {
      const f = osc.frequency.setValueAtTime.mock.calls[0][0] as number;
      expect(f).toBeLessThan(250);
    }

    // 5. White noise buffer was created strictly ONCE and reused across every action sound
    expect(ctx.createBuffer.mock.calls.length - kickCreateBufCalls).toBe(1);
  });

  it('synthesizes coated-card carousel ticks (2.2~3kHz clarity + cooldown) & card flip sweep/snap, primed on first gesture and gated by mute', () => {
    expect(CAROUSEL_TICK_COOLDOWN_MS).toBeGreaterThanOrEqual(30);
    expect(CARD_FRICTION_CLARITY_HZ).toBeGreaterThanOrEqual(2200);
    expect(CARD_FRICTION_CLARITY_HZ).toBeLessThanOrEqual(3000);

    // Defense #1 & #2: primeAudioOnGesture unlocks AudioContext with silent buffer + sets audioSession playback
    MockAudioContext.nextInitialState = 'suspended';
    primeAudioOnGesture();
    expect(env.audioSession.type).toBe('playback');
    expect(MockAudioContext.instances).toHaveLength(1);
    const ctx = MockAudioContext.instances[0];
    expect(ctx.resumeCalls).toBeGreaterThanOrEqual(1);
    expect(ctx.bufferSourceCount).toBe(1); // 1-sample silent unlock kick

    // Simulate resolved running state
    ctx.state = 'running';
    ctx.currentTime = 1.0;
    ctx.createdBufferSources.length = 0;
    ctx.createdFilters.length = 0;
    ctx.createdOscillators.length = 0;

    // Carousel tick emits coated friction + 2.2~3.0kHz clarity layer
    playCardCarouselTick(1.4);
    expect(ctx.createdBufferSources.length).toBe(2);
    const clarityFreqs = ctx.createdFilters
      .filter((f) => f.type === 'bandpass')
      .map((f) => f.frequency.setValueAtTime.mock.calls[0][0] as number);
    expect(clarityFreqs.some((f) => f >= 2200 && f <= 3000)).toBe(true);

    // Rapid tick within cooldown is suppressed
    vi.advanceTimersByTime(15);
    playCardCarouselTick(2.0);
    expect(ctx.createdBufferSources.length).toBe(2);

    // After cooldown expires, tick fires again
    vi.advanceTimersByTime(35);
    playCardCarouselTick(2.0);
    expect(ctx.createdBufferSources.length).toBe(4);

    // Card flip emits sweep + landing snap ("스윽- 착!")
    ctx.createdBufferSources.length = 0;
    ctx.createdFilters.length = 0;
    ctx.createdOscillators.length = 0;
    playCardFlip();
    expect(ctx.createdBufferSources.length).toBe(4);
    expect(ctx.createdOscillators.length).toBe(1);
    const flipBandFreqs = ctx.createdFilters
      .filter((f) => f.type === 'bandpass')
      .map((f) => f.frequency.setValueAtTime.mock.calls[0][0] as number);
    expect(flipBandFreqs.some((f) => f >= 2200 && f <= 3000)).toBe(true);

    // Muted global toggle strictly silences both new card SFX & gesture priming
    setSoundEnabled(false);
    vi.advanceTimersByTime(200);
    ctx.createdBufferSources.length = 0;
    ctx.createdOscillators.length = 0;
    primeAudioOnGesture();
    playCardCarouselTick(1.2);
    playCardFlip();
    expect(ctx.createdBufferSources.length).toBe(0);
    expect(ctx.createdOscillators.length).toBe(0);
  });

  it('unlocks synchronously without thrashing across same-tap events, recovers via pointerup/focus, and runs 1-time silent WAV fallback when audioSession is unsupported', async () => {
    // Remove navigator.audioSession to simulate older iOS / in-app WebViews
    Object.defineProperty(globalThis, 'navigator', {
      value: {},
      configurable: true,
      writable: true,
    });

    let htmlPlayAttempts = 0;
    let shouldRejectNextHtmlPlay = true;
    const htmlAudioInstances: Array<{
      src: string;
      attrs: Map<string, string>;
      paused: boolean;
      play: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
    }> = [];

    class MockHtmlAudio {
      preload = '';
      muted = false;
      currentTime = 0;
      playsInline = false;
      src = '';
      paused = true;
      attrs = new Map<string, string>();
      setAttribute = vi.fn((k: string, v: string) => {
        this.attrs.set(k, v);
      });
      pause = vi.fn(() => {
        this.paused = true;
      });
      play = vi.fn(() => {
        htmlPlayAttempts += 1;
        if (shouldRejectNextHtmlPlay) {
          return Promise.reject(new Error('NotAllowedError'));
        }
        this.paused = false;
        return Promise.resolve();
      });
      constructor() {
        htmlAudioInstances.push(this);
      }
    }

    const prevAudio = (globalThis as { Audio?: unknown }).Audio;
    Object.defineProperty(globalThis, 'Audio', {
      value: MockHtmlAudio,
      configurable: true,
      writable: true,
    });

    try {
      installAudioUnlockListeners();

      // Simulate fresh Incognito context starting in 'suspended' across a single tap sequence:
      // touchstart -> pointerdown -> touchend -> pointerup -> click
      MockAudioContext.nextInitialState = 'suspended';
      env.dispatchWindow('touchstart');
      expect(MockAudioContext.instances).toHaveLength(1);
      const ctx1 = MockAudioContext.instances[0];
      expect(ctx1.resumeCalls).toBe(1);
      expect(ctx1.bufferSourceCount).toBe(1);
      // touchstart alone should NOT run HTMLAudio fallback yet (waits for activation release)
      expect(htmlPlayAttempts).toBe(0);

      // Same tap: pointerdown & touchend must NOT close/thrash in-flight ctx1
      env.dispatchWindow('pointerdown');
      env.dispatchWindow('touchend');
      expect(MockAudioContext.instances).toHaveLength(1);
      expect(ctx1.closeCalls).toBe(0);
      expect(ctx1.resumeCalls).toBeGreaterThanOrEqual(1);
      expect(htmlPlayAttempts).toBe(1); // attempted on touchend, rejected silently

      // Let rejected HTMLAudio promise settle quietly; next valid tap (pointerup) succeeds once!
      await vi.advanceTimersByTimeAsync(10);
      expect(__getAudioDiagnosticsForTest().silentHtmlAudioUnlocked).toBe(false);
      expect(ctx1.state).toBe('running');

      shouldRejectNextHtmlPlay = false;
      env.dispatchWindow('pointerup');
      await vi.advanceTimersByTimeAsync(10);
      expect(htmlPlayAttempts).toBe(2);
      expect(__getAudioDiagnosticsForTest().silentHtmlAudioUnlocked).toBe(true);
      expect(htmlAudioInstances[0].src).toBe(SILENT_UNLOCK_WAV_DATA_URI);
      expect(htmlAudioInstances[0].attrs.get('playsinline')).toBe('true');

      // Further clicks do NOT re-play the 1-time silent WAV fallback
      env.dispatchWindow('click');
      await vi.advanceTimersByTimeAsync(10);
      expect(htmlPlayAttempts).toBe(2);

      // Simulate focus recovery when audio dropped to 'suspended' (e.g. in-app overlay closed)
      ctx1.state = 'suspended';
      env.dispatchWindow('focus');
      expect(__getAudioDiagnosticsForTest().needsAudioRecovery).toBe(true);
      expect(__getAudioDiagnosticsForTest().silentHtmlAudioUnlocked).toBe(false);

      // pointerup synchronously recovers into fresh running ctx2 + re-runs silent WAV fallback
      MockAudioContext.nextInitialState = 'running';
      env.dispatchWindow('pointerup');
      await vi.advanceTimersByTimeAsync(10);
      expect(ctx1.closeCalls).toBe(1);
      expect(MockAudioContext.instances).toHaveLength(2);
      expect(__getAudioDiagnosticsForTest().contextState).toBe('running');
      expect(__getAudioDiagnosticsForTest().silentHtmlAudioUnlocked).toBe(true);

      // User manually mutes via toggle -> global gestures must NEVER unmute or play silent WAV
      setSoundEnabled(false);
      const attemptsBeforeMute = htmlPlayAttempts;
      env.setVisibilityState('hidden');
      env.dispatchDocument('visibilitychange');
      env.setVisibilityState('visible');
      env.dispatchDocument('visibilitychange');
      env.dispatchWindow('focus');
      env.dispatchWindow('pointerup');
      env.dispatchWindow('click');
      env.dispatchWindow('keydown');
      expect(isSoundEnabled()).toBe(false);
      expect(htmlPlayAttempts).toBe(attemptsBeforeMute);

      // Turning sound back ON via existing toggle runs sync unlock + silent WAV fallback + 1 confirm click
      expect(toggleSoundEnabled()).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(MockAudioContext.instances).toHaveLength(3);
      expect(__getAudioDiagnosticsForTest().contextState).toBe('running');
      expect(htmlPlayAttempts).toBe(attemptsBeforeMute + 1);
    } finally {
      Object.defineProperty(globalThis, 'Audio', {
        value: prevAudio,
        configurable: true,
        writable: true,
      });
    }
  });
});
