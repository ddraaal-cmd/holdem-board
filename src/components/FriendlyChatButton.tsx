import { MessageCircle } from 'lucide-react';
import { formatUnreadBadgeCount } from '../lib/friendlyChat';

export interface FriendlyChatHeaderButtonProps {
  isEnabled: boolean;
  isOpen: boolean;
  unreadCount: number;
  onClick: () => void;
  /**
   * 'compact' fits tightly inside PokerTable & WaitingLobby headers (icon on <sm, icon+label on sm+).
   * 'pill' displays icon + label on all viewports (e.g. FinalStandings top-right).
   */
  variant?: 'compact' | 'pill';
}

export function FriendlyChatHeaderButton({
  isEnabled,
  isOpen,
  unreadCount,
  onClick,
  variant = 'compact',
}: FriendlyChatHeaderButtonProps) {
  if (!isEnabled) return null;

  const hasUnread = !isOpen && unreadCount > 0;
  const unreadLabel = formatUnreadBadgeCount(unreadCount);

  const ariaLabel = isOpen
    ? '친선전 채팅 닫기'
    : hasUnread
      ? `친선전 채팅 열기 (읽지 않은 메시지 ${unreadLabel}개)`
      : '친선전 채팅 열기';

  const toneClass = isOpen
    ? 'bg-emerald-500/20 border-emerald-400/55 text-emerald-100'
    : hasUnread
      ? 'bg-[#D4B982]/16 border-[#D4B982]/50 text-[#f3e5c5] hover:border-[#D4B982]'
      : 'bg-white/[0.04] border-white/10 text-emerald-200 hover:border-emerald-400/40';

  const sizeClass =
    variant === 'pill'
      ? 'px-2 py-1 rounded-lg text-[10.5px] font-bold gap-1'
      : 'p-1.5 sm:px-2 sm:py-1 rounded-lg text-[10px] font-bold gap-1';

  return (
    <button
      type="button"
      onClick={onClick}
      title={ariaLabel}
      aria-label={ariaLabel}
      aria-expanded={isOpen}
      className={`relative overflow-visible inline-flex items-center justify-center border active:scale-95 touch-manipulation transition shrink-0 ${toneClass} ${sizeClass}`}
    >
      <MessageCircle
        className={`shrink-0 ${
          variant === 'pill' ? 'w-3.5 h-3.5' : 'w-3 h-3'
        } ${hasUnread ? 'text-[#D4B982]' : 'text-emerald-300'}`}
      />
      <span className={variant === 'pill' ? 'inline leading-none' : 'hidden sm:inline leading-none'}>
        채팅
      </span>

      {hasUnread && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -top-1.5 -right-1.5 z-10 min-w-[16px] h-4 px-1 rounded-full bg-rose-500 text-white text-[9px] font-black leading-none flex items-center justify-center shadow-md shadow-rose-950/80 ring-2 ring-[#061317]"
        >
          {unreadLabel}
        </span>
      )}
    </button>
  );
}
