import { useEffect } from 'react';
import {
  Eye,
  HelpCircle,
  Link2,
  LogOut,
  Pencil,
  ShieldCheck,
  Trophy,
  UserCog,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { formatRankedStandingLabel, getTierFromLp } from '../constants/badges';
import type {
  AuthAccountState,
  MyRankedStanding,
  PlayerProfile,
  UserBadge,
} from '../types/game';
import { formatProviderLabel } from '../utils/authHelper';
import { useSoundEnabled } from '../utils/soundEngine';
import type { AccountLinkModalMode } from './AccountLinkModal';
import { BadgeMiniPill } from './BadgeMiniPill';
import { TierEmblem } from './TierEmblem';

interface AccountSettingsModalProps {
  isOpen: boolean;
  isSupabaseConfigured: boolean;
  authState: AuthAccountState;
  myProfile: PlayerProfile | null;
  equippedBadge: UserBadge | null;
  myRankedStanding: MyRankedStanding | null;
  godEyeTickets: number;
  hasActiveRankedLock: boolean;
  isBusy: boolean;
  nowMs: number;
  onOpenNicknameModal: () => void;
  onOpenAccountLink: (mode: AccountLinkModalMode) => void;
  onOpenTierGuide: () => void;
  onSignOut: () => Promise<void>;
  onClose: () => void;
}

export function AccountSettingsModal({
  isOpen,
  isSupabaseConfigured,
  authState,
  myProfile,
  equippedBadge,
  myRankedStanding,
  godEyeTickets,
  hasActiveRankedLock,
  isBusy,
  nowMs,
  onOpenNicknameModal,
  onOpenAccountLink,
  onOpenTierGuide,
  onSignOut,
  onClose,
}: AccountSettingsModalProps) {
  const { soundEnabled, toggleSoundEnabled } = useSoundEnabled();

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const lp = myProfile?.lp ?? 1000;
  const tier = getTierFromLp(lp);
  const standingDisplay = formatRankedStandingLabel(myRankedStanding);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#020a0d]/80 backdrop-blur-sm sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="account-settings-modal-title"
    >
      <div
        className="w-full max-w-md rounded-t-2xl sm:rounded-2xl arena-elevated shadow-[0_24px_64px_rgba(0,0,0,0.72)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="px-4 py-3.5 border-b border-white/10 bg-[#061317]/65 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-400/30 flex items-center justify-center shrink-0">
              <UserCog className="w-4 h-4 text-emerald-300" />
            </span>
            <div className="min-w-0">
              <h2
                id="account-settings-modal-title"
                className="text-sm sm:text-base font-extrabold text-slate-100 leading-tight truncate"
              >
                계정 · 프로필 설정
              </h2>
              <p className="text-[11px] text-slate-400 truncate">
                내 프로필, 소셜 연동 및 사운드 환경 설정
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="닫기"
            className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white flex items-center justify-center active:scale-95 touch-manipulation transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="px-4 pt-3.5 pb-[var(--safe-bottom-netlify)] sm:pb-4 space-y-3 max-h-[80dvh] overflow-y-auto overscroll-contain">
          {/* Profile Summary Card */}
          <div className="rounded-xl arena-inset p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenTierGuide();
                  }}
                  title="트럼프 티어 LP 기준표 보기"
                  className="relative shrink-0 active:scale-95 touch-manipulation"
                >
                  <TierEmblem lp={lp} size="md" />
                  <span className="absolute -bottom-1 -right-1 w-4 h-4 rounded-md bg-[#061317] border border-[#D4B982]/55 text-[#D4B982] flex items-center justify-center">
                    <HelpCircle className="w-2.5 h-2.5" />
                  </span>
                </button>

                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-sm font-extrabold text-slate-100 truncate">
                      {myProfile ? myProfile.nickname : '닉네임 미설정'}
                    </span>
                    <button
                      type="button"
                      disabled={!isSupabaseConfigured}
                      onClick={() => {
                        onClose();
                        onOpenNicknameModal();
                      }}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.11] border border-white/10 text-[10.5px] font-bold text-slate-200 active:scale-95 disabled:opacity-40 touch-manipulation transition shrink-0"
                    >
                      <Pencil className="w-2.5 h-2.5 text-emerald-300" />
                      <span>{myProfile ? '닉네임 변경' : '닉네임 설정'}</span>
                    </button>
                  </div>

                  <div className="mt-1 flex items-center gap-1.5 flex-wrap text-[11px] text-slate-400">
                    <span className="font-mono font-bold text-[#D4B982]">
                      {lp.toLocaleString()} LP
                    </span>
                    <span className="text-slate-600">·</span>
                    <span>{tier.title}</span>
                    {equippedBadge && (
                      <BadgeMiniPill
                        badgeId={equippedBadge.badge_id}
                        metadata={equippedBadge.metadata}
                        size="xs"
                        nowMs={nowMs}
                      />
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div className="pt-2.5 border-t border-white/[0.07] flex flex-col gap-1.5 text-[11px]">
              <span className="text-slate-300 font-medium">
                {myProfile
                  ? `${myProfile.games_played}전 ${myProfile.first_place_count}승 · Top3 ${myProfile.top3_count}`
                  : '최초 닉네임 설정 시 1,000 LP 지급'}
              </span>
              {standingDisplay.isRanked ? (
                <span className="self-start inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-emerald-500/12 border border-emerald-400/30 text-[10.5px] font-bold text-emerald-200">
                  <Trophy className="w-3 h-3 text-[#D4B982] shrink-0" />
                  <span>{standingDisplay.text}</span>
                </span>
              ) : (
                <span className="text-[10.5px] text-slate-400">
                  {standingDisplay.text}
                </span>
              )}
            </div>
          </div>

          {/* God's Eye Ticket Inventory */}
          <div className="rounded-xl arena-inset px-3.5 py-3 flex items-center justify-between gap-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="w-8 h-8 rounded-lg bg-[#D4B982]/12 border border-[#D4B982]/30 flex items-center justify-center shrink-0">
                <Eye className="w-4 h-4 text-[#D4B982]" />
              </span>
              <div className="min-w-0">
                <div className="text-xs font-extrabold text-slate-100 truncate">
                  AI 신의 시선 보유 티켓
                </div>
                <div className="text-[10.5px] text-slate-400 truncate">
                  랭크전 일일 첫 1위 달성 시 +1장 지급
                </div>
              </div>
            </div>
            <span className="px-2.5 py-1 rounded-lg bg-[#D4B982]/14 border border-[#D4B982]/35 font-mono text-xs font-extrabold text-[#D4B982] shrink-0">
              {godEyeTickets}장
            </span>
          </div>

          {/* Sound Toggle Row */}
          <div className="rounded-xl arena-inset px-3.5 py-3 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="w-8 h-8 rounded-lg bg-emerald-500/12 border border-emerald-400/25 flex items-center justify-center shrink-0">
                {soundEnabled ? (
                  <Volume2 className="w-4 h-4 text-emerald-300" />
                ) : (
                  <VolumeX className="w-4 h-4 text-slate-500" />
                )}
              </span>
              <div className="min-w-0">
                <div className="text-xs font-extrabold text-slate-100">효과음 및 알림 소리</div>
                <div className="text-[10.5px] text-slate-400">
                  {soundEnabled ? '현재 켜짐 (카드·칩·턴 사운드 활성)' : '현재 꺼짐 (전체 무음)'}
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={() => toggleSoundEnabled()}
              aria-pressed={soundEnabled}
              className={`min-h-[34px] px-3 py-1 rounded-lg border text-xs font-extrabold active:scale-95 touch-manipulation transition shrink-0 ${
                soundEnabled
                  ? 'bg-emerald-500/18 border-emerald-400/45 text-emerald-200'
                  : 'bg-white/[0.04] border-white/10 text-slate-400 hover:text-slate-200'
              }`}
            >
              {soundEnabled ? '소리 ON' : '소리 OFF'}
            </button>
          </div>

          {/* Account Authentication Status & Actions */}
          {isSupabaseConfigured && (
            <div className="rounded-xl arena-inset p-3.5 space-y-2.5">
              {authState.isGuest ? (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-slate-200">임시 게스트 계정</span>
                    <span className="px-2 py-0.5 rounded-md bg-white/[0.05] border border-white/10 text-[10px] font-bold text-slate-400">
                      미연동
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400 leading-relaxed">
                    카카오 또는 구글 계정을 연동하면 #태그가 제거되고 LP·훈장·신의 시선 티켓이 영구
                    저장됩니다.
                  </p>
                  <div className="flex flex-col gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenAccountLink('link');
                      }}
                      className="w-full min-h-[42px] px-3.5 py-2 rounded-xl arena-cta-emerald text-xs font-black flex items-center justify-center gap-1.5 touch-manipulation transition"
                    >
                      <Link2 className="w-3.5 h-3.5 shrink-0" />
                      <span>소셜 연동하고 #태그 없애기</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenAccountLink('signin');
                      }}
                      className="w-full min-h-[38px] px-3 py-2 rounded-xl bg-white/[0.05] hover:bg-white/[0.09] border border-white/10 text-xs font-bold text-slate-200 active:scale-[0.99] touch-manipulation transition"
                    >
                      이미 연동한 기존 기록 불러오기
                    </button>
                  </div>
                </>
              ) : (
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-xs font-extrabold text-emerald-200 truncate">
                        고정 멤버 · {formatProviderLabel(authState.linkedProvider)}
                      </div>
                      <div className="text-[10.5px] text-slate-400">
                        LP · 훈장 · 신의 시선 기록 영구 저장 중
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={isBusy || hasActiveRankedLock}
                    onClick={() => {
                      if (
                        window.confirm(
                          '로그아웃하시겠습니까? 다시 소셜 로그인하면 기록을 그대로 이어서 플레이할 수 있습니다.',
                        )
                      ) {
                        onClose();
                        void onSignOut();
                      }
                    }}
                    title={
                      hasActiveRankedLock
                        ? '진행 중인 랭크 게임이 끝난 뒤 로그아웃할 수 있습니다'
                        : '로그아웃'
                    }
                    className="inline-flex items-center gap-1 px-3 py-2 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-xs font-bold text-slate-300 hover:text-white disabled:opacity-40 active:scale-95 touch-manipulation transition shrink-0"
                  >
                    <LogOut className="w-3.5 h-3.5 shrink-0" />
                    <span>로그아웃</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
