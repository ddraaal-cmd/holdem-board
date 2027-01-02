import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  ArrowDown,
  Bell,
  BellOff,
  MessageCircle,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import type { FriendlyChatController } from '../hooks/useFriendlyChat';
import {
  formatChatTimestamp,
  FRIENDLY_CHAT_EMOJIS,
  FRIENDLY_CHAT_QUICK_MESSAGES,
  MAX_CHAT_MESSAGE_LENGTH,
} from '../lib/friendlyChat';
import { useSoundEnabled } from '../utils/soundEngine';

interface FriendlyChatOverlayProps {
  chat: FriendlyChatController;
  humanCount: number;
}

interface ViewportMetrics {
  height: number;
  keyboardInset: number;
  isDesktop: boolean;
}

const DESKTOP_BREAKPOINT_PX = 768;
const NEAR_BOTTOM_THRESHOLD_PX = 64;

function readViewportMetrics(): ViewportMetrics {
  if (typeof window === 'undefined') {
    return { height: 700, keyboardInset: 0, isDesktop: false };
  }
  const vv = window.visualViewport;
  const innerH = window.innerHeight;
  const innerW = window.innerWidth;
  const height = vv ? Math.round(vv.height) : innerH;
  const offsetTop = vv ? Math.round(vv.offsetTop) : 0;
  const keyboardInset = Math.max(0, Math.round(innerH - (height + offsetTop)));
  return {
    height,
    keyboardInset,
    isDesktop: innerW >= DESKTOP_BREAKPOINT_PX,
  };
}

export function FriendlyChatOverlay({ chat, humanCount }: FriendlyChatOverlayProps) {
  const { soundEnabled: isGlobalSoundEnabled } = useSoundEnabled();
  const [draft, setDraft] = useState('');
  const [viewport, setViewport] = useState<ViewportMetrics>(() => readViewportMetrics());
  const [isNearBottom, setIsNearBottom] = useState(true);
  const [hasUnseenBelow, setHasUnseenBelow] = useState(false);
  const [isQuickExpandedOnKeyboard, setIsQuickExpandedOnKeyboard] = useState(false);

  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const isNearBottomRef = useRef(true);
  const prevMsgCountRef = useRef(0);
  const wasOpenRef = useRef(false);

  // Track visualViewport for iOS Safari / KakaoTalk in-app virtual keyboard adaptation
  useEffect(() => {
    if (!chat.isEnabled) return;

    const update = () => {
      setViewport(readViewportMetrics());
    };

    update();
    window.addEventListener('resize', update);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', update);
    vv?.addEventListener('scroll', update);

    return () => {
      window.removeEventListener('resize', update);
      vv?.removeEventListener('resize', update);
      vv?.removeEventListener('scroll', update);
    };
  }, [chat.isEnabled]);

  // Close drawer with Escape key
  useEffect(() => {
    if (!chat.isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        chat.closeChat();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [chat.isOpen, chat.closeChat]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    isNearBottomRef.current = true;
    setIsNearBottom(true);
    setHasUnseenBelow(false);
  }, []);

  // Scroll cleanly to bottom when opening drawer
  useLayoutEffect(() => {
    if (chat.isOpen && !wasOpenRef.current) {
      scrollToBottom('auto');
      prevMsgCountRef.current = chat.messages.length;
    }
    wasOpenRef.current = chat.isOpen;
  }, [chat.isOpen, chat.messages.length, scrollToBottom]);

  // Smart auto-scroll on new messages:
  // - Always scroll if the newest message is mine
  // - Otherwise only scroll if user is already near the bottom
  useEffect(() => {
    if (!chat.isOpen) {
      prevMsgCountRef.current = chat.messages.length;
      return;
    }

    const prevCount = prevMsgCountRef.current;
    const nextCount = chat.messages.length;
    prevMsgCountRef.current = nextCount;

    if (nextCount <= prevCount) return;

    const latest = chat.messages[nextCount - 1];
    const isLatestMine = Boolean(latest && chat.mySenderId && latest.senderId === chat.mySenderId);

    if (isLatestMine || isNearBottomRef.current) {
      scrollToBottom('smooth');
    } else {
      setHasUnseenBelow(true);
    }
  }, [chat.isOpen, chat.messages, chat.mySenderId, scrollToBottom]);

  // Keep bottom messages visible when mobile virtual keyboard shrinks the viewport
  useEffect(() => {
    if (chat.isOpen && !viewport.isDesktop && viewport.keyboardInset > 80 && isNearBottomRef.current) {
      const raf = window.requestAnimationFrame(() => scrollToBottom('auto'));
      return () => window.cancelAnimationFrame(raf);
    }
  }, [chat.isOpen, viewport.isDesktop, viewport.keyboardInset, viewport.height, scrollToBottom]);

  // Reset compact keyboard quick-bar toggle when keyboard closes
  useEffect(() => {
    if (viewport.keyboardInset <= 80) {
      setIsQuickExpandedOnKeyboard(false);
    }
  }, [viewport.keyboardInset]);

  if (!chat.isEnabled) return null;

  const handleListScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distanceFromBottom <= NEAR_BOTTOM_THRESHOLD_PX;
    isNearBottomRef.current = near;
    setIsNearBottom(near);
    if (near) {
      setHasUnseenBelow(false);
    }
  };

  const handleFormSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (chat.isCooldownActive) return;
    const trimmed = draft.trim();
    if (!trimmed) return;
    const sent = await chat.sendMessage(trimmed, 'text');
    if (sent) {
      setDraft('');
    }
  };

  const handleQuickSend = (text: string, type: 'quick' | 'emoji') => {
    if (chat.isCooldownActive) return;
    void chat.sendMessage(text, type);
  };

  const charCount = Array.from(draft).length;
  const canSendText = draft.trim().length > 0 && !chat.isCooldownActive;

  const isMobileKeyboardOpen = !viewport.isDesktop && viewport.keyboardInset > 80;
  const isTightMobileKeyboard = isMobileKeyboardOpen && viewport.height < 430;
  const showFullQuickBar = !isTightMobileKeyboard || isQuickExpandedOnKeyboard;

  const mobileSheetHeightPx = isMobileKeyboardOpen
    ? Math.max(240, Math.min(Math.round(viewport.height * 0.92), viewport.height - 8))
    : Math.max(340, Math.min(Math.round(viewport.height * 0.7), 560));

  const mobileDrawerStyle = !viewport.isDesktop
    ? {
        bottom: `${viewport.keyboardInset}px`,
        height: `${mobileSheetHeightPx}px`,
        maxHeight: `${Math.max(220, viewport.height - 8)}px`,
      }
    : undefined;

  const isEffectiveChatSoundOn = isGlobalSoundEnabled && !chat.isChatSoundMuted;
  const chatSoundTitle = !isGlobalSoundEnabled
    ? '전체 사운드가 꺼져 있어 채팅 알림음도 꺼져 있습니다'
    : chat.isChatSoundMuted
      ? '채팅 알림음 꺼짐 (클릭하여 켜기 · 게임 효과음은 유지)'
      : '채팅 알림음 켜짐 (클릭하여 채팅음만 끄기)';

  return (
    <>
      {/* ================================================================= */}
      {/* Mobile Backdrop (Tap Outside to Dismiss — Hidden on PC Desktop)   */}
      {/* ================================================================= */}
      {chat.isOpen && (
        <div
          aria-hidden="true"
          onClick={chat.closeChat}
          className="fixed inset-0 z-[44] bg-black/50 backdrop-blur-[1px] md:hidden"
        />
      )}

      {/* ================================================================= */}
      {/* Responsive Chat Drawer (PC: Right Slide / Mobile: Bottom Sheet)   */}
      {/* ================================================================= */}
      <aside
        role="dialog"
        aria-label="친선전 실시간 채팅"
        aria-hidden={!chat.isOpen}
        style={mobileDrawerStyle}
        className={`fixed z-[45] inset-x-0 md:inset-x-auto md:top-3 md:bottom-16 md:right-3 md:w-[360px] md:max-w-[92vw] flex flex-col bg-[#081520]/98 backdrop-blur-xl border-t md:border border-emerald-600/45 rounded-t-3xl md:rounded-3xl md:overflow-hidden shadow-2xl shadow-black/85 transition-transform duration-200 ease-out ${
          chat.isOpen
            ? 'translate-y-0 md:translate-x-0 pointer-events-auto'
            : 'translate-y-full md:translate-y-0 md:translate-x-[calc(100%+1.5rem)] pointer-events-none'
        }`}
      >
        {/* Mobile Sheet Grabber */}
        <div className="md:hidden shrink-0 pt-2 pb-0.5 flex justify-center">
          <span className="w-10 h-1 rounded-full bg-slate-700/90" />
        </div>

        {/* Drawer Header */}
        <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-2.5 border-b border-emerald-900/60">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-7 h-7 rounded-xl bg-emerald-500/15 border border-emerald-400/40 flex items-center justify-center shrink-0">
              <MessageCircle className="w-3.5 h-3.5 text-emerald-300" />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h2 className="text-xs sm:text-sm font-extrabold text-slate-100 truncate">
                  친선전 채팅
                </h2>
                <span
                  title={chat.isConnected ? '실시간 연결됨' : '연결 중...'}
                  className={`inline-block w-2 h-2 rounded-full shrink-0 ${
                    chat.isConnected ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse'
                  }`}
                />
                {humanCount > 0 && (
                  <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-slate-800/90 border border-slate-700 text-slate-300 shrink-0">
                    {humanCount}명
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {/* Independent Chat Notification Sound Mute Toggle */}
            <button
              type="button"
              onClick={chat.toggleChatSoundMuted}
              title={chatSoundTitle}
              aria-label={chatSoundTitle}
              aria-pressed={!chat.isChatSoundMuted}
              className={`h-8 px-2 rounded-xl border text-[10.5px] font-bold inline-flex items-center gap-1 active:scale-95 touch-manipulation transition ${
                isEffectiveChatSoundOn
                  ? 'bg-emerald-950/80 border-emerald-500/45 text-emerald-200 hover:border-emerald-400'
                  : 'bg-slate-900/90 border-slate-700/80 text-slate-400 hover:text-slate-200'
              }`}
            >
              {isEffectiveChatSoundOn ? (
                <Bell className="w-3.5 h-3.5 text-emerald-300 shrink-0" />
              ) : (
                <BellOff className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              )}
              <span>{chat.isChatSoundMuted ? '음소거' : '알림음'}</span>
            </button>

            <button
              type="button"
              onClick={chat.closeChat}
              aria-label="채팅 닫기"
              className="w-8 h-8 rounded-xl bg-slate-900/90 border border-slate-700/80 text-slate-300 hover:text-white hover:border-slate-500 flex items-center justify-center active:scale-95 touch-manipulation transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Message List Container */}
        <div className="relative flex-1 min-h-0 flex flex-col">
          <div
            ref={listRef}
            onScroll={handleListScroll}
            className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3.5 py-3 space-y-2.5"
          >
            {chat.messages.length === 0 ? (
              <div className="h-full min-h-[120px] flex flex-col items-center justify-center text-center px-4 gap-1.5">
                <div className="w-10 h-10 rounded-2xl bg-emerald-950/70 border border-emerald-700/40 flex items-center justify-center">
                  <Sparkles className="w-5 h-5 text-emerald-300/80" />
                </div>
                <p className="text-xs font-bold text-slate-300">
                  아직 대화가 없습니다
                </p>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  아래 원터치 퀵챗이나 이모지로 가볍게 말을 걸어 보세요.
                  <br />
                  채팅을 닫아도 테이블 좌석에 말풍선으로 표시됩니다.
                </p>
              </div>
            ) : (
              chat.messages.map((msg) => {
                if (msg.type === 'system') {
                  return (
                    <div key={msg.id} className="flex justify-center">
                      <span className="px-2.5 py-1 rounded-full bg-slate-900/90 border border-slate-800 text-[10.5px] font-medium text-slate-400 text-center">
                        {msg.content}
                      </span>
                    </div>
                  );
                }

                const isMine = Boolean(chat.mySenderId && msg.senderId === chat.mySenderId);
                const isEmoji = msg.type === 'emoji';
                const isQuick = msg.type === 'quick';
                const timeLabel = formatChatTimestamp(msg.createdAt);

                return (
                  <div
                    key={msg.id}
                    className={`flex flex-col ${isMine ? 'items-end' : 'items-start'}`}
                  >
                    {!isMine && (
                      <div className="flex items-center gap-1.5 mb-0.5 px-1">
                        <span className="text-[11px] font-bold text-slate-300 truncate max-w-[180px]">
                          {msg.senderNickname}
                        </span>
                      </div>
                    )}

                    <div
                      className={`flex items-end gap-1.5 max-w-[85%] ${
                        isMine ? 'flex-row-reverse' : 'flex-row'
                      }`}
                    >
                      <div
                        className={`rounded-2xl border break-words ${
                          isEmoji
                            ? isMine
                              ? 'px-3 py-1.5 bg-emerald-950/80 border-amber-400/50 text-2xl leading-none'
                              : 'px-3 py-1.5 bg-slate-900/90 border-slate-700/80 text-2xl leading-none'
                            : isMine
                              ? isQuick
                                ? 'px-3 py-2 bg-gradient-to-br from-emerald-800/90 to-emerald-950/95 border-amber-400/60 text-amber-50 text-xs font-bold leading-snug rounded-br-md'
                                : 'px-3 py-2 bg-emerald-700/90 border-emerald-500/60 text-white text-xs font-medium leading-snug rounded-br-md'
                              : isQuick
                                ? 'px-3 py-2 bg-slate-800/95 border-amber-400/50 text-amber-100 text-xs font-bold leading-snug rounded-bl-md'
                                : 'px-3 py-2 bg-slate-900/95 border-slate-700/80 text-slate-100 text-xs font-medium leading-snug rounded-bl-md'
                        }`}
                      >
                        {msg.content}
                      </div>

                      {timeLabel && (
                        <span className="text-[9.5px] font-mono text-slate-500 shrink-0 pb-0.5">
                          {timeLabel}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Scroll-to-Bottom Pill when reading older messages */}
          {!isNearBottom && hasUnseenBelow && (
            <button
              type="button"
              onClick={() => scrollToBottom('smooth')}
              className="absolute bottom-2 left-1/2 -translate-x-1/2 inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-emerald-600/95 hover:bg-emerald-500 text-white text-[11px] font-extrabold shadow-lg shadow-black/60 active:scale-95 touch-manipulation transition"
            >
              <span>새 메시지</span>
              <ArrowDown className="w-3 h-3" />
            </button>
          )}
        </div>

        {/* One-Touch Quick Chat & Emoji Bar */}
        <div className="shrink-0 border-t border-emerald-900/50 bg-[#07111a]/90 px-3 pt-2 pb-1.5 space-y-1.5">
          {showFullQuickBar ? (
            <>
              {/* 6 Hold'em Quick Ment Pills */}
              <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
                {FRIENDLY_CHAT_QUICK_MESSAGES.map((phrase) => (
                  <button
                    key={phrase}
                    type="button"
                    disabled={chat.isCooldownActive}
                    onClick={() => handleQuickSend(phrase, 'quick')}
                    className="shrink-0 h-7 px-2.5 rounded-full bg-slate-900/95 hover:bg-emerald-950/80 border border-slate-700/80 hover:border-amber-400/60 text-[11px] font-bold text-slate-100 active:scale-95 disabled:opacity-45 touch-manipulation transition whitespace-nowrap"
                  >
                    {phrase}
                  </button>
                ))}
              </div>

              {/* 6 One-Touch Emojis */}
              <div className="grid grid-cols-6 gap-1.5">
                {FRIENDLY_CHAT_EMOJIS.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    disabled={chat.isCooldownActive}
                    aria-label={`이모지 ${emoji} 보내기`}
                    onClick={() => handleQuickSend(emoji, 'emoji')}
                    className="h-8 rounded-xl bg-slate-900/90 hover:bg-slate-800 border border-slate-800 hover:border-emerald-500/50 text-base leading-none flex items-center justify-center active:scale-90 disabled:opacity-45 touch-manipulation transition"
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setIsQuickExpandedOnKeyboard(true)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-slate-900 border border-slate-700/80 text-[10.5px] font-bold text-emerald-300 active:scale-95 touch-manipulation"
              >
                <Sparkles className="w-3 h-3" />
                <span>퀵챗 · 이모지 열기</span>
              </button>
              <div className="flex items-center gap-1">
                {FRIENDLY_CHAT_EMOJIS.slice(0, 4).map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    disabled={chat.isCooldownActive}
                    aria-label={`이모지 ${emoji} 보내기`}
                    onClick={() => handleQuickSend(emoji, 'emoji')}
                    className="w-7 h-7 rounded-lg bg-slate-900 border border-slate-800 text-sm flex items-center justify-center active:scale-90 disabled:opacity-45 touch-manipulation"
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Message Input Bar (Safe-Area & Virtual Keyboard Aware, 16px mobile font avoids iOS Safari zoom) */}
        <form
          onSubmit={(e) => void handleFormSubmit(e)}
          className={`shrink-0 px-3 pt-1.5 bg-[#07111a] border-t border-slate-800/80 ${
            isMobileKeyboardOpen
              ? 'pb-2.5'
              : 'pb-[calc(0.75rem+env(safe-area-inset-bottom))] md:pb-3.5'
          }`}
        >
          <div className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <input
                ref={inputRef}
                type="text"
                value={draft}
                maxLength={MAX_CHAT_MESSAGE_LENGTH}
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                placeholder="친선전 메시지 입력..."
                aria-label="친선전 채팅 메시지 입력"
                onChange={(e) => setDraft(e.target.value)}
                className="w-full h-10 rounded-2xl bg-slate-900/95 border border-slate-700/85 pl-3.5 pr-12 text-[16px] md:text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-400 focus:ring-2 focus:ring-emerald-400/20"
              />
              {charCount >= 90 && (
                <span
                  className={`pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[10px] font-mono font-bold ${
                    charCount >= MAX_CHAT_MESSAGE_LENGTH ? 'text-rose-400' : 'text-slate-400'
                  }`}
                >
                  {charCount}/{MAX_CHAT_MESSAGE_LENGTH}
                </span>
              )}
            </div>

            <button
              type="submit"
              disabled={!canSendText}
              aria-label="메시지 전송"
              className="w-10 h-10 rounded-2xl bg-gradient-to-r from-emerald-600 to-emerald-500 hover:from-emerald-500 hover:to-emerald-400 text-white flex items-center justify-center shadow-md shadow-emerald-950/60 active:scale-95 disabled:opacity-35 disabled:pointer-events-none touch-manipulation transition shrink-0"
            >
              <Send className="w-4 h-4" />
            </button>
          </div>
        </form>
      </aside>
    </>
  );
}
