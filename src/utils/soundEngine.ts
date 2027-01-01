import { useSyncExternalStore } from 'react';

export const SOUND_ENABLED_STORAGE_KEY = 'pocket_arena_sound_enabled';
const LEGACY_UI_PREFS_KEY = 'holdem_ui_prefs';

type SoundListener = () => void;

interface NavigatorWithAudioSession extends Navigator {
  audioSession?: {
    type: 'auto' | 'playback' | 'transient' | 'transient-solo' | 'ambient' | 'play-and-record';
  };
}

export interface EnsureAudioRunningOptions {
  /** True when invoked synchronously inside a user gesture (touchstart/touchend/pointerdown/click/keydown/toggle) */
  fromUserGesture?: boolean;
  /** Forces closing and recreating the AudioContext immediately */
  forceRecreate?: boolean;
}

const ZOMBIE_CLOCK_STALL_MS = 250;
const POST_RESUME_VERIFY_MS = 160;

const listeners = new Set<SoundListener>();
let soundEnabledState: boolean = readInitialSoundEnabled();
let sharedAudioCtx: AudioContext | null = null;
let cachedNoiseBuffer: AudioBuffer | null = null;
let unlockListenersInstalled = false;
let uninstallListenersFn: (() => void) | null = null;
let needsAudioRecovery = false;
let wasDocumentHidden = false;
let lastObservedTime = -1;
let lastObservedPerfNow = 0;
let postResumeCheckTimer: ReturnType<typeof setTimeout> | null = null;
let inFlightResumeCtx: AudioContext | null = null;

function readInitialSoundEnabled(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const direct = window.localStorage.getItem(SOUND_ENABLED_STORAGE_KEY);
    if (direct === 'true') return true;
    if (direct === 'false') return false;

    // One-time migration from legacy `holdem_ui_prefs.timerSoundEnabled`
    const legacyRaw = window.localStorage.getItem(LEGACY_UI_PREFS_KEY);
    if (legacyRaw) {
      const parsed = JSON.parse(legacyRaw) as { timerSoundEnabled?: unknown } | null;
      if (parsed && typeof parsed.timerSoundEnabled === 'boolean') {
        window.localStorage.setItem(SOUND_ENABLED_STORAGE_KEY, String(parsed.timerSoundEnabled));
        return parsed.timerSoundEnabled;
      }
    }
  } catch {
    // Ignore storage access errors (private mode / SSR / test env)
  }
  return true;
}

function persistSoundEnabled(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SOUND_ENABLED_STORAGE_KEY, String(enabled));
  } catch {
    // Ignore storage quota errors
  }
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function subscribeSoundEnabled(listener: SoundListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isSoundEnabled(): boolean {
  return soundEnabledState;
}

export function isSoundMuted(): boolean {
  return !soundEnabledState;
}

/**
 * Sets global app sound ON/OFF (`pocket_arena_sound_enabled`).
 * Single Source of Truth (SSOT): immediately persists to localStorage and notifies subscribers.
 * When transitioning OFF -> ON, synchronously runs `ensureAudioRunning({ forceRecreate: true })`
 * inside the click gesture as a hard-reset escape hatch and plays 1 crisp confirmation click.
 */
export function setSoundEnabled(next: boolean): void {
  const prev = soundEnabledState;
  soundEnabledState = Boolean(next);
  persistSoundEnabled(soundEnabledState);
  notifyListeners();

  if (!prev && soundEnabledState) {
    const ctx = ensureAudioRunning({ fromUserGesture: true, forceRecreate: true });
    if (!ctx) return;

    if ((ctx.state as string) === 'running') {
      playToggleConfirmClick();
      return;
    }

    const playAfterResume = (targetCtx: AudioContext, allowRetryRecreate: boolean) => {
      try {
        const result = targetCtx.resume();
        if (result && typeof result.then === 'function') {
          void result
            .then(() => {
              if (!soundEnabledState || targetCtx !== sharedAudioCtx) return;
              if ((targetCtx.state as string) === 'running') {
                playToggleConfirmClick();
              } else if (allowRetryRecreate) {
                const fresh = recreateAudioContext(true);
                if (!fresh) return;
                if ((fresh.state as string) === 'running') {
                  playToggleConfirmClick();
                } else {
                  playAfterResume(fresh, false);
                }
              }
            })
            .catch(() => {
              if (!soundEnabledState || !allowRetryRecreate) return;
              const fresh = recreateAudioContext(true);
              if (fresh && (fresh.state as string) === 'running') {
                playToggleConfirmClick();
              }
            });
        } else if (soundEnabledState && (targetCtx.state as string) === 'running') {
          playToggleConfirmClick();
        }
      } catch {
        // Ignore resume errors in restricted environments
      }
    };

    playAfterResume(ctx, true);
  }
}

export function toggleSoundEnabled(): boolean {
  const next = !soundEnabledState;
  setSoundEnabled(next);
  return next;
}

/**
 * React hook subscribed to global sound ON/OFF state across all views.
 */
export function useSoundEnabled(): {
  soundEnabled: boolean;
  setSoundEnabled: (next: boolean) => void;
  toggleSoundEnabled: () => boolean;
} {
  const soundEnabled = useSyncExternalStore(
    subscribeSoundEnabled,
    isSoundEnabled,
    () => true,
  );

  return {
    soundEnabled,
    setSoundEnabled,
    toggleSoundEnabled,
  };
}

/** Test-only helper to re-hydrate state from localStorage and reset AudioContext/recovery state */
export function __resetSoundStoreForTest(): void {
  clearPostResumeCheckTimer();
  if (uninstallListenersFn) {
    uninstallListenersFn();
    uninstallListenersFn = null;
  }
  unlockListenersInstalled = false;
  closeAudioContextSafely(sharedAudioCtx);
  sharedAudioCtx = null;
  cachedNoiseBuffer = null;
  needsAudioRecovery = false;
  wasDocumentHidden = false;
  lastObservedTime = -1;
  lastObservedPerfNow = 0;
  inFlightResumeCtx = null;
  soundEnabledState = readInitialSoundEnabled();
  notifyListeners();
}

/** Test-only inspection helper for iOS recovery diagnostics */
export function __getAudioDiagnosticsForTest(): {
  hasContext: boolean;
  contextState: string | null;
  needsAudioRecovery: boolean;
  listenersInstalled: boolean;
} {
  return {
    hasContext: sharedAudioCtx !== null,
    contextState: sharedAudioCtx ? (sharedAudioCtx.state as string) : null,
    needsAudioRecovery,
    listenersInstalled: unlockListenersInstalled,
  };
}

// ----------------------------------------------------------------------------
// Web Audio Context Management, iOS/Android Background Recovery & Zombie Recreation
// ----------------------------------------------------------------------------

function getNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function getAudioContextConstructor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext ||
    null
  );
}

/**
 * Configures iOS 16.4+ Safari `navigator.audioSession.type = 'playback'` so in-game SFX
 * and TTS stay consistent even when the hardware mute switch is toggled.
 * In-app mute is strictly enforced at the top of every playback function via `soundEnabledState`.
 */
function configureAudioSession(): void {
  if (typeof navigator === 'undefined') return;
  try {
    const nav = navigator as NavigatorWithAudioSession;
    if (nav.audioSession && nav.audioSession.type !== 'playback') {
      nav.audioSession.type = 'playback';
    }
  } catch {
    // Ignore on browsers where audioSession is unsupported or read-only
  }
}

function clearPostResumeCheckTimer(): void {
  if (postResumeCheckTimer !== null) {
    clearTimeout(postResumeCheckTimer);
    postResumeCheckTimer = null;
  }
}

function safeCurrentTime(ctx: AudioContext): number {
  try {
    const ct = ctx.currentTime;
    return typeof ct === 'number' && Number.isFinite(ct) ? ct : 0;
  } catch {
    return 0;
  }
}

function closeAudioContextSafely(ctx: AudioContext | null): void {
  if (!ctx) return;
  try {
    // Detach listener first so async 'closed' transition never flags the replacement context
    ctx.onstatechange = null;
  } catch {
    // ignore
  }
  try {
    const res = ctx.close();
    if (res && typeof res.catch === 'function') {
      void res.catch(() => {});
    }
  } catch {
    // ignore close errors on already-closed or broken iOS WebKit contexts
  }
}

function attachStateChangeListener(ctx: AudioContext): void {
  try {
    ctx.onstatechange = () => {
      if (ctx !== sharedAudioCtx) return;
      const state = ctx.state as string;
      if (state === 'interrupted' || state === 'closed' || state === 'suspended') {
        needsAudioRecovery = true;
      } else if (state === 'running') {
        lastObservedTime = safeCurrentTime(ctx);
        lastObservedPerfNow = getNowMs();
      }
    };
  } catch {
    // ignore if environment doesn't support onstatechange assignment
  }
}

/**
 * Schedules a 1-sample silent buffer on iOS WebKit inside a user gesture to immediately
 * wake the native audio render thread without producing any audible sound.
 */
function kickAudioContext(ctx: AudioContext): void {
  if (!soundEnabledState) return;
  try {
    if (typeof ctx.createBuffer !== 'function' || typeof ctx.createBufferSource !== 'function') {
      return;
    }
    const sampleRate =
      typeof ctx.sampleRate === 'number' && ctx.sampleRate >= 8000 ? ctx.sampleRate : 22050;
    const buffer = ctx.createBuffer(1, 1, sampleRate);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start(0);
  } catch {
    // Ignore in restricted or mocked AudioContext environments
  }
}

/**
 * Tracks `ctx.currentTime` progress against wall-clock time to detect iOS WebKit "zombie"
 * AudioContexts that report `state === 'running'` while their audio clock stays frozen.
 */
function isAudioClockFrozen(ctx: AudioContext): boolean {
  const nowMs = getNowMs();
  const ct = safeCurrentTime(ctx);

  if (lastObservedTime < 0 || lastObservedPerfNow <= 0) {
    lastObservedTime = ct;
    lastObservedPerfNow = nowMs;
    return false;
  }

  if (ct > lastObservedTime) {
    lastObservedTime = ct;
    lastObservedPerfNow = nowMs;
    return false;
  }

  return nowMs - lastObservedPerfNow >= ZOMBIE_CLOCK_STALL_MS;
}

/**
 * Verifies shortly after a resume/recreate that `ctx.state === 'running'` AND `ctx.currentTime`
 * actually advanced. If frozen or stuck non-running, marks `needsAudioRecovery = true` and
 * closes/recreates the zombie context.
 */
function schedulePostResumeHealthCheck(ctx: AudioContext): void {
  clearPostResumeCheckTimer();
  const baselineTime = safeCurrentTime(ctx);

  postResumeCheckTimer = setTimeout(() => {
    postResumeCheckTimer = null;
    if (ctx !== sharedAudioCtx || !soundEnabledState) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

    const state = ctx.state as string;
    const currentTime = safeCurrentTime(ctx);
    if (state !== 'running' || currentTime <= baselineTime) {
      needsAudioRecovery = true;
      const fresh = recreateAudioContext(false);
      // If recreated outside a user gesture and still not running, keep recovery armed for next tap
      if (!fresh || (fresh.state as string) !== 'running') {
        needsAudioRecovery = true;
      }
    } else {
      lastObservedTime = currentTime;
      lastObservedPerfNow = getNowMs();
    }
  }, POST_RESUME_VERIFY_MS);
}

/**
 * Destroys the current AudioContext (ignoring close errors), clears cached buffers,
 * and constructs a brand-new AudioContext instance ready for immediate playback.
 */
function recreateAudioContext(fromUserGesture: boolean): AudioContext | null {
  configureAudioSession();
  clearPostResumeCheckTimer();

  const Ctor = getAudioContextConstructor();
  if (!Ctor) return null;

  const oldCtx = sharedAudioCtx;
  sharedAudioCtx = null;
  cachedNoiseBuffer = null;
  inFlightResumeCtx = null;
  closeAudioContextSafely(oldCtx);

  let nextCtx: AudioContext;
  try {
    nextCtx = new Ctor();
  } catch {
    needsAudioRecovery = true;
    return null;
  }

  sharedAudioCtx = nextCtx;
  const nextState = nextCtx.state as string;
  // Keep recovery armed whenever the context is not yet confirmed `'running'`
  needsAudioRecovery = nextState !== 'running';
  lastObservedTime = safeCurrentTime(nextCtx);
  lastObservedPerfNow = getNowMs();
  attachStateChangeListener(nextCtx);

  if (fromUserGesture) {
    kickAudioContext(nextCtx);
  }

  if (nextState !== 'running') {
    try {
      inFlightResumeCtx = nextCtx;
      const resumeResult = nextCtx.resume();
      if (resumeResult && typeof resumeResult.then === 'function') {
        void resumeResult
          .then(() => {
            if (inFlightResumeCtx === nextCtx) inFlightResumeCtx = null;
            if (nextCtx !== sharedAudioCtx) return;
            if ((nextCtx.state as string) !== 'running') {
              needsAudioRecovery = true;
            } else {
              needsAudioRecovery = false;
              schedulePostResumeHealthCheck(nextCtx);
            }
          })
          .catch(() => {
            if (inFlightResumeCtx === nextCtx) inFlightResumeCtx = null;
            if (nextCtx === sharedAudioCtx) {
              needsAudioRecovery = true;
            }
          });
      } else {
        inFlightResumeCtx = null;
      }
    } catch {
      inFlightResumeCtx = null;
      needsAudioRecovery = true;
    }
  } else if (fromUserGesture) {
    schedulePostResumeHealthCheck(nextCtx);
  }

  return nextCtx;
}

/**
 * Synchronously ensures the shared AudioContext is alive and running.
 * - Handles `state !== 'running'` broadly (including iOS `'interrupted'`, Android `'suspended'`, `'closed'`).
 * - Never pre-creates a locked AudioContext before the user's first gesture.
 * - When `needsAudioRecovery` is set, or state is `'interrupted'`/`'closed'`, or `currentTime`
 *   is frozen (zombie context), closes the broken context and replaces it with a fresh instance.
 */
export function ensureAudioRunning(options: EnsureAudioRunningOptions = {}): AudioContext | null {
  const fromUserGesture = options.fromUserGesture ?? true;
  const forceRecreate = options.forceRecreate ?? false;

  configureAudioSession();

  const Ctor = getAudioContextConstructor();
  if (!Ctor) return null;

  // Never pre-create a locked AudioContext before the user's first gesture
  if (!sharedAudioCtx && !fromUserGesture) return null;

  if (forceRecreate || !sharedAudioCtx) {
    return recreateAudioContext(fromUserGesture);
  }

  const ctx = sharedAudioCtx;
  const state = ctx.state as string;
  const clockFrozen = state === 'running' && isAudioClockFrozen(ctx);

  const mustRecreate =
    state === 'interrupted' ||
    state === 'closed' ||
    clockFrozen ||
    (needsAudioRecovery && fromUserGesture);

  if (mustRecreate) {
    return recreateAudioContext(fromUserGesture);
  }

  if (state !== 'running') {
    if (inFlightResumeCtx === ctx && !fromUserGesture) {
      return sharedAudioCtx;
    }
    if (fromUserGesture) {
      kickAudioContext(ctx);
    }
    try {
      inFlightResumeCtx = ctx;
      const resumeResult = ctx.resume();
      if (resumeResult && typeof resumeResult.then === 'function') {
        void resumeResult
          .then(() => {
            if (inFlightResumeCtx === ctx) inFlightResumeCtx = null;
            if (ctx !== sharedAudioCtx) return;
            if ((ctx.state as string) !== 'running') {
              needsAudioRecovery = true;
              const fresh = recreateAudioContext(fromUserGesture);
              if (!fresh || (fresh.state as string) !== 'running') {
                needsAudioRecovery = true;
              }
            } else {
              schedulePostResumeHealthCheck(ctx);
            }
          })
          .catch(() => {
            if (inFlightResumeCtx === ctx) inFlightResumeCtx = null;
            if (ctx !== sharedAudioCtx) return;
            needsAudioRecovery = true;
            if (fromUserGesture) {
              const fresh = recreateAudioContext(true);
              if (!fresh || (fresh.state as string) !== 'running') {
                needsAudioRecovery = true;
              }
            }
          });
      } else {
        inFlightResumeCtx = null;
      }
    } catch {
      inFlightResumeCtx = null;
      needsAudioRecovery = true;
      if (fromUserGesture) {
        return recreateAudioContext(true);
      }
    }
  }

  return sharedAudioCtx;
}

export function unlockAudioContext(): void {
  if (!soundEnabledState) return;
  ensureAudioRunning({ fromUserGesture: true });
}

/**
 * Installs persistent app-lifecycle & gesture recovery listeners so iOS Safari / in-app WKWebView /
 * Android Chrome recover cleanly after backgrounding, app switching, Siri/calls, or BFCache restore.
 */
export function installAudioUnlockListeners(): void {
  if (typeof window === 'undefined' || unlockListenersInstalled) return;
  unlockListenersInstalled = true;

  configureAudioSession();

  const handleVisibilityChange = () => {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') {
      wasDocumentHidden = true;
      needsAudioRecovery = true;
      clearPostResumeCheckTimer();
    } else if (document.visibilityState === 'visible') {
      configureAudioSession();
      if (wasDocumentHidden || sharedAudioCtx !== null) {
        needsAudioRecovery = true;
      }
      wasDocumentHidden = false;
    }
  };

  const handlePageShow = (event: PageTransitionEvent) => {
    configureAudioSession();
    if (event.persisted || wasDocumentHidden || sharedAudioCtx !== null) {
      needsAudioRecovery = true;
    }
    wasDocumentHidden = false;
  };

  const handleUserGesture = () => {
    // Strictly respect in-game mute toggle: keep recovery pending until unmuted
    if (!soundEnabledState) return;

    // Fast path on healthy running context: check clock only, avoid unnecessary allocations
    if (
      sharedAudioCtx &&
      !needsAudioRecovery &&
      (sharedAudioCtx.state as string) === 'running' &&
      !isAudioClockFrozen(sharedAudioCtx)
    ) {
      return;
    }

    ensureAudioRunning({ fromUserGesture: true });
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }
  window.addEventListener('pageshow', handlePageShow);
  window.addEventListener('touchstart', handleUserGesture, { capture: true, passive: true });
  window.addEventListener('touchend', handleUserGesture, { capture: true, passive: true });
  window.addEventListener('pointerdown', handleUserGesture, { capture: true, passive: true });
  window.addEventListener('click', handleUserGesture, { capture: true, passive: true });
  window.addEventListener('keydown', handleUserGesture, { capture: true, passive: true });

  uninstallListenersFn = () => {
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    window.removeEventListener('pageshow', handlePageShow);
    window.removeEventListener('touchstart', handleUserGesture, true);
    window.removeEventListener('touchend', handleUserGesture, true);
    window.removeEventListener('pointerdown', handleUserGesture, true);
    window.removeEventListener('click', handleUserGesture, true);
    window.removeEventListener('keydown', handleUserGesture, true);
  };
}

function getPlayableContext(): AudioContext | null {
  if (!soundEnabledState) return null;
  const ctx = ensureAudioRunning({ fromUserGesture: false });
  if (!ctx) return null;
  if ((ctx.state as string) !== 'running') return null;
  return ctx;
}

function getWhiteNoiseBuffer(ctx: AudioContext): AudioBuffer {
  if (cachedNoiseBuffer && cachedNoiseBuffer.sampleRate === ctx.sampleRate) {
    return cachedNoiseBuffer;
  }
  const length = Math.floor(ctx.sampleRate * 0.5);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) {
    data[i] = Math.random() * 2 - 1;
  }
  cachedNoiseBuffer = buffer;
  return buffer;
}

// ----------------------------------------------------------------------------
// Primitive Synthesizers (Tactile Poker Acoustics — Zero External Files)
// ----------------------------------------------------------------------------

function scheduleNoiseBurst(
  ctx: AudioContext,
  startTime: number,
  duration: number,
  opts: {
    filterType: BiquadFilterType;
    freqStart: number;
    freqEnd?: number;
    q?: number;
    peakGain: number;
    attack?: number;
  },
): void {
  const src = ctx.createBufferSource();
  src.buffer = getWhiteNoiseBuffer(ctx);

  const filter = ctx.createBiquadFilter();
  filter.type = opts.filterType;
  filter.frequency.setValueAtTime(opts.freqStart, startTime);
  if (opts.freqEnd !== undefined) {
    filter.frequency.exponentialRampToValueAtTime(
      Math.max(40, opts.freqEnd),
      startTime + duration,
    );
  }
  filter.Q.setValueAtTime(opts.q ?? 1.2, startTime);

  const gain = ctx.createGain();
  const attack = Math.min(opts.attack ?? 0.008, duration * 0.4);
  gain.gain.setValueAtTime(0.0001, startTime);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, opts.peakGain), startTime + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

  src.connect(filter);
  filter.connect(gain);
  gain.connect(ctx.destination);

  src.start(startTime);
  src.stop(startTime + duration + 0.015);
}

function scheduleTone(
  ctx: AudioContext,
  startTime: number,
  duration: number,
  opts: {
    type?: OscillatorType;
    freqStart: number;
    freqEnd?: number;
    peakGain: number;
    attack?: number;
  },
): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();

  osc.type = opts.type ?? 'sine';
  osc.frequency.setValueAtTime(opts.freqStart, startTime);
  if (opts.freqEnd !== undefined) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(25, opts.freqEnd), startTime + duration);
  }

  const attack = Math.min(opts.attack ?? 0.008, duration * 0.35);
  gain.gain.setValueAtTime(0.0001, startTime);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, opts.peakGain), startTime + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

  osc.connect(gain);
  gain.connect(ctx.destination);

  osc.start(startTime);
  osc.stop(startTime + duration + 0.015);
}

/** Single ceramic/clay poker chip click transient */
function scheduleChipClink(
  ctx: AudioContext,
  startTime: number,
  pitchMult = 1,
  gainMult = 1,
): void {
  // Crisp ceramic click burst
  scheduleNoiseBurst(ctx, startTime, 0.032, {
    filterType: 'bandpass',
    freqStart: 4400 * pitchMult,
    freqEnd: 3200 * pitchMult,
    q: 4.5,
    peakGain: 0.11 * gainMult,
    attack: 0.002,
  });
  // Dual ceramic ring partials
  scheduleTone(ctx, startTime, 0.042, {
    type: 'triangle',
    freqStart: 3950 * pitchMult,
    freqEnd: 3450 * pitchMult,
    peakGain: 0.048 * gainMult,
    attack: 0.002,
  });
  scheduleTone(ctx, startTime, 0.028, {
    type: 'sine',
    freqStart: 5650 * pitchMult,
    peakGain: 0.028 * gainMult,
    attack: 0.002,
  });
}

/** Single plastic playing card slide + felt snap */
function scheduleCardFlick(
  ctx: AudioContext,
  startTime: number,
  opts: { brightness?: number; heavyBody?: boolean; gain?: number } = {},
): void {
  const bright = opts.brightness ?? 1;
  const vol = opts.gain ?? 1;

  // Felt air-slide ("휙")
  scheduleNoiseBurst(ctx, startTime, 0.052, {
    filterType: 'bandpass',
    freqStart: 1250 * bright,
    freqEnd: 2400 * bright,
    q: 1.4,
    peakGain: 0.085 * vol,
    attack: 0.01,
  });
  // Card edge snap ("탁")
  scheduleNoiseBurst(ctx, startTime + 0.03, 0.026, {
    filterType: 'highpass',
    freqStart: 2300 * bright,
    q: 1.2,
    peakGain: 0.105 * vol,
    attack: 0.003,
  });
  // Subtle felt body tap
  scheduleTone(ctx, startTime + 0.03, opts.heavyBody ? 0.16 : 0.055, {
    type: 'sine',
    freqStart: opts.heavyBody ? 195 : 265,
    freqEnd: opts.heavyBody ? 115 : 140,
    peakGain: (opts.heavyBody ? 0.095 : 0.045) * vol,
    attack: 0.003,
  });
  if (opts.heavyBody) {
    // Subtle deep river resonance overtone
    scheduleTone(ctx, startTime + 0.035, 0.19, {
      type: 'triangle',
      freqStart: 292,
      freqEnd: 220,
      peakGain: 0.032 * vol,
      attack: 0.012,
    });
  }
}

// ----------------------------------------------------------------------------
// Public Sound API (Strictly Gated by Global `isSoundEnabled()`)
// ----------------------------------------------------------------------------

/** Subtle confirmation click when user switches global sound OFF -> ON */
export function playToggleConfirmClick(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    scheduleTone(ctx, now, 0.055, {
      type: 'sine',
      freqStart: 1280,
      freqEnd: 920,
      peakGain: 0.065,
      attack: 0.004,
    });
  } catch {
    // ignore
  }
}

/** Preserved 5..1s turn countdown warning beep (unified under global sound ON/OFF) */
export function playTimerWarningBeep(secondsLeft: number): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const isFinalSecond = secondsLeft <= 1;
    scheduleTone(ctx, now, isFinalSecond ? 0.16 : 0.095, {
      type: 'sine',
      freqStart: isFinalSecond ? 1046.5 : 880,
      peakGain: isFinalSecond ? 0.105 : 0.072,
      attack: 0.01,
    });
  } catch {
    // ignore
  }
}

/** 1. Receiving my 2 private hole cards: 2 rapid felt card slides (~95ms apart) */
export function playDealHoleCards(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    scheduleCardFlick(ctx, now, { brightness: 0.96, gain: 0.95 });
    scheduleCardFlick(ctx, now + 0.095, { brightness: 1.08, gain: 1.0 });
  } catch {
    // ignore
  }
}

/** 2. Community board reveal: Flop (3x @ 85ms), Turn (crisp 1x), River (resonant 1x) */
export function playDealCommunity(street: 'flop' | 'turn' | 'river'): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    if (street === 'flop') {
      scheduleCardFlick(ctx, now, { brightness: 0.95, gain: 0.95 });
      scheduleCardFlick(ctx, now + 0.085, { brightness: 1.05, gain: 1.0 });
      scheduleCardFlick(ctx, now + 0.17, { brightness: 1.14, gain: 1.05 });
    } else if (street === 'turn') {
      scheduleCardFlick(ctx, now, { brightness: 1.12, gain: 1.05 });
    } else {
      scheduleCardFlick(ctx, now, { brightness: 0.88, heavyBody: true, gain: 1.1 });
    }
  } catch {
    // ignore
  }
}

/** 3A. Bet / Call ceramic chip click (2 micro-clinks) */
export function playChipBet(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    scheduleChipClink(ctx, now, 0.98, 0.95);
    scheduleChipClink(ctx, now + 0.036, 1.07, 0.8);
  } catch {
    // ignore
  }
}

/** 3B. Raise ceramic chip cascade (4 crisp staggered clicks) */
export function playChipRaise(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    scheduleChipClink(ctx, now, 0.94, 0.9);
    scheduleChipClink(ctx, now + 0.038, 1.02, 0.98);
    scheduleChipClink(ctx, now + 0.074, 1.11, 1.0);
    scheduleChipClink(ctx, now + 0.114, 1.18, 0.85);
  } catch {
    // ignore
  }
}

/** 4. Check: double wooden table finger knock ("톡-톡", ~110ms apart) */
export function playCheck(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const knock = (t: number, pitch: number, gain: number) => {
      scheduleTone(ctx, t, 0.055, {
        type: 'triangle',
        freqStart: 225 * pitch,
        freqEnd: 92 * pitch,
        peakGain: 0.125 * gain,
        attack: 0.003,
      });
      scheduleNoiseBurst(ctx, t, 0.022, {
        filterType: 'bandpass',
        freqStart: 780 * pitch,
        q: 2.2,
        peakGain: 0.07 * gain,
        attack: 0.002,
      });
    };

    knock(now, 1.0, 1.0);
    knock(now + 0.11, 1.08, 0.92);
  } catch {
    // ignore
  }
}

/** 5. Fold: smooth low-pass card slide to muck ("스윽") */
export function playFold(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    scheduleNoiseBurst(ctx, now, 0.145, {
      filterType: 'lowpass',
      freqStart: 1200,
      freqEnd: 260,
      q: 0.9,
      peakGain: 0.095,
      attack: 0.022,
    });
  } catch {
    // ignore
  }
}

/** 6. All-In: cascading chip stack push + deep felt impact */
export function playAllIn(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    // Deep felt bass impact
    scheduleTone(ctx, now, 0.23, {
      type: 'sine',
      freqStart: 118,
      freqEnd: 46,
      peakGain: 0.16,
      attack: 0.006,
    });
    // Cascading stack clinks
    const offsets = [0.015, 0.052, 0.088, 0.125, 0.165];
    const pitches = [0.92, 1.0, 1.08, 1.15, 1.24];
    offsets.forEach((off, idx) => {
      scheduleChipClink(ctx, now + off, pitches[idx], 0.95);
    });
  } catch {
    // ignore
  }
}

/** 7. My Turn notification: gentle 2-note chime distinct from timer warning beep */
export function playMyTurn(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    scheduleTone(ctx, now, 0.15, {
      type: 'sine',
      freqStart: 659.25, // E5
      peakGain: 0.068,
      attack: 0.01,
    });
    scheduleTone(ctx, now + 0.095, 0.21, {
      type: 'sine',
      freqStart: 880, // A5
      peakGain: 0.075,
      attack: 0.01,
    });
  } catch {
    // ignore
  }
}

/** 8A. Pot Win: ceramic chip sweep + warm major chord */
export function playPotWin(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    scheduleChipClink(ctx, now, 0.95, 0.65);
    scheduleChipClink(ctx, now + 0.045, 1.05, 0.72);
    scheduleChipClink(ctx, now + 0.092, 1.15, 0.75);
    scheduleChipClink(ctx, now + 0.14, 1.22, 0.62);

    // Subtle warm C-major shimmer
    scheduleTone(ctx, now + 0.06, 0.34, { type: 'sine', freqStart: 523.25, peakGain: 0.048, attack: 0.02 });
    scheduleTone(ctx, now + 0.11, 0.32, { type: 'sine', freqStart: 659.25, peakGain: 0.045, attack: 0.02 });
    scheduleTone(ctx, now + 0.16, 0.34, { type: 'sine', freqStart: 783.99, peakGain: 0.05, attack: 0.02 });
  } catch {
    // ignore
  }
}

/** 8B. Match 1st-Place Victory: refined gold triad fanfare (< 0.6s) */
export function playMatchWin(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const notes = [523.25, 659.25, 783.99, 1046.5]; // C5 E5 G5 C6
    notes.forEach((freq, idx) => {
      const t = now + idx * 0.085;
      const dur = idx === notes.length - 1 ? 0.32 : 0.22;
      scheduleTone(ctx, t, dur, {
        type: 'triangle',
        freqStart: freq,
        peakGain: idx === notes.length - 1 ? 0.075 : 0.058,
        attack: 0.012,
      });
      scheduleTone(ctx, t, dur, {
        type: 'sine',
        freqStart: freq * 2,
        peakGain: 0.018,
        attack: 0.015,
      });
    });
  } catch {
    // ignore
  }
}

export type ActionSoundKind = 'allin' | 'fold' | 'check' | 'raise' | 'bet' | null;

/**
 * Classifies server/engine `rooms.last_action_text` into its tactile poker SFX kind.
 * Works identically across online (human, AI bot, timeout) and offline chip board actions.
 */
export function classifyActionSound(lastActionText: string | null | undefined): ActionSoundKind {
  if (!lastActionText) return null;
  // Inspect only the leading action clause (before ' · ' street/hand transition suffix)
  const lead = lastActionText.split(' · ')[0] ?? lastActionText;
  if (lead.includes('올인')) return 'allin';
  if (lead.includes('폴드')) return 'fold';
  if (lead.includes('체크')) return 'check';
  if (lead.includes('레이즈') || lead.includes(' 벳 ')) return 'raise';
  if (lead.includes('콜')) return 'bet';
  return null;
}

export function playActionSoundByText(lastActionText: string | null | undefined): void {
  if (!soundEnabledState) return;
  const kind = classifyActionSound(lastActionText);
  switch (kind) {
    case 'allin':
      playAllIn();
      break;
    case 'fold':
      playFold();
      break;
    case 'check':
      playCheck();
      break;
    case 'raise':
      playChipRaise();
      break;
    case 'bet':
      playChipBet();
      break;
    default:
      break;
  }
}
export function playBadgeUnlock(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const notes = [587.33, 739.99, 880, 1174.66]; // D5 F#5 A5 D6
    notes.forEach((freq, idx) => {
      const t = now + idx * 0.08;
      const dur = idx === notes.length - 1 ? 0.32 : 0.2;
      scheduleTone(ctx, t, dur, {
        type: 'sine',
        freqStart: freq,
        peakGain: idx === notes.length - 1 ? 0.08 : 0.06,
        attack: 0.01,
      });
      scheduleTone(ctx, t, dur * 0.85, {
        type: 'triangle',
        freqStart: freq * 1.5,
        peakGain: 0.018,
        attack: 0.012,
      });
    });
  } catch {
    // ignore
  }
}
