// ============================================================================
// Step 4-4: Shared HTMLAudioElement Unlock & Strict Playback Timing Guard
//   - Reuses a single unlocked HTMLAudioElement across mobile iOS Safari / Chrome
//   - Synchronously unlocked inside the user's God's Eye entry button click
//   - Enforces strict card-peel autoplay rules (never plays while any hidden card
//     remains unpeeled; never re-autoplays a highlight already played once)
// ============================================================================

/**
 * Valid 46-byte silent WAV (8 kHz, 8-bit mono PCM, 2 silent samples) used to
 * unlock mobile Safari / Chrome media autoplay synchronously on button tap.
 */
export const SILENT_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQIAAACAgA==';

let sharedAudioInstance: HTMLAudioElement | null = null;

/**
 * Returns the singleton shared `HTMLAudioElement` for AI God's Eye Leda narration.
 */
export function getSharedGodEyeAudio(): HTMLAudioElement | null {
  if (typeof Audio === 'undefined') return null;
  if (!sharedAudioInstance) {
    const audio = new Audio();
    audio.preload = 'auto';
    audio.setAttribute('playsinline', 'true');
    audio.setAttribute('webkit-playsinline', 'true');
    sharedAudioInstance = audio;
  }
  return sharedAudioInstance;
}

/**
 * MUST be invoked synchronously inside the God's Eye entry button `onClick` handler
 * (before any `await`) so mobile iOS Safari & Chrome grant autoplay permission
 * to this shared `HTMLAudioElement` for subsequent card-peel reveals.
 */
export function unlockGodEyeAudio(): HTMLAudioElement | null {
  const audio = getSharedGodEyeAudio();
  if (!audio) return null;

  // Never interrupt an active real highlight narration already playing
  if (!audio.paused && audio.src && audio.src !== SILENT_WAV_DATA_URI) {
    return audio;
  }

  try {
    audio.pause();
    audio.muted = false;
    audio.src = SILENT_WAV_DATA_URI;
    const playResult = audio.play();
    if (playResult && typeof playResult.then === 'function') {
      playResult
        .then(() => {
          // Guard: never interrupt if a real highlight MP3 has already taken over
          if (audio.src === SILENT_WAV_DATA_URI) {
            audio.pause();
            try {
              audio.currentTime = 0;
            } catch {
              // Ignore seek errors on unseekable data URI
            }
          }
        })
        .catch(() => {
          // Fail silently; actual playback path handles fallback gracefully
        });
    } else if (audio.src === SILENT_WAV_DATA_URI) {
      audio.pause();
    }
  } catch {
    // Ignore synchronous media errors in restricted environments
  }

  return audio;
}

/**
 * Immediately stops any active Leda narration playback and rewinds to `0`.
 * When `clearSource` is true (e.g. closing modal or switching replays), also clears
 * `src` so previously buffered audio can never leak into the next replay.
 */
export function stopGodEyeAudio(
  audio: HTMLAudioElement | null,
  options?: { clearSource?: boolean },
): void {
  if (!audio) return;
  try {
    audio.pause();
  } catch {
    // Ignore pause errors
  }
  try {
    audio.currentTime = 0;
  } catch {
    // Ignore seek errors when no media is loaded
  }
  if (options?.clearSource) {
    try {
      if (typeof audio.removeAttribute === 'function') {
        audio.removeAttribute('src');
      } else {
        audio.src = '';
      }
    } catch {
      // Ignore src reset errors
    }
  }
}

export interface AutoPlayDecisionInput {
  highlightId: string | null;
  isGeneratingText: boolean;
  unpeeledHiddenCount: number;
  voiceEnabled: boolean;
  hasAudioSource: boolean;
  alreadyPlayedIds: ReadonlySet<string>;
}

/**
 * Strict deterministic playback guard enforcing all 4 Step 4-4 timing rules:
 *   1) If >= 1 hidden card remains unpeeled (e.g. 2 hidden cards, 1 peeled), NEVER play.
 *   2) Play ONLY once all hidden cards are peeled (or 0 hidden cards on pure showdown)
 *      and commentary text + audio source are ready.
 *   3) Respect global voice ON/OFF toggle.
 *   4) Never auto-play a highlight already tracked in `playedHighlightIds` (manual replay only).
 */
export function shouldAutoPlayHighlightAudio(input: AutoPlayDecisionInput): boolean {
  if (!input.highlightId) return false;
  if (input.isGeneratingText) return false;
  if (input.unpeeledHiddenCount > 0) return false;
  if (!input.voiceEnabled) return false;
  if (!input.hasAudioSource) return false;
  if (input.alreadyPlayedIds.has(input.highlightId)) return false;
  return true;
}

export function isAutoPlayBlockedError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof Error && err.name === 'NotAllowedError') return true;
  const text = String(err);
  return text.includes('NotAllowedError') || text.includes('not allowed by the user agent');
}
