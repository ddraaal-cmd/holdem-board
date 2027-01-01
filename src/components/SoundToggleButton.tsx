import { Volume2, VolumeX } from 'lucide-react';
import { useSoundEnabled } from '../utils/soundEngine';

interface SoundToggleButtonProps {
  /** 'icon' for compact game header; 'pill' for lobby/waiting/result headers */
  variant?: 'icon' | 'pill';
  className?: string;
}

/**
 * Single unified global app sound ON/OFF toggle (`pocket_arena_sound_enabled`).
 * Controls all poker SFX, card deals, chip clicks, turn chimes, win fanfare & timer warning beeps.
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
        className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border text-[11px] font-bold active:scale-95 touch-manipulation transition shrink-0 ${
          soundEnabled
            ? 'bg-slate-900/90 border-emerald-600/55 text-emerald-200 hover:border-emerald-400/75'
            : 'bg-slate-900/80 border-slate-800 text-slate-500 hover:text-slate-300'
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
          ? 'bg-slate-900 border-emerald-600/50 text-emerald-300 hover:border-emerald-400/70'
          : 'bg-slate-900 border-slate-800 text-slate-500 hover:text-slate-300'
      } ${className}`}
    >
      {soundEnabled ? <Volume2 className="w-3 h-3" /> : <VolumeX className="w-3 h-3" />}
    </button>
  );
}
