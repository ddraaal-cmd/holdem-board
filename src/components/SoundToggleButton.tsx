import { Volume2, VolumeX } from 'lucide-react';
import { useSoundEnabled } from '../utils/soundEngine';

interface SoundToggleButtonProps {
  /** 'icon' for compact game/lobby header; 'pill' for lobby/result headers */
  variant?: 'icon' | 'pill';
  className?: string;
}

/**
 * Single unified global app sound ON/OFF toggle (`pocket_arena_sound_enabled`).
 * Controls all poker SFX, lobby card acoustics, chip clicks, turn chimes, win fanfare & timer beeps.
 */
export function SoundToggleButton({
  variant = 'icon',
  className = '',
}: SoundToggleButtonProps) {
  const { soundEnabled, toggleSoundEnabled } = useSoundEnabled();
  const label = soundEnabled ? '전체 소리 끄기' : '전체 소리 켜기';

  const handleToggleClick = () => {
    toggleSoundEnabled();
  };

  if (variant === 'pill') {
    return (
      <button
        type="button"
        onClick={handleToggleClick}
        title={label}
        aria-label={label}
        aria-pressed={soundEnabled}
        className={`inline-flex items-center gap-1 h-8 px-2.5 rounded-xl border text-[11px] font-bold active:scale-95 touch-manipulation transition shrink-0 ${
          soundEnabled
            ? 'bg-emerald-500/12 border-emerald-400/35 text-emerald-200 hover:border-emerald-400/55'
            : 'bg-white/[0.04] border-white/10 text-slate-400 hover:text-slate-200'
        } ${className}`}
      >
        {soundEnabled ? (
          <Volume2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
        ) : (
          <VolumeX className="w-3.5 h-3.5 shrink-0" />
        )}
        <span>{soundEnabled ? '소리 ON' : '소리 OFF'}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={handleToggleClick}
      title={label}
      aria-label={label}
      aria-pressed={soundEnabled}
      className={`p-1.5 rounded-lg border active:scale-95 touch-manipulation transition shrink-0 ${
        soundEnabled
          ? 'bg-emerald-500/12 border-emerald-400/35 text-emerald-300 hover:border-emerald-400/55'
          : 'bg-white/[0.04] border-white/10 text-slate-400 hover:text-slate-200'
      } ${className}`}
    >
      {soundEnabled ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
    </button>
  );
}
