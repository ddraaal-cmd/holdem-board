let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;

  if (!sharedAudioCtx) {
    sharedAudioCtx = new Ctor();
  }
  if (sharedAudioCtx.state === 'suspended') {
    void sharedAudioCtx.resume().catch(() => {
      // Autoplay may be blocked before user gesture; fail silently
    });
  }
  return sharedAudioCtx;
}

/**
 * Plays a short, subtle Web Audio API warning beep during the final 5..1 seconds
 * of the player's own turn (no external audio files required).
 */
export function playTimerWarningBeep(secondsLeft: number): void {
  try {
    const ctx = getAudioContext();
    if (!ctx || ctx.state !== 'running') return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    const isFinalSecond = secondsLeft <= 1;
    osc.type = 'sine';
    osc.frequency.setValueAtTime(isFinalSecond ? 1046.5 : 880, now);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(isFinalSecond ? 0.11 : 0.075, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.001, now + (isFinalSecond ? 0.16 : 0.095));

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + (isFinalSecond ? 0.17 : 0.11));
  } catch {
    // Ignore audio errors on unsupported devices
  }
}
