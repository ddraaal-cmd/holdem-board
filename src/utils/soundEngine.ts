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

/** Minimum per-sound-type cooldown (ms) preventing stacked clicks + Realtime sync double playback. */
export const ACTION_SOUND_THROTTLE_MS = 80;
/** ±5% pitch/filter micro-variation to eliminate mechanical ear fatigue over long sessions. */
export const ACTION_SOUND_VARIATION_PCT = 0.05;
/** Output low-pass cutoff (Hz) on clay chip hits to soften ear-fatiguing upper frequencies. */
export const CHIP_OUTPUT_LOWPASS_HZ = 2600;
/** Minimum cooldown (ms) between carousel card-crossing ticks during high-speed inertia flicks. */
export const CAROUSEL_TICK_COOLDOWN_MS = 38;
/** 2.2~3.0kHz clarity band center frequency for coated playing-card friction on mobile speakers. */
export const CARD_FRICTION_CLARITY_HZ = 2550;

/**
 * 46-byte silent WAV (8 kHz, 8-bit mono PCM, 2 silent samples) used as a lightweight
 * one-time `<audio playsinline>` fallback on older iOS / in-app WebViews lacking `navigator.audioSession`.
 */
export const SILENT_UNLOCK_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQIAAACAgA==';

const listeners = new Set<SoundListener>();
let soundEnabledState: boolean = readInitialSoundEnabled();
let sharedAudioCtx: AudioContext | null = null;
let cachedNoiseBuffer: AudioBuffer | null = null;
const lastPlayedAtByType = new Map<string, number>();
let unlockListenersInstalled = false;
let uninstallListenersFn: (() => void) | null = null;
let needsAudioRecovery = false;
let wasDocumentHidden = false;
let lastObservedTime = -1;
let lastObservedPerfNow = 0;
let postResumeCheckTimer: ReturnType<typeof setTimeout> | null = null;
let inFlightResumeCtx: AudioContext | null = null;
let silentHtmlAudioEl: HTMLAudioElement | null = null;
let silentHtmlAudioUnlocked = false;
let silentHtmlAudioInFlight = false;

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
    // Ensure persistent unlock listeners stay armed and run full synchronous unlock inside this click gesture
    if (!unlockListenersInstalled) {
      installAudioUnlockListeners();
    }
    const audioSessionSupported = configureAudioSession();
    if (!audioSessionSupported) {
      tryPlaySilentHtmlAudioFallback();
    }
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
  lastPlayedAtByType.clear();
  needsAudioRecovery = false;
  wasDocumentHidden = false;
  lastObservedTime = -1;
  lastObservedPerfNow = 0;
  inFlightResumeCtx = null;
  if (silentHtmlAudioEl) {
    try {
      silentHtmlAudioEl.pause();
    } catch {
      // ignore
    }
    silentHtmlAudioEl = null;
  }
  silentHtmlAudioUnlocked = false;
  silentHtmlAudioInFlight = false;
  soundEnabledState = readInitialSoundEnabled();
  notifyListeners();
}

/** Test-only inspection helper for cross-browser audio unlock & recovery diagnostics */
export function __getAudioDiagnosticsForTest(): {
  hasContext: boolean;
  contextState: string | null;
  needsAudioRecovery: boolean;
  listenersInstalled: boolean;
  silentHtmlAudioUnlocked: boolean;
} {
  return {
    hasContext: sharedAudioCtx !== null,
    contextState: sharedAudioCtx ? (sharedAudioCtx.state as string) : null,
    needsAudioRecovery,
    listenersInstalled: unlockListenersInstalled,
    silentHtmlAudioUnlocked,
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
 * Returns `true` when `navigator.audioSession` is supported and set to `'playback'`.
 * In-app mute is strictly enforced at the top of every playback function via `soundEnabledState`.
 */
function configureAudioSession(): boolean {
  if (typeof navigator === 'undefined') return false;
  try {
    if ('audioSession' in navigator) {
      const nav = navigator as NavigatorWithAudioSession;
      if (nav.audioSession) {
        if (nav.audioSession.type !== 'playback') {
          nav.audioSession.type = 'playback';
        }
        return nav.audioSession.type === 'playback';
      }
    }
  } catch {
    // Ignore on browsers where audioSession is unsupported or read-only
  }
  return false;
}

/**
 * Lightweight 1-time silent WAV `<audio playsinline>` fallback for older iOS (<=16.3)
 * and in-app WebViews (Threads/Instagram/KakaoTalk) where `navigator.audioSession` is unavailable.
 * Invoked synchronously inside a valid activation gesture (`click`/`touchend`/`pointerup`/`keydown`).
 * Never throws or logs console errors if playback is blocked.
 */
function tryPlaySilentHtmlAudioFallback(): void {
  if (!soundEnabledState || silentHtmlAudioUnlocked || silentHtmlAudioInFlight) return;
  if (typeof Audio === 'undefined') return;

  try {
    if (!silentHtmlAudioEl) {
      const el = new Audio();
      el.preload = 'auto';
      el.muted = false;
      el.setAttribute('playsinline', 'true');
      el.setAttribute('webkit-playsinline', 'true');
      (el as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
      el.src = SILENT_UNLOCK_WAV_DATA_URI;
      silentHtmlAudioEl = el;
    }

    const audio = silentHtmlAudioEl;
    audio.muted = false;
    silentHtmlAudioInFlight = true;
    const playResult = audio.play();

    if (playResult && typeof playResult.then === 'function') {
      void playResult
        .then(() => {
          silentHtmlAudioInFlight = false;
          silentHtmlAudioUnlocked = true;
          try {
            audio.pause();
            audio.currentTime = 0;
          } catch {
            // Ignore pause/seek errors on data URI
          }
        })
        .catch(() => {
          silentHtmlAudioInFlight = false;
          // Stay silently retryable on the next valid user gesture
        });
    } else {
      silentHtmlAudioInFlight = false;
      silentHtmlAudioUnlocked = true;
      try {
        audio.pause();
      } catch {
        // ignore
      }
    }
  } catch {
    silentHtmlAudioInFlight = false;
    // Ignore synchronous HTMLAudio errors in restricted WebViews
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
        if (state === 'interrupted') {
          silentHtmlAudioUnlocked = false;
        }
        // Re-ensure global unlock listeners are installed whenever audio drops out of running
        if (!unlockListenersInstalled) {
          installAudioUnlockListeners();
        }
      } else if (state === 'running') {
        needsAudioRecovery = false;
        lastObservedTime = safeCurrentTime(ctx);
        lastObservedPerfNow = getNowMs();
      }
    };
  } catch {
    // ignore if environment doesn't support onstatechange assignment
  }
}

/**
 * Synchronously schedules a 1-sample silent buffer inside a user gesture to immediately
 * wake the native Web Audio render thread without producing any audible sound.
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
    source.onended = () => disconnectNodesSafely(source);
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
  // Avoid destroying a freshly created/resuming context whose resume() Promise is still settling
  // across the same tap sequence (touchstart -> pointerdown -> touchend -> pointerup -> click).
  const isResumeInFlight =
    inFlightResumeCtx === ctx && (state === 'suspended' || state === 'running');
  if (state === 'running' && isResumeInFlight && !clockFrozen) {
    needsAudioRecovery = false;
  }

  const mustRecreate =
    state === 'interrupted' ||
    state === 'closed' ||
    clockFrozen ||
    (needsAudioRecovery && fromUserGesture && !isResumeInFlight);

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
              needsAudioRecovery = false;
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
  const audioSessionSupported = configureAudioSession();
  if (!audioSessionSupported) {
    tryPlaySilentHtmlAudioFallback();
  }
  ensureAudioRunning({ fromUserGesture: true });
}

/**
 * Proactive mobile gesture audio primer (Defense #1 + #2):
 * Call synchronously inside the very first `pointerdown` / `touchstart` (e.g., 3D carousel swipe)
 * to configure `navigator.audioSession.type = 'playback'`, call `audioCtx.resume()`, and fire
 * a 1-sample silent buffer so the very first swipe is never silent or attenuated on mobile Safari/Chrome.
 * Strictly no-ops when global app sound is OFF.
 */
export function primeAudioOnGesture(): void {
  if (!soundEnabledState) return;
  const audioSessionSupported = configureAudioSession();
  const existed = sharedAudioCtx !== null;
  const ctx = ensureAudioRunning({ fromUserGesture: true });
  if (!audioSessionSupported) {
    tryPlaySilentHtmlAudioFallback();
  }
  if (!ctx) return;

  if (existed) {
    if ((ctx.state as string) !== 'running') {
      try {
        const res = ctx.resume();
        if (res && typeof res.catch === 'function') {
          void res.catch(() => {});
        }
      } catch {
        // ignore resume failures in restricted environments
      }
      kickAudioContext(ctx);
    }
  }
}

/**
 * Installs persistent cross-browser lifecycle & gesture unlock listeners (NO `{ once: true }`)
 * so iOS Safari, Android Chrome/Samsung Internet, PC browsers, and in-app WebViews
 * (Threads/Instagram/KakaoTalk) unlock synchronously on first valid gesture and recover
 * automatically after backgrounding, app switching, Siri/calls, focus return, or BFCache restore.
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
      silentHtmlAudioUnlocked = false;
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
      silentHtmlAudioUnlocked = false;
    }
    wasDocumentHidden = false;
  };

  const handleWindowFocus = () => {
    configureAudioSession();
    if (
      wasDocumentHidden ||
      (sharedAudioCtx !== null && (sharedAudioCtx.state as string) !== 'running')
    ) {
      needsAudioRecovery = true;
      silentHtmlAudioUnlocked = false;
    }
    wasDocumentHidden = false;
  };

  const handleUserGestureForType = (registeredType: string) => () => {
    // Strictly respect in-game mute toggle: never unmute or play audio while user muted
    if (!soundEnabledState) return;

    const isActivationRelease =
      registeredType === 'click' ||
      registeredType === 'touchend' ||
      registeredType === 'pointerup' ||
      registeredType === 'keydown';

    const audioSessionSupported = configureAudioSession();
    if (!audioSessionSupported && isActivationRelease) {
      tryPlaySilentHtmlAudioFallback();
    }

    // Fast path ONLY when AudioContext is confirmed healthy `'running'` and recovery is not armed
    if (
      sharedAudioCtx &&
      !needsAudioRecovery &&
      (sharedAudioCtx.state as string) === 'running' &&
      !isAudioClockFrozen(sharedAudioCtx)
    ) {
      return;
    }

    // Synchronously create/resume AudioContext + fire 1-sample silent buffer inside gesture token
    ensureAudioRunning({ fromUserGesture: true });
  };

  const gestureHandlers = [
    ['touchstart', handleUserGestureForType('touchstart')],
    ['touchend', handleUserGestureForType('touchend')],
    ['pointerdown', handleUserGestureForType('pointerdown')],
    ['pointerup', handleUserGestureForType('pointerup')],
    ['click', handleUserGestureForType('click')],
    ['keydown', handleUserGestureForType('keydown')],
  ] as const;

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }
  window.addEventListener('pageshow', handlePageShow);
  window.addEventListener('focus', handleWindowFocus);
  for (const [type, handler] of gestureHandlers) {
    window.addEventListener(type, handler, { capture: true, passive: true });
  }

  uninstallListenersFn = () => {
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    window.removeEventListener('pageshow', handlePageShow);
    window.removeEventListener('focus', handleWindowFocus);
    for (const [type, handler] of gestureHandlers) {
      window.removeEventListener(type, handler, true);
    }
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

function disconnectNodesSafely(...nodes: Array<AudioNode | null | undefined>): void {
  for (const node of nodes) {
    if (!node) continue;
    try {
      if (typeof node.disconnect === 'function') {
        node.disconnect();
      }
    } catch {
      // Ignore already-disconnected errors
    }
  }
}

/**
 * Per-sound-type cooldown guard (default 80ms) to block duplicate playback
 * when UI actions overlap with Realtime / server state sync updates.
 */
function shouldThrottleSound(soundKey: string, cooldownMs = ACTION_SOUND_THROTTLE_MS): boolean {
  const nowMs = getNowMs();
  const prevMs = lastPlayedAtByType.get(soundKey);
  if (prevMs !== undefined && nowMs - prevMs < cooldownMs) {
    return true;
  }
  lastPlayedAtByType.set(soundKey, nowMs);
  return false;
}

/** Returns a uniform multiplier in `[1 - spread, 1 + spread]` (default ±5% = `[0.95, 1.05]`). */
function randomVariationFactor(spread = ACTION_SOUND_VARIATION_PCT): number {
  return 1 + (Math.random() * 2 - 1) * spread;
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
    playbackRate?: number;
    outputLowpassHz?: number;
  },
): void {
  const src = ctx.createBufferSource();
  src.buffer = getWhiteNoiseBuffer(ctx);
  if (
    opts.playbackRate !== undefined &&
    src.playbackRate &&
    typeof src.playbackRate.setValueAtTime === 'function'
  ) {
    src.playbackRate.setValueAtTime(opts.playbackRate, startTime);
  }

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

  let lowpass: BiquadFilterNode | null = null;
  src.connect(filter);
  if (opts.outputLowpassHz !== undefined) {
    lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.setValueAtTime(opts.outputLowpassHz, startTime);
    lowpass.Q.setValueAtTime(0.7, startTime);
    filter.connect(lowpass);
    lowpass.connect(gain);
  } else {
    filter.connect(gain);
  }
  gain.connect(ctx.destination);

  src.onended = () => {
    src.onended = null;
    disconnectNodesSafely(src, filter, lowpass, gain);
  };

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
    outputLowpassHz?: number;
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

  let lowpass: BiquadFilterNode | null = null;
  if (opts.outputLowpassHz !== undefined) {
    lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.setValueAtTime(opts.outputLowpassHz, startTime);
    lowpass.Q.setValueAtTime(0.7, startTime);
    osc.connect(lowpass);
    lowpass.connect(gain);
  } else {
    osc.connect(gain);
  }
  gain.connect(ctx.destination);

  osc.onended = () => {
    osc.onended = null;
    disconnectNodesSafely(osc, lowpass, gain);
  };

  osc.start(startTime);
  osc.stop(startTime + duration + 0.015);
}

/**
 * Single dry clay poker chip impact on a felt mat:
 * - Primary body: reusable white-noise buffer -> bandpass -> 2.6kHz output low-pass -> exponential decay
 * - Tactile low-end weight: ultra-short (15~20ms) pitchless low thump pulse (zero tonal "beep"!)
 * - Applies ±5% micro-randomization to center frequency & noise playbackRate to prevent ear fatigue
 */
function scheduleClayChipHit(
  ctx: AudioContext,
  startTime: number,
  opts: {
    duration: number;
    centerFreqHz: number;
    endFreqHz: number;
    q: number;
    noiseGain: number;
    basePlaybackRate?: number;
    bodyDuration: number;
    bodyFreqStart: number;
    bodyFreqEnd: number;
    bodyGain: number;
    outputLowpassHz?: number;
  },
): void {
  const variation = randomVariationFactor(ACTION_SOUND_VARIATION_PCT);
  const lowpassHz = opts.outputLowpassHz ?? CHIP_OUTPUT_LOWPASS_HZ;

  // Dry clay chip transient via reusable white noise + bandpass + 2.6kHz lowpass cut
  scheduleNoiseBurst(ctx, startTime, opts.duration, {
    filterType: 'bandpass',
    freqStart: opts.centerFreqHz * variation,
    freqEnd: opts.endFreqHz * variation,
    q: opts.q,
    peakGain: opts.noiseGain,
    attack: 0.002,
    playbackRate: (opts.basePlaybackRate ?? 1.0) * variation,
    outputLowpassHz: lowpassHz,
  });

  // Ultra-short (15~20ms) pitchless low felt-mat impact for realistic clay weight
  scheduleTone(ctx, startTime, opts.bodyDuration, {
    type: 'sine',
    freqStart: opts.bodyFreqStart * variation,
    freqEnd: opts.bodyFreqEnd,
    peakGain: opts.bodyGain,
    attack: 0.0018,
    outputLowpassHz: lowpassHz,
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

/**
 * 3A. Call: crisp, dry single clay chip hit ("탁")
 * - Single hit only (no double-tap), 40ms decay, 1.55kHz (±5%) bandpass, 2.6kHz low-pass cut
 */
export function playChipCall(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    if (shouldThrottleSound('call')) return;

    scheduleClayChipHit(ctx, ctx.currentTime, {
      duration: 0.04,
      centerFreqHz: 1550,
      endFreqHz: 1120,
      q: 2.0,
      noiseGain: 0.125,
      basePlaybackRate: 1.0,
      bodyDuration: 0.016,
      bodyFreqStart: 165,
      bodyFreqEnd: 72,
      bodyGain: 0.042,
      outputLowpassHz: CHIP_OUTPUT_LOWPASS_HZ,
    });
  } catch {
    // ignore
  }
}

/** Backwards-compatible alias for Call chip sound (`playChipCall`) */
export function playChipBet(): void {
  playChipCall();
}

/**
 * 3B. Bet / Raise: deeper, weightier single clay chip thud ("툭")
 * - Single hit only (no double-tap/cascade), 60ms decay, 1.08kHz (±5%) bandpass, 2.6kHz low-pass cut
 */
export function playChipRaise(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    if (shouldThrottleSound('raise')) return;

    scheduleClayChipHit(ctx, ctx.currentTime, {
      duration: 0.06,
      centerFreqHz: 1080,
      endFreqHz: 760,
      q: 1.85,
      noiseGain: 0.148,
      basePlaybackRate: 0.96,
      bodyDuration: 0.018,
      bodyFreqStart: 132,
      bodyFreqEnd: 58,
      bodyGain: 0.064,
      outputLowpassHz: CHIP_OUTPUT_LOWPASS_HZ,
    });
  } catch {
    // ignore
  }
}

/**
 * 4. Check: soft single low felt-table tap ("톡")
 * - Replaces the old 110ms double-knock with a single warm, non-fatiguing tap
 */
export function playCheck(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    if (shouldThrottleSound('check')) return;

    const now = ctx.currentTime;
    const variation = randomVariationFactor(ACTION_SOUND_VARIATION_PCT);

    // Subtle soft finger-on-felt texture
    scheduleNoiseBurst(ctx, now, 0.026, {
      filterType: 'bandpass',
      freqStart: 680 * variation,
      freqEnd: 420 * variation,
      q: 1.5,
      peakGain: 0.062,
      attack: 0.002,
      playbackRate: variation,
      outputLowpassHz: 2200,
    });
    // Short pitchless muted wood/felt tap body (20ms)
    scheduleTone(ctx, now, 0.02, {
      type: 'sine',
      freqStart: 145 * variation,
      freqEnd: 62,
      peakGain: 0.075,
      attack: 0.002,
      outputLowpassHz: 2200,
    });
  } catch {
    // ignore
  }
}

/** 5. Fold: smooth low-pass card brush to muck ("스윽") */
export function playFold(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    if (shouldThrottleSound('fold')) return;

    const variation = randomVariationFactor(ACTION_SOUND_VARIATION_PCT);
    scheduleNoiseBurst(ctx, ctx.currentTime, 0.135, {
      filterType: 'lowpass',
      freqStart: 1120 * variation,
      freqEnd: 240,
      q: 0.8,
      peakGain: 0.082,
      attack: 0.02,
      playbackRate: variation,
      outputLowpassHz: CHIP_OUTPUT_LOWPASS_HZ,
    });
  } catch {
    // ignore
  }
}

/**
 * 6. All-In: weighty multi-chip clay stack push on felt
 * - Preserves dramatic contrast for rare all-in moments using unified clay-chip noise texture
 *   (zero piercing high-frequency electronic oscillators, 2.6kHz output low-pass cut)
 */
export function playAllIn(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    if (shouldThrottleSound('allin')) return;

    const now = ctx.currentTime;

    // Felt stack slide + deep low thump
    scheduleNoiseBurst(ctx, now, 0.175, {
      filterType: 'lowpass',
      freqStart: 640,
      freqEnd: 220,
      q: 0.9,
      peakGain: 0.075,
      attack: 0.015,
      outputLowpassHz: CHIP_OUTPUT_LOWPASS_HZ,
    });
    scheduleTone(ctx, now, 0.15, {
      type: 'sine',
      freqStart: 108,
      freqEnd: 44,
      peakGain: 0.115,
      attack: 0.005,
      outputLowpassHz: CHIP_OUTPUT_LOWPASS_HZ,
    });

    // Staggered heavy clay-chip stack tumble (4 cohesive dry clay hits)
    const layers = [
      { off: 0.016, freq: 1020, dur: 0.058, gain: 0.135 },
      { off: 0.056, freq: 1160, dur: 0.054, gain: 0.125 },
      { off: 0.098, freq: 1290, dur: 0.048, gain: 0.115 },
      { off: 0.142, freq: 1410, dur: 0.044, gain: 0.1 },
    ];
    for (const layer of layers) {
      scheduleClayChipHit(ctx, now + layer.off, {
        duration: layer.dur,
        centerFreqHz: layer.freq,
        endFreqHz: layer.freq * 0.72,
        q: 1.9,
        noiseGain: layer.gain,
        bodyDuration: 0.017,
        bodyFreqStart: 125,
        bodyFreqEnd: 56,
        bodyGain: 0.05,
        outputLowpassHz: CHIP_OUTPUT_LOWPASS_HZ,
      });
    }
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

/** 8A. Pot Win: soft clay chip sweep + warm major chord */
export function playPotWin(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const sweep = [
      { off: 0.0, freq: 1260, gain: 0.082 },
      { off: 0.048, freq: 1390, gain: 0.088 },
      { off: 0.098, freq: 1510, gain: 0.09 },
      { off: 0.148, freq: 1620, gain: 0.076 },
    ];
    for (const s of sweep) {
      scheduleClayChipHit(ctx, now + s.off, {
        duration: 0.04,
        centerFreqHz: s.freq,
        endFreqHz: s.freq * 0.74,
        q: 1.9,
        noiseGain: s.gain,
        bodyDuration: 0.015,
        bodyFreqStart: 145,
        bodyFreqEnd: 68,
        bodyGain: 0.028,
        outputLowpassHz: CHIP_OUTPUT_LOWPASS_HZ,
      });
    }

    // Subtle warm C-major shimmer
    scheduleTone(ctx, now + 0.06, 0.34, { type: 'sine', freqStart: 523.25, peakGain: 0.044, attack: 0.02 });
    scheduleTone(ctx, now + 0.11, 0.32, { type: 'sine', freqStart: 659.25, peakGain: 0.042, attack: 0.02 });
    scheduleTone(ctx, now + 0.16, 0.34, { type: 'sine', freqStart: 783.99, peakGain: 0.046, attack: 0.02 });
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
  if (lead.includes('레이즈') || lead.includes(' 벳 ') || lead.includes('베팅')) return 'raise';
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

/** 9. Friendly Chat incoming pop: short, soft bubble tone (strictly gated by global sound) */
export function playChatPop(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    scheduleTone(ctx, now, 0.068, {
      type: 'sine',
      freqStart: 540,
      freqEnd: 820,
      peakGain: 0.055,
      attack: 0.006,
    });
    scheduleTone(ctx, now + 0.014, 0.048, {
      type: 'sine',
      freqStart: 1080,
      freqEnd: 1320,
      peakGain: 0.02,
      attack: 0.005,
    });
  } catch {
    // ignore
  }
}

/**
 * 10. 3D Lobby Carousel coated-card tick ("드르륵"):
 * - Fires when a card crosses the center slot during drag or inertial coasting.
 * - Modulates pitch & loudness subtly by swipe velocity with a 38ms minimum cooldown.
 * - Includes dedicated 2.2~3.0kHz clarity band reinforcement so coated-card friction stays
 *   crisp and audible even at low mobile speaker volume, calibrated to match single clay chip hits.
 */
export function playCardCarouselTick(velocity = 1): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    if (shouldThrottleSound('carousel_tick', CAROUSEL_TICK_COOLDOWN_MS)) return;

    const now = ctx.currentTime;
    const speed = Math.max(
      0.35,
      Math.min(2.4, Number.isFinite(velocity) ? Math.abs(velocity) : 1),
    );
    const speedNorm = (speed - 0.35) / 2.05; // 0..1
    const variation = randomVariationFactor(0.03);
    const pitchFactor = (0.92 + speedNorm * 0.16) * variation;
    const gainFactor = 0.78 + speedNorm * 0.3;

    // Clamped strictly inside 2.2~3.0kHz clarity window (Defense #3)
    const clarityFreqStart = Math.max(
      2200,
      Math.min(3000, Math.round(CARD_FRICTION_CLARITY_HZ * pitchFactor)),
    );
    const clarityFreqEnd = Math.max(2200, Math.round(clarityFreqStart * 0.92));

    // Coated-card edge friction body
    scheduleNoiseBurst(ctx, now, 0.032, {
      filterType: 'bandpass',
      freqStart: 1620 * pitchFactor,
      freqEnd: 1180 * pitchFactor,
      q: 1.7,
      peakGain: 0.102 * gainFactor,
      attack: 0.0025,
      playbackRate: pitchFactor,
    });

    // Dedicated 2.2~3.0kHz presence clarity layer for low-volume mobile legibility
    scheduleNoiseBurst(ctx, now + 0.002, 0.025, {
      filterType: 'bandpass',
      freqStart: clarityFreqStart,
      freqEnd: clarityFreqEnd,
      q: 1.9,
      peakGain: 0.092 * gainFactor,
      attack: 0.002,
      playbackRate: Math.min(1.15, pitchFactor * 1.03),
    });

    // Subtle tactile card-stock micro pulse
    scheduleTone(ctx, now, 0.015, {
      type: 'sine',
      freqStart: 185 * pitchFactor,
      freqEnd: 92,
      peakGain: 0.028 * gainFactor,
      attack: 0.0018,
    });
  } catch {
    // ignore
  }
}

/**
 * 11. 3D Lobby Card Flip ("스윽- 착!"):
 * - Phase 1: Soft air-sweep & coated card rotation rustle ("스윽")
 * - Phase 2: Crisp 2.2~3.0kHz landing snap timed with the 0.85s ease-out settle ("착!")
 * - Calibrated in perceived loudness to match single clay chip hits and strictly gated by global sound.
 */
export function playCardFlip(): void {
  if (!soundEnabledState) return;
  try {
    const ctx = getPlayableContext();
    if (!ctx) return;
    if (shouldThrottleSound('card_flip', 140)) return;

    const now = ctx.currentTime;
    const variation = randomVariationFactor(0.03);

    // Phase 1: Rotational card-in-air sweep ("스윽")
    scheduleNoiseBurst(ctx, now, 0.155, {
      filterType: 'bandpass',
      freqStart: 940 * variation,
      freqEnd: 2420 * variation,
      q: 1.35,
      peakGain: 0.076,
      attack: 0.024,
      playbackRate: variation,
    });
    scheduleNoiseBurst(ctx, now + 0.045, 0.095, {
      filterType: 'bandpass',
      freqStart: Math.max(2200, Math.min(2950, 2380 * variation)),
      freqEnd: 2220,
      q: 1.8,
      peakGain: 0.046,
      attack: 0.016,
      playbackRate: variation,
    });

    // Phase 2: Flip settle landing snap ("착!") aligned with cubic-bezier(0.22, 1, 0.36, 1)
    const landAt = now + 0.285;
    const snapFreq = Math.max(2200, Math.min(3000, Math.round(2640 * variation)));
    scheduleNoiseBurst(ctx, landAt, 0.036, {
      filterType: 'bandpass',
      freqStart: snapFreq,
      freqEnd: 2240,
      q: 1.8,
      peakGain: 0.116,
      attack: 0.0025,
      playbackRate: variation,
    });
    scheduleNoiseBurst(ctx, landAt, 0.044, {
      filterType: 'bandpass',
      freqStart: 1380 * variation,
      freqEnd: 920,
      q: 1.6,
      peakGain: 0.082,
      attack: 0.003,
      playbackRate: variation,
    });
    scheduleTone(ctx, landAt, 0.024, {
      type: 'sine',
      freqStart: 178 * variation,
      freqEnd: 78,
      peakGain: 0.052,
      attack: 0.002,
    });
  } catch {
    // ignore
  }
}
