import type { ActiveSeatBubble } from '../lib/friendlyChat';

interface SeatSpeechBubbleProps {
  bubble: ActiveSeatBubble | null;
  placement: 'below' | 'above';
  align?: 'left' | 'center' | 'right';
  isMine?: boolean;
  className?: string;
}

export function SeatSpeechBubble({
  bubble,
  placement,
  align = 'center',
  isMine = false,
  className = '',
}: SeatSpeechBubbleProps) {
  if (!bubble) return null;

  const isFading = bubble.phase === 'fading';
  const isEmoji = bubble.message.type === 'emoji';
  const isQuick = bubble.message.type === 'quick';

  const positionClass =
    placement === 'below'
      ? 'top-[calc(100%+5px)]'
      : 'bottom-[calc(100%+5px)]';

  const alignClass =
    align === 'left'
      ? 'left-0'
      : align === 'right'
        ? 'right-0'
        : 'left-1/2 -translate-x-1/2';

  const tailAlignClass =
    align === 'left'
      ? 'left-3.5'
      : align === 'right'
        ? 'right-3.5'
        : 'left-1/2 -translate-x-1/2';

  const fadeTransformClass = isFading
    ? placement === 'below'
      ? 'opacity-0 translate-y-1 scale-95'
      : 'opacity-0 -translate-y-1 scale-95'
    : 'opacity-100 translate-y-0 scale-100';

  const toneClass = isMine
    ? 'bg-emerald-950/95 border-amber-400/75 text-amber-50'
    : isQuick
      ? 'bg-slate-900/95 border-amber-400/65 text-amber-50'
      : 'bg-slate-900/95 border-emerald-400/65 text-slate-50';

  const tailToneClass = isMine
    ? 'bg-emerald-950 border-amber-400/75'
    : isQuick
      ? 'bg-slate-900 border-amber-400/65'
      : 'bg-slate-900 border-emerald-400/65';

  const tailEdgeClass =
    placement === 'below'
      ? '-top-[5px] border-t border-l'
      : '-bottom-[5px] border-b border-r';

  return (
    <div
      role="status"
      aria-live="polite"
      className={`pointer-events-none select-none absolute z-30 w-max max-w-[168px] sm:max-w-[205px] transition-all duration-300 ease-out ${positionClass} ${alignClass} ${fadeTransformClass} ${className}`}
    >
      <div
        key={bubble.nonce}
        className={`animate-chat-bubble-in relative rounded-2xl border backdrop-blur-md shadow-xl shadow-black/75 ${toneClass} ${
          isEmoji ? 'px-2.5 py-1 text-center' : 'px-2.5 py-1.5'
        }`}
      >
        <span
          aria-hidden="true"
          className={`absolute w-2 h-2 rotate-45 ${tailEdgeClass} ${tailAlignClass} ${tailToneClass}`}
        />
        {isEmoji ? (
          <span className="block text-xl leading-none">{bubble.message.content}</span>
        ) : (
          <p className="text-[11px] font-bold leading-snug line-clamp-2 break-words">
            {bubble.message.content}
          </p>
        )}
      </div>
    </div>
  );
}
