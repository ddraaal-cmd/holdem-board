import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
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
  const [isInputFocused, setIsInputFocused] = useState(false);
  const [isNearBottom, setIsNearBottom] = useState(true);
  const [hasUnseenBelow, setHasUnseenBelow] = useState(false);
  const [isQuickExpandedOnKeyboard, setIsQuickExpandedOnKeyboard] = useState(false);

  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const isComposingRef = useRef(false);
  const isSubmittingRef = useRef(false);
  const isNearBottomRef = useRef(true);
  const prevMsgCountRef = useRef(0);
  const wasOpenRef = useRef(false);
  const focusSyncTimersRef = useRef<number[]>([]);

  // Track visualViewport for iOS Safari / Android Chrome / in-app WebView virtual keyboard adaptation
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
      for (const timerId of focusSyncTimersRef.current) {
        window.clearTimeout(timerId);
      }
      focusSyncTimersRef.current = [];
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

  // Smart auto-scroll on new messages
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

  // Keep bottom messages & input visible when mobile virtual keyboard shrinks the viewport
  useEffect(() => {
    if (
      chat.isOpen &&
      !viewport.isDesktop &&
      (viewport.keyboardInset > 80 || isInputFocused) &&
      isNearBottomRef.current
    ) {
      const raf = window.requestAnimationFrame(() => scrollToBottom('auto'));
      return () => window.cancelAnimationFrame(raf);
    }
  }, [chat.isOpen, viewport.isDesktop, viewport.keyboardInset, viewport.height, isInputFocused, scrollToBottom]);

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

  // Re-sync visualViewport metrics across mobile keyboard open animation (~60-240ms)
  const handleInputFocus = () => {
    setIsInputFocused(true);
    if (viewport.isDesktop) return;
    for (const timerId of focusSyncTimersRef.current) {
      window.clearTimeout(timerId);
    }
    focusSyncTimersRef.current = [60, 220].map((delay) =>
      window.setTimeout(() => {
        setViewport(readViewportMetrics());
        if (isNearBottomRef.current) {
          scrollToBottom('auto');
        }
      }, delay),
    );
  };

  const handleInputBlur = () => {
    isComposingRef.current = false;
    setIsInputFocused(false);
    if (!viewport.isDesktop) {
      window.setTimeout(() => setViewport(readViewportMetrics()), 80);
    }
  };

  // Guard Korean/CJK IME composition Enter so composing syllables never duplicate-submit
  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    if (isComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
      e.preventDefault();
    }
  };

  const handleFormSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isComposingRef.current || isSubmittingRef.current || chat.isCooldownActive) return;
    const trimmed = draft.trim();
    if (!trimmed) return;

    isSubmittingRef.current = true;
    try {
      const sent = await chat.sendMessage(trimmed, 'text');
      if (sent) {
        setDraft('');
      }
    } finally {
      isSubmittingRef.current = false;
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
    : Math.max(400, Math.min(Math.round(viewport.height * 0.76), 620));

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
          className="fixed inset-0 z-[44] bg-[#020a0d]/60 backdrop-blur-[1px] md:hidden"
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
        className={`fixed z-[45] inset-x-0 max-h-[calc(100dvh-12px)] md:max-h-none md:inset-x-auto md:top-3 md:bottom-16 md:right-3 md:w-[360px] md:max-w-[92vw] flex flex-col bg-[#081b21]/96 backdrop-blur-xl border-t md:border border-white/12 rounded-t-2xl md:rounded-2xl md:overflow-hidden shadow-[0_24px_64px_rgba(0,0,0,0.82)] transition-transform duration-200 ease-out ${
          chat.isOpen
            ? 'translate-y-0 md:translate-x-0 pointer-events-auto'
            : 'translate-y-full md:translate-y-0 md:translate-x-[calc(100%+1.5rem)] pointer-events-none'
        }`}
      >
        {/* Mobile Sheet Grabber */}
        <div className="md:hidden shrink-0 pt-2 pb-0.5 flex justify-center">
          <span className="w-10 h-1 rounded-full bg-white/18" />
        </div>

        {/* Drawer Header */}
        <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-2.5 border-b border-white/10 bg-[#061317]/65">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-7 h-7 rounded-lg bg-emerald-500/15 border border-emerald-400/32 flex items-center justify-center shrink-0">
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
                    chat.isConnected ? 'bg-emerald-400' : 'bg-[#D4B982] animate-pulse'
                  }`}
                />
                {humanCount > 0 && (
                  <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-white/[0.05] border border-white/10 text-slate-300 shrink-0">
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
              className={`h-8 px-2 rounded-lg border text-[10.5px] font-bold inline-flex items-center gap-1 active:scale-95 touch-manipulation transition ${
                isEffectiveChatSoundOn
                  ? 'bg-emerald-500/14 border-emerald-400/35 text-emerald-200 hover:border-emerald-400/55'
                  : 'bg-white/[0.04] border-white/10 text-slate-400 hover:text-slate-200'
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
              className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white flex items-center justify-center active:scale-95 touch-manipulation transition"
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
                <div className="w-10 h-10 rounded-xl bg-emerald-500/12 border border-emerald-400/30 flex items-center justify-center">
                  <Sparkles className="w-5 h-5 text-emerald-300/85" />
                </div>
                <p className="text-xs font-bold text-slate-200">아직 대화가 없습니다</p>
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
                      <span className="px-2.5 py-1 rounded-md bg-white/[0.04] border border-white/[0.08] text-[10.5px] font-medium text-slate-400 text-center">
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
                        className={`rounded-xl border break-words ${
                          isEmoji
                            ? isMine
                              ? 'px-3 py-1.5 bg-emerald-500/14 border-emerald-400/35 text-2xl leading-none'
                              : 'px-3 py-1.5 bg-[#0c2329] border-white/10 text-2xl leading-none'
                            : isMine
                              ? isQuick
                                ? 'px-3 py-2 bg-emerald-500/20 border-[#D4B982]/45 text-[#f3e5c5] text-xs font-bold leading-snug rounded-br-sm'
                                : 'px-3 py-2 bg-[#10785a] border-emerald-400/45 text-white text-xs font-medium leading-snug rounded-br-sm'
                              : isQuick
                                ? 'px-3 py-2 bg-[#0e262c] border-[#D4B982]/40 text-[#f3e5c5] text-xs font-bold leading-snug rounded-bl-sm'
                                : 'px-3 py-2 bg-[#0c2228] border-white/10 text-slate-100 text-xs font-medium leading-snug rounded-bl-sm'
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
              className="absolute bottom-2 left-1/2 -translate-x-1/2 inline-flex items-center gap-1 px-3 py-1.5 rounded-lg arena-cta-emerald text-[11px] font-black active:scale-95 touch-manipulation transition"
            >
              <span>새 메시지</span>
              <ArrowDown className="w-3 h-3" />
            </button>
          )}
        </div>

        {/* One-Touch Quick Chat & Emoji Bar */}
        <div className="shrink-0 border-t border-white/[0.08] bg-[#06151a]/92 px-3 pt-2 pb-1.5 space-y-1.5">
          {showFullQuickBar ? (
            <>
              {/* 6 Hold'em Quick Ment Buttons */}
              <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
                {FRIENDLY_CHAT_QUICK_MESSAGES.map((phrase) => (
                  <button
                    key={phrase}
                    type="button"
                    disabled={chat.isCooldownActive}
                    onClick={() => handleQuickSend(phrase, 'quick')}
                    className="shrink-0 h-7 px-2.5 rounded-lg bg-white/[0.04] hover:bg-emerald-500/14 border border-white/10 hover:border-emerald-400/40 text-[11px] font-bold text-slate-100 active:scale-95 disabled:opacity-45 touch-manipulation transition whitespace-nowrap"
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
                    className="h-8 rounded-lg bg-white/[0.04] hover:bg-white/[0.09] border border-white/[0.08] hover:border-emerald-400/35 text-base leading-none flex items-center justify-center active:scale-90 disabled:opacity-45 touch-manipulation transition"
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
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/[0.05] border border-white/12 text-[10.5px] font-bold text-emerald-300 active:scale-95 touch-manipulation"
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
                    className="w-7 h-7 rounded-lg bg-white/[0.04] border border-white/[0.08] text-sm flex items-center justify-center active:scale-90 disabled:opacity-45 touch-manipulation"
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Message Input Bar (Mobile Netlify Safe-Zone >= 76px, Virtual Keyboard, Form Submit & Korean IME Guard) */}
        <form
          onSubmit={(e) => void handleFormSubmit(e)}
          className={`shrink-0 px-3 pt-2 bg-[#061317] border-t border-white/10 ${
            isMobileKeyboardOpen
              ? 'pb-[calc(0.75rem+env(safe-area-inset-bottom))] md:pb-3.5'
              : 'pb-[var(--safe-bottom-netlify)] md:pb-3.5'
          }`}
        >
          <div className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <input
                ref={inputRef}
                type="text"
                enterKeyHint="send"
                value={draft}
                maxLength={MAX_CHAT_MESSAGE_LENGTH}
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                placeholder="친선전 메시지 입력..."
                aria-label="친선전 채팅 메시지 입력"
                onFocus={handleInputFocus}
                onBlur={handleInputBlur}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  isComposingRef.current = false;
                  setDraft(e.currentTarget.value);
                }}
                onKeyDown={handleInputKeyDown}
                onChange={(e) => setDraft(e.target.value)}
                className="w-full h-10 rounded-xl arena-inset border-white/12 pl-3.5 pr-12 text-[16px] md:text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-400/60 focus:ring-2 focus:ring-emerald-400/20"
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
              className="w-10 h-10 rounded-xl arena-cta-emerald flex items-center justify-center disabled:opacity-35 disabled:pointer-events-none touch-manipulation transition shrink-0"
            >
              <Send className="w-4 h-4" />
            </button>
          </div>
        </form>
      </aside>
    </>
  );
}
