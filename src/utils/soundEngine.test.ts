import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __getAudioDiagnosticsForTest,
  __resetSoundStoreForTest,
  classifyActionSound,
  ensureAudioRunning,
  installAudioUnlockListeners,
  isSoundEnabled,
  isSoundMuted,
  playActionSoundByText,
  playAllIn,
  playBadgeUnlock,
  playChipBet,
  playDealHoleCards,
  playPotWin,
  playTimerWarningBeep,
  setSoundEnabled,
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
    return {
      buffer: null,
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
  });

  createBiquadFilter = vi.fn(() => ({
    type: 'bandpass',
    frequency: new MockAudioParam(),
    Q: new MockAudioParam(),
    connect: vi.fn(),
  }));

  createGain = vi.fn(() => ({
    gain: new MockAudioParam(),
    connect: vi.fn(),
  }));

  createOscillator = vi.fn(() => {
    this.oscillatorCount += 1;
    return {
      type: 'sine',
      frequency: new MockAudioParam(),
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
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
});
